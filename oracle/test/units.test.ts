import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { IncomingMessage } from 'node:http';
import { clientAddress } from '../src/client-address.ts';
import { parseSwapEvent } from '../src/cloudevents.ts';
import { loadConfig } from '../src/config.ts';
import { OtpBook } from '../src/otp.ts';
import { maskPhone, normalizePhone, phoneHash } from '../src/phone.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { signalsFromEvent, toSignals, UNBOUNDED_WINDOW_SECS } from '../src/signals.ts';

const PEPPER = 'test-pepper-0123456789';

describe('phone', () => {
  it('normalizes common formats to E.164', () => {
    assert.equal(normalizePhone('+234 803 123 4567'), '+2348031234567');
    assert.equal(normalizePhone('+1 (555) 010-0000'), '+15550100000');
  });

  it('rejects numbers without a country code', () => {
    assert.throws(() => normalizePhone('08031234567'));
    assert.throws(() => normalizePhone('+0123456789'));
    assert.throws(() => normalizePhone(''));
  });

  it('hashes with the pepper, so the chain never sees the number', () => {
    const a = phoneHash('+2348031234567', PEPPER);
    assert.match(a, /^[0-9a-f]{64}$/);
    assert.equal(a, phoneHash('+2348031234567', PEPPER));
    assert.notEqual(a, phoneHash('+2348031234567', `${PEPPER}x`));
    assert.notEqual(a, phoneHash('+2348031234568', PEPPER));
  });

  it('refuses a weak pepper', () => {
    assert.throws(() => phoneHash('+2348031234567', 'short'));
  });

  it('masks numbers for logs', () => {
    assert.equal(maskPhone('+2348031234567'), '+234••••••4567');
  });
});

describe('toSignals', () => {
  const at = 1_800_000_000;

  it('uses the swap date when the carrier gives one', () => {
    const s = toSignals({ latestSimChange: '2027-01-15T08:00:00Z' }, { latestDeviceChange: '2027-01-14T08:00:00Z' }, at);
    assert.equal(s.simSwapAt, Date.parse('2027-01-15T08:00:00Z') / 1000);
    assert.equal(s.simWindowSecs, UNBOUNDED_WINDOW_SECS);
    assert.equal(s.deviceSwapAt, Date.parse('2027-01-14T08:00:00Z') / 1000);
    assert.equal(s.checkedAt, at);
  });

  it('turns "null + monitoredPeriod" into a vouched window', () => {
    const s = toSignals({ latestSimChange: null, monitoredPeriod: 120 }, null, at);
    assert.deepEqual(s, { simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt: at });
  });

  it('fails closed on a bare null', () => {
    const s = toSignals({ latestSimChange: null }, null, at);
    assert.equal(s.simWindowSecs, 0);
  });

  it('rejects garbage timestamps', () => {
    assert.throws(() => toSignals({ latestSimChange: 'yesterday' }, null, at));
  });

  it('builds fail-closed signals from a notification alone', () => {
    assert.deepEqual(signalsFromEvent('sim', 100, 200), { simSwapAt: 100, simWindowSecs: 0, deviceSwapAt: 0, checkedAt: 200 });
    assert.deepEqual(signalsFromEvent('device', 100, 200), { simSwapAt: 0, simWindowSecs: 0, deviceSwapAt: 100, checkedAt: 200 });
  });
});

