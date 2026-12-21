import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CarrierError } from '../src/carrier.ts';
import { CodeRefused, ProviderCodes, codeHashKey } from '../src/link-codes.ts';
import { TwilioVerify } from '../src/twilio-verify.ts';
import { scripted } from './scripted-operator.ts';
import { startOracle } from './start-oracle.ts';

const PHONE = '+2348031234567';
const ACCOUNT = `C${'A'.repeat(55)}`;
const KEY = codeHashKey('test-pepper-0123456789');

describe('Twilio Verify', () => {
  const SERVICE = `VA${'0'.repeat(32)}`;
  const VERIFICATION = `VE${'a'.repeat(32)}`;
  const KEY_SID = `SK${'1'.repeat(32)}`;
  const SECRET = 'twilio-key-secret';
  const started = { status: 201, body: { sid: VERIFICATION, status: 'pending', channel: 'sms', to: PHONE } };
  const checked = (status: string) => ({
    status: 200,
    body: { sid: VERIFICATION, status, valid: status === 'approved' },
  });
  const error = (status: number, code: number, message: string) => ({
    status,
    body: { code, message, more_info: `https://www.twilio.com/docs/errors/${code}`, status },
  });
  const codesFor = (twilio: ReturnType<typeof scripted>) =>
    new ProviderCodes(
      new TwilioVerify({
        serviceSid: SERVICE,
        username: KEY_SID,
        password: SECRET,
        timeoutMs: 1_000,
        fetch: twilio.fetch,
      }),
      { hashKey: KEY },
    );

  it('starts a verification by form with Basic auth, and reads pending as wrong and approved as right', async () => {
    const twilio = scripted(started, checked('pending'), checked('approved'));
    const codes = codesFor(twilio);
    assert.deepEqual(await codes.send(ACCOUNT, PHONE), {}, 'a real provider texts the phone, so no code comes back');
    assert.equal(await codes.check(ACCOUNT, PHONE, '111111'), 'wrong');
    assert.equal(await codes.check(ACCOUNT, PHONE, '222222'), 'right');
    assert.equal(await codes.check(ACCOUNT, PHONE, '222222'), 'right', 'the second confirm uses the keyed hash');
    assert.equal(twilio.asked.length, 3);
    assert.equal(twilio.asked[0].path, 'Verifications');
    assert.deepEqual(twilio.asked[0].body, { To: PHONE, Channel: 'sms' });
    assert.equal(
      twilio.asked[0].headers.authorization,
      `Basic ${Buffer.from(`${KEY_SID}:${SECRET}`).toString('base64')}`,
    );
    assert.equal(twilio.asked[0].headers['content-type'], 'application/x-www-form-urlencoded');
    assert.equal(twilio.asked[2].path, 'VerificationCheck');
    assert.deepEqual(twilio.asked[2].body, { VerificationSid: VERIFICATION, Code: '222222' });
  });

  it('reads a verification Twilio deleted as expired, and its 60202 as used up', async () => {
    const twilio = scripted(
      started,
      error(404, 20404, `The requested resource /Services/${SERVICE}/VerificationCheck was not found`),
      started,
      error(429, 60202, 'Max check attempts reached'),
      started,
      checked('max_attempts_reached'),
    );
    const codes = codesFor(twilio);
    await codes.send(ACCOUNT, PHONE);
    assert.equal(await codes.check(ACCOUNT, PHONE, '111111'), 'expired');
    assert.equal(await codes.check(ACCOUNT, PHONE, '111111'), 'expired', 'the oracle dropped it too');
    await codes.send(ACCOUNT, PHONE);
    assert.equal(await codes.check(ACCOUNT, PHONE, '111111'), 'used-up');
    await codes.send(ACCOUNT, PHONE);
    assert.equal(await codes.check(ACCOUNT, PHONE, '111111'), 'used-up');
  });

  it('refuses numbers Twilio won’t text, with the reason', async () => {
    const twilio = scripted(
      error(400, 60200, 'Invalid parameter `To`: +23480'),
      error(429, 60203, 'Max send attempts reached'),
      error(400, 21608, 'The number is unverified. Trial accounts cannot send messages to unverified numbers'),
    );
    const codes = codesFor(twilio);
    const refusal = (code: string, words: RegExp) => (err: unknown) =>
      err instanceof CodeRefused && err.code === code && words.test(err.message);
    await assert.rejects(codes.send(ACCOUNT, PHONE), refusal('NUMBER_REFUSED', /country code/));
    await assert.rejects(codes.send(ACCOUNT, PHONE), refusal('TOO_MANY_CODES', /10 minutes/));
    await assert.rejects(
      codes.send(ACCOUNT, PHONE),
      refusal('NUMBER_REFUSED', /trial account only texts numbers verified/),
    );
  });

  it('treats bad credentials, silence and a broken answer as outages, and keeps the code', async () => {
    const twilio = scripted(
      started,
      error(401, 20003, 'Authenticate'),
      'hang',
      { status: 502, body: '<html>Bad Gateway</html>', headers: { 'content-type': 'text/html' } },
      checked('approved'),
    );
    const codes = codesFor(twilio);
    await codes.send(ACCOUNT, PHONE);
    const outage = (words: RegExp) => (err: unknown) => err instanceof CarrierError && words.test(err.message);
    await assert.rejects(
      codes.check(ACCOUNT, PHONE, '222222'),
      outage(/refused our credentials \(20003: Authenticate\)/),
    );
    await assert.rejects(codes.check(ACCOUNT, PHONE, '222222'), outage(/no answer within 1000 ms/));
    await assert.rejects(codes.check(ACCOUNT, PHONE, '222222'), outage(/not JSON/));
    assert.equal(await codes.check(ACCOUNT, PHONE, '222222'), 'right');
  });

  it('blames the number for a 60200 only when Twilio names To', async () => {
    const codes = codesFor(scripted(error(400, 60200, 'Invalid parameter `Channel`: whatsapp')));
    await assert.rejects(
      codes.send(ACCOUNT, PHONE),
      (err: unknown) => err instanceof CarrierError && /refused one of the oracle's settings \(60200/.test(err.message),
    );
  });

  it('calls a missing Verify service an outage, not a refused number', async () => {
    const codes = codesFor(scripted(error(404, 20404, 'The requested resource was not found')));
    await assert.rejects(
      codes.send(ACCOUNT, PHONE),
      (err: unknown) => err instanceof CarrierError && /no Verify service at/.test(err.message),
    );
  });

  it('runs a link through the oracle without a demo code, and never logs the credentials', async () => {
    const twilio = scripted(started, checked('pending'), checked('approved'));
    const oracle = await startOracle({ codes: codesFor(twilio), mode: 'mock' });
    try {
      const link = { account: ACCOUNT, phoneNumber: PHONE };
      const sent = await oracle.post('/link/start', link);
      assert.deepEqual([sent.status, sent.json], [200, {}]);
      const wrong = await oracle.post('/link/verify', { ...link, code: '111111' });
      assert.equal(wrong.json.error.code, 'BAD_CODE');
      const right = await oracle.post('/link/verify', { ...link, code: '222222' });
      assert.equal(right.status, 200);
      assert.equal(right.json.linked, false);
      assert.match(right.json.phoneHash, /^[0-9a-f]{64}$/);
      assert.ok(oracle.lines.every((line) => !line.includes(SECRET)));
    } finally {
      await oracle.stop();
    }
  });
});
