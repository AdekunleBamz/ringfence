import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CarrierError } from '../src/carrier.ts';
import { CodeRefused, OperatorCodes, type OtpVersion } from '../src/link-codes.ts';
import { camara, scripted, type Reply } from './scripted-operator.ts';

const ACCOUNT = `C${'A'.repeat(55)}`;
const PHONE = '+447700900777';

const SENT = { status: 200, body: { authenticationId: 'a1b2c3d4-0000-4000-8000-000000000001' } };
const ACCEPTED = { status: 204 };
// What Telefónica's sandbox gateway answers for an API it doesn't offer: an error page, no CAMARA code.
const NO_SUCH_ROUTE = { status: 404, body: { statusCode: 404, error: 'Not Found', message: 'Not Found' } };

function codesFor(op: ReturnType<typeof scripted>, version: OtpVersion = 'v1', timeoutMs = 2_000) {
  return new OperatorCodes({
    url: 'https://operator.example/one-time-password-sms/v1',
    version,
    headers: {},
    timeoutMs,
    fetch: op.fetch,
  });
}

const isCarrierError = (status: number) => (err: unknown) => err instanceof CarrierError && err.status === status;

describe('link codes: what each operator answer means', () => {
  it('sends only what the spec declares, with an x-correlator, and keeps the right code for the second confirm', async () => {
    const op = scripted(SENT, camara(400, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP'), ACCEPTED);
    const codes = codesFor(op);
    assert.deepEqual(await codes.send(ACCOUNT, PHONE), {});
    assert.deepEqual(Object.keys(op.asked[0].body).sort(), ['message', 'phoneNumber']);
    assert.match(String(op.asked[0].body.message), /\{\{code\}\}/);
    assert.ok(String(op.asked[0].body.message).length <= 160);
    assert.match(op.asked[0].headers['x-correlator'], /^[0-9a-f-]{36}$/);

    assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'wrong');
    assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'wrong', 'the second confirm still checks the code');
    assert.equal(op.asked.length, 3, 'the second confirm never asks the operator');
  });

  it('drops a code the operator says expired, burned, or no longer knows', async () => {
    const answers = [
      [camara(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED'), 'expired'],
      [camara(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_FAILED'), 'used-up'],
      [camara(404, 'NOT_FOUND'), 'expired'],
    ] as const;
    for (const [answer, meaning] of answers) {
      const op = scripted(SENT, answer);
      const codes = codesFor(op);
      await codes.send(ACCOUNT, PHONE);
      assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), meaning, answer.body.code);
      assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'expired', 'nothing left to check');
      assert.equal(op.asked.length, 2);
    }
  });

  it('reads a code the operator calls malformed or out of range as a wrong code, which can be typed again', async () => {
    for (const answer of [camara(400, 'INVALID_ARGUMENT'), camara(400, 'OUT_OF_RANGE')]) {
      const op = scripted(SENT, answer, ACCEPTED);
      const codes = codesFor(op);
      await codes.send(ACCOUNT, PHONE);
      assert.equal(await codes.check(ACCOUNT, PHONE, 'ABCD'), 'wrong', answer.body.code);
      assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    }
  });

  it('never calls an outage a wrong code, and keeps the code so the same one works after', async () => {
    const outages: Array<[Reply, number]> = [
      [camara(401, 'UNAUTHENTICATED'), 401],
      [camara(403, 'PERMISSION_DENIED'), 403],
      [NO_SUCH_ROUTE, 404],
      [{ ...camara(429, 'TOO_MANY_REQUESTS'), headers: { 'retry-after': '30' } }, 429],
      [camara(500, 'INTERNAL'), 500],
      [{ status: 503, body: '<html>upstream down</html>' }, 503],
      ['hang', 503],
    ];
    for (const [answer, status] of outages) {
      const op = scripted(SENT, answer, ACCEPTED);
      const codes = codesFor(op, 'v1', 100);
      await codes.send(ACCOUNT, PHONE);
      await assert.rejects(codes.check(ACCOUNT, PHONE, '654321'), isCarrierError(status), String(status));
      assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right', `the code survives a ${status}`);
    }
    const busy = scripted(SENT, { ...camara(429, 'QUOTA_EXCEEDED'), headers: { 'retry-after': '30' } });
    const codes = codesFor(busy);
    await codes.send(ACCOUNT, PHONE);
    await assert.rejects(codes.check(ACCOUNT, PHONE, '1234'), (err: CarrierError) => err.retryAfterSecs === 30);
  });

  it("tells a number the operator won't text from an operator that is down", async () => {
    const refusals: Array<[Reply, OtpVersion, string]> = [
      [camara(403, 'ONE_TIME_PASSWORD_SMS.MAX_OTP_CODES_EXCEEDED'), 'v1', 'TOO_MANY_CODES'],
      [camara(403, 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_NOT_ALLOWED'), 'v1', 'NUMBER_REFUSED'],
      [camara(403, 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_BLOCKED'), 'v2', 'NUMBER_REFUSED'],
      [camara(400, 'INVALID_ARGUMENT'), 'v2', 'NUMBER_REFUSED'],
      [camara(404, 'IDENTIFIER_NOT_FOUND'), 'v2', 'NUMBER_UNKNOWN'],
      // 1.1.x used the generic NOT_FOUND for an unknown number; 2.0.0 renamed it.
      [camara(404, 'NOT_FOUND'), 'v1', 'NUMBER_UNKNOWN'],
    ];
    for (const [answer, version, code] of refusals) {
      await assert.rejects(
        codesFor(scripted(answer), version).send(ACCOUNT, PHONE),
        (err: unknown) => err instanceof CodeRefused && err.code === code,
        code,
      );
    }
    const outages: Array<[Reply, OtpVersion, number]> = [
      [camara(404, 'NOT_FOUND'), 'v2', 404],
      [NO_SUCH_ROUTE, 'v1', 404],
      [camara(401, 'UNAUTHENTICATED'), 'v1', 401],
      [camara(403, 'PERMISSION_DENIED'), 'v1', 403],
      [camara(429, 'TOO_MANY_REQUESTS'), 'v1', 429],
      [camara(429, 'QUOTA_EXCEEDED'), 'v2', 429],
      [camara(500, 'INTERNAL'), 'v1', 500],
      ['hang', 'v1', 503],
    ];
    for (const [answer, version, status] of outages) {
      await assert.rejects(
        codesFor(scripted(answer), version, 100).send(ACCOUNT, PHONE),
        isCarrierError(status),
        `${version} ${status}`,
      );
    }
  });

  it('refuses an authenticationId the version says is malformed', async () => {
    const odd = (authenticationId: string) => ({ status: 200, body: { authenticationId } });
    await assert.rejects(codesFor(scripted(odd('has spaces')), 'v1').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(codesFor(scripted(odd('x'.repeat(37))), 'v1').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(codesFor(scripted(odd('abc_123')), 'v2').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(
      codesFor(scripted({ status: 200, body: 'not json' }), 'v1').send(ACCOUNT, PHONE),
      isCarrierError(502),
    );
    assert.deepEqual(await codesFor(scripted(odd('abc_123')), 'v1').send(ACCOUNT, PHONE), {});
  });

  it('drops a code after five wrong tries, even where the operator would allow more', async () => {
    const wrong = camara(400, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP');
    const op = scripted(SENT, wrong, wrong, wrong, wrong, wrong);
    const codes = codesFor(op);
    await codes.send(ACCOUNT, PHONE);
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push(await codes.check(ACCOUNT, PHONE, '000000'));
    assert.deepEqual(seen, ['wrong', 'wrong', 'wrong', 'wrong', 'used-up']);
    assert.equal(await codes.check(ACCOUNT, PHONE, '000000'), 'expired');
    assert.equal(op.asked.length, 6);
  });
});