describe('parseSwapEvent', () => {
  const event = (type: string, data: unknown, time = '2027-01-15T08:00:00Z') => ({
    id: '1',
    source: 'urn:test',
    specversion: '1.0',
    type,
    time,
    data,
  });

  it('reads SIM and device swap notifications', () => {
    const sim = parseSwapEvent(event('org.camaraproject.sim-swap-subscriptions.v0.swapped', { phoneNumber: '+2348031234567' }));
    assert.deepEqual(sim, { kind: 'sim', phoneNumber: '+2348031234567', at: Date.parse('2027-01-15T08:00:00Z') / 1000 });
    const device = parseSwapEvent(
      event('org.camaraproject.device-swap-subscriptions.v0.swapped', { device: { phoneNumber: '+2348031234567' } }),
    );
    assert.equal(device?.kind, 'device');
  });

  it('ignores other events and junk', () => {
    assert.equal(parseSwapEvent(event('org.camaraproject.sim-swap-subscriptions.v0.subscription-ends', {})), null);
    assert.equal(parseSwapEvent(event('org.camaraproject.sim-swap-subscriptions.v0.swapped', {})), null);
    assert.equal(parseSwapEvent('nope'), null);
    assert.equal(parseSwapEvent(null), null);
  });

  it('falls back to now when the time is missing', () => {
    const e = parseSwapEvent(event('x.sim-swap.swapped', { phoneNumber: '+2348031234567' }, 'not a date'), () => 42);
    assert.equal(e?.at, 42);
  });
});

describe('OtpBook', () => {
  it('keeps accepting the right code until it is spent', () => {
    const otp = new OtpBook();
    const code = otp.issue('C1', '+1');
    assert.equal(otp.check('C1', '+1', code), 'right');
    assert.equal(otp.check('C1', '+1', code), 'right');
    otp.spend('C1', '+1');
    assert.equal(otp.check('C1', '+1', code), 'expired');
  });

  it('expires codes', () => {
    let now = 0;
    const otp = new OtpBook({ ttlSecs: 60, now: () => now });
    const code = otp.issue('C1', '+1');
    now = 61;
    assert.equal(otp.check('C1', '+1', code), 'expired');
  });

  it('burns the code on the fifth wrong try', () => {
    const otp = new OtpBook();
    const code = otp.issue('C1', '+1');
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 4; i++) assert.equal(otp.check('C1', '+1', wrong), 'wrong');
    assert.equal(otp.check('C1', '+1', wrong), 'used-up');
    assert.equal(otp.check('C1', '+1', code), 'expired');
  });

  it('treats a code with odd characters as wrong instead of throwing', () => {
    const otp = new OtpBook();
    otp.issue('C1', '+1');
    assert.equal(otp.check('C1', '+1', '12345é'), 'wrong');
  });

  it('binds the code to the account and number', () => {
    const otp = new OtpBook();
    const code = otp.issue('C1', '+1');
    assert.equal(otp.check('C2', '+1', code), 'expired');
    assert.equal(otp.check('C1', '+2', code), 'expired');
  });
});

describe('clientAddress', () => {
  const request = (headers: Record<string, string>, remoteAddress = '10.0.0.9') =>
    ({ headers, socket: { remoteAddress } }) as unknown as IncomingMessage;
  const render = { header: 'true-client-ip', trustedProxies: 2 };

  it('trusts no header unless told to', () => {
    const req = request({ 'x-forwarded-for': '1.2.3.4', 'true-client-ip': '5.6.7.8' });
    assert.equal(clientAddress(req), '10.0.0.9');
  });

  it("reads the header the proxy sets and ignores what the caller wrote into X-Forwarded-For", () => {
    const req = request({ 'true-client-ip': '203.0.113.7', 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 104.22.17.40' });
    assert.equal(clientAddress(req, render), '203.0.113.7');
  });

  it('counts in from the right of X-Forwarded-For when that header is missing', () => {
    // The caller sent "1.2.3.4"; Cloudflare appended the real address, Render appended Cloudflare's.
    const req = request({ 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 104.22.17.40' });
    assert.equal(clientAddress(req, render), '203.0.113.7');
    assert.equal(clientAddress(req, { trustedProxies: 1 }), '104.22.17.40');
  });

  it('falls back to the socket when X-Forwarded-For is shorter than the proxy chain', () => {
    assert.equal(clientAddress(request({ 'x-forwarded-for': '203.0.113.7' }), render), '10.0.0.9');
    assert.equal(clientAddress(request({}), render), '10.0.0.9');
  });
});

describe('loadConfig', () => {
  it("uses Render's proxy layout on Render and nothing elsewhere, unless told otherwise", () => {
    assert.deepEqual(loadConfig({ DRY_RUN: '1' }).clientIp, { header: null, trustedProxies: 0 });
    assert.deepEqual(loadConfig({ DRY_RUN: '1', RENDER: 'true' }).clientIp, { header: 'true-client-ip', trustedProxies: 2 });
    const custom = loadConfig({ DRY_RUN: '1', RENDER: 'true', CLIENT_IP_HEADER: 'CF-Connecting-IP', TRUSTED_PROXIES: '1' });
    assert.deepEqual(custom.clientIp, { header: 'cf-connecting-ip', trustedProxies: 1 });
    assert.throws(() => loadConfig({ DRY_RUN: '1', TRUSTED_PROXIES: 'two' }), /TRUSTED_PROXIES/);
  });

  it('will not run against a real operator without a webhook token', () => {
    const live = {
      CARRIER_MODE: 'camara',
      CAMARA_BASE_URL: 'https://operator.example/camara',
      PHONE_PEPPER: 'p'.repeat(32),
      REGISTRY_ID: `C${'A'.repeat(55)}`,
      ORACLE_SECRET: 'not-checked-here',
    };
    assert.throws(() => loadConfig(live), /WEBHOOK_TOKEN/);
    assert.equal(loadConfig({ ...live, WEBHOOK_TOKEN: 'shared-secret' }).webhookToken, 'shared-secret');
    // A dry run or the bundled mock operator can start without one: the oracle makes one up.
    assert.equal(loadConfig({ ...live, DRY_RUN: '1' }).webhookToken, null);
    assert.equal(loadConfig({ DRY_RUN: '1' }).webhookToken, null);
  });

  const operator = { DRY_RUN: '1', CARRIER_MODE: 'camara', CAMARA_BASE_URL: 'https://operator.example/camara/' };
  const camaraOf = (env: NodeJS.ProcessEnv) => {
    const { carrier } = loadConfig(env);
    assert.equal(carrier.mode, 'camara');
    return carrier as Extract<typeof carrier, { mode: 'camara' }>;
  };

  it('pins the One Time Password SMS version instead of guessing it from the path', () => {
    assert.deepEqual(
      [camaraOf(operator).otpVersion, camaraOf(operator).otpPath, camaraOf(operator).baseUrl],
      ['v1', '/one-time-password-sms/v1', 'https://operator.example/camara'],
    );
    assert.equal(camaraOf({ ...operator, CAMARA_OTP_VERSION: 'v2' }).otpPath, '/one-time-password-sms/v2');
    const moved = camaraOf({ ...operator, CAMARA_OTP_VERSION: 'v2', CAMARA_OTP_PATH: '/otp/v2' });
    assert.deepEqual([moved.otpVersion, moved.otpPath], ['v2', '/otp/v2']);
    assert.throws(() => loadConfig({ ...operator, CAMARA_OTP_VERSION: 'v3' }), /CAMARA_OTP_VERSION must be v1/);
    assert.deepEqual(camaraOf(operator).scopes, {
      simSwap: 'sim-swap:retrieve-date',
      deviceSwap: 'device-swap:retrieve-date',
      otp: 'one-time-password-sms:send-validate',
    });
    assert.equal(camaraOf({ ...operator, CAMARA_SCOPE: 'openid all' }).scopes.otp, 'openid all');
  });

  it('reads client credentials for the token endpoint, and refuses ones that cannot work', () => {
    const oauth = { ...operator, CAMARA_TOKEN_URL: 'https://operator.example/oauth/token', CAMARA_CLIENT_ID: 'ringfence' };
    assert.equal(camaraOf(operator).token, null);
    assert.deepEqual(camaraOf({ ...oauth, CAMARA_CLIENT_SECRET: 'shh' }).token?.auth, { method: 'client_secret_basic', secret: 'shh' });
    assert.equal(camaraOf({ ...oauth, CAMARA_CLIENT_SECRET: 'shh', CAMARA_CLIENT_AUTH: 'client_secret_post' }).token?.auth.method, 'client_secret_post');

    // A key turns on private_key_jwt, CAMARA's method. Hosts often keep the PEM on one line with \n in it.
    const pem = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const oneLine = camaraOf({ ...oauth, CAMARA_CLIENT_KEY: pem.replace(/\n/g, '\\n'), CAMARA_CLIENT_KEY_ID: 'k1' }).token?.auth;
    assert.equal(oneLine?.method, 'private_key_jwt');
    assert.equal(oneLine?.method === 'private_key_jwt' && oneLine.keyId, 'k1');
    assert.equal(oneLine?.method === 'private_key_jwt' && oneLine.alg, 'ES256');
    const keyAlg = (env: NodeJS.ProcessEnv) => {
      const auth = camaraOf(env).token?.auth;
      return auth?.method === 'private_key_jwt' ? auth.alg : null;
    };
    const rsaPem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.equal(keyAlg({ ...oauth, CAMARA_CLIENT_KEY: rsaPem }), 'RS256');
    assert.equal(keyAlg({ ...oauth, CAMARA_CLIENT_KEY: rsaPem, CAMARA_CLIENT_KEY_ALG: 'PS256' }), 'PS256');
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_KEY: pem, CAMARA_CLIENT_KEY_ALG: 'PS256' }), /CAMARA_CLIENT_KEY_ALG: PS256 doesn't work with an EC key/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_KEY: rsaPem, CAMARA_CLIENT_KEY_ALG: 'HS256' }), /CAMARA_CLIENT_KEY_ALG/);
    const file = join(mkdtempSync(join(tmpdir(), 'ringfence-')), 'client.pem');
    writeFileSync(file, pem);
    assert.equal(camaraOf({ ...oauth, CAMARA_CLIENT_KEY_FILE: file }).token?.auth.method, 'private_key_jwt');

    assert.throws(() => loadConfig({ ...oauth, CAMARA_TOKEN_URL: 'http://operator.example/token', CAMARA_CLIENT_SECRET: 'shh' }), /https/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_ID: '', CAMARA_CLIENT_SECRET: 'shh' }), /CAMARA_CLIENT_ID/);
    assert.throws(() => loadConfig(oauth), /needs a key or a secret.*setup:operator-key/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_AUTH: 'client_secret_post' }), /CAMARA_CLIENT_SECRET is missing/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_AUTH: 'private_key_jwt' }), /CAMARA_CLIENT_KEY/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_SECRET: 'shh', CAMARA_CLIENT_AUTH: 'mtls' }), /CAMARA_CLIENT_AUTH/);
    assert.throws(() => loadConfig({ ...oauth, CAMARA_CLIENT_KEY_FILE: join(tmpdir(), 'no-such-key.pem') }), /can't be read/);
    const both = { ...oauth, CAMARA_CLIENT_SECRET: 'shh', CAMARA_HEADERS: '{"Authorization":"Bearer x"}' };
    assert.throws(() => loadConfig(both), /not both/);
  });

  it("shows Render's commit, shortened, and nothing when there isn't one", () => {
    assert.equal(loadConfig({ DRY_RUN: '1', RENDER_GIT_COMMIT: 'b0aadf6c01cb2da3a3baefd9c3e2e13442cda81c' }).commit, 'b0aadf6');
    assert.equal(loadConfig({ DRY_RUN: '1' }).commit, null);
  });
});

describe('RateLimiter', () => {
  it('says how long until there is room, without counting the question', () => {
    let now = 0;
    const limiter = new RateLimiter(2, 10, 1_000, () => now);
    assert.equal(limiter.wait('a'), 0);
    assert.equal(limiter.take('a'), true);
    now = 400;
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.wait('a'), 600, 'the first request leaves the window at 1000');
    assert.equal(limiter.wait('a'), 600);
    assert.equal(limiter.take('a'), false);
    now = 999;
    assert.equal(limiter.wait('a'), 1);
    now = 1_000;
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.wait('a'), 400, 'now the request at 400 is the oldest');
  });

  it('gives back a request that never happened', () => {
    const limiter = new RateLimiter(1, 1, 60_000, () => 0);
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('b'), false, 'the overall cap is full');
    limiter.refund('a');
    assert.equal(limiter.take('b'), true);
    limiter.refund('nobody');
  });
});
