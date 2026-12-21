import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CamaraCarrier } from '../src/carrier.ts';
import { OperatorCodes } from '../src/link-codes.ts';
import { startMockCamara, type MockCamara } from '../src/mock-camara.ts';
import { phoneHash } from '../src/phone.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { MemoryRegistry } from '../src/registry.ts';
import { createOracleServer } from '../src/server.ts';
import { LinkStore } from '../src/store.ts';
import { camara, scripted } from './scripted-operator.ts';

const PEPPER = 'test-pepper-0123456789';
const ACCOUNT = `C${'A'.repeat(55)}`;
const OTHER = `C${'B'.repeat(55)}`;
const RESTORED = `C${'D'.repeat(55)}`;
const PHONE = '+2348031234567';
const TOKEN = 'webhook-secret';

let mock: MockCamara;
let server: Server;
let base: string;
let registry: MemoryRegistry;

/** Room for every call a test makes; the limits get tests of their own. */
const roomy = () => ({
  checks: new RateLimiter(100, 1_000, 60_000),
  visitors: new RateLimiter(100, 1_000, 60_000),
  codes: {
    gap: new RateLimiter(100, 1_000, 60_000),
    perNumber: new RateLimiter(100, 1_000, 60_000),
    perAccount: new RateLimiter(100, 1_000, 60_000),
  },
});

async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, any> };
}

before(async () => {
  mock = await startMockCamara();
  registry = new MemoryRegistry();
  server = createOracleServer({
    registry,
    carrier: new CamaraCarrier(
      { baseUrl: mock.url, simSwapPath: '/sim-swap/v1', deviceSwapPath: '/device-swap/v1', headers: {}, timeoutMs: 2_000 },
      { name: 'mock-camara' },
    ),
    store: new LinkStore(null),
    // The same wiring as the live demo: codes go out through the operator's One Time Password SMS API.
    codes: new OperatorCodes({
      url: `${mock.url}/one-time-password-sms/v1`,
      version: 'v1',
      headers: {},
      timeoutMs: 2_000,
      peek: (phone) => mock.lastCode(phone),
    }),
    pepper: PEPPER,
    mode: 'mock',
    mockCamaraUrl: mock.url,
    webhookToken: TOKEN,
    limits: roomy(),
    log: () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  mock.setWebhook(`${base}/webhooks/camara`, TOKEN);
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await mock.close();
});

describe('mock operator (CAMARA SIM Swap v1 / Device Swap v1 / One Time Password SMS v1)', () => {
  it('vouches for a clean line with monitoredPeriod', async () => {
    const res = await fetch(`${mock.url}/sim-swap/v1/retrieve-date`, {
      method: 'POST',
      body: JSON.stringify({ phoneNumber: '+447700900123' }),
    });
    assert.deepEqual(await res.json(), { latestSimChange: null, monitoredPeriod: 120 });
  });

  it('reports the stolen-number fixture as swapped', async () => {
    const res = await fetch(`${mock.url}/sim-swap/v1/check`, {
      method: 'POST',
      body: JSON.stringify({ phoneNumber: '+99999991001', maxAge: 24 }),
    });
    assert.deepEqual(await res.json(), { swapped: true });
  });

  it('answers bad input the CAMARA way', async () => {
    const res = await fetch(`${mock.url}/sim-swap/v1/retrieve-date`, {
      method: 'POST',
      body: JSON.stringify({ phoneNumber: 'abc' }),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { code: string }).code, 'INVALID_ARGUMENT');
  });

  it('texts a one-time code and accepts it once', async () => {
    const otp = (path: string, body: unknown) =>
      fetch(`${mock.url}/one-time-password-sms/v1${path}`, { method: 'POST', body: JSON.stringify(body) });
    const sent = await otp('/send-code', { phoneNumber: '+447700900123', message: '{{code}} is your code' });
    const { authenticationId } = (await sent.json()) as { authenticationId: string };
    assert.match(authenticationId, /^[0-9a-f-]{36}$/);
    const code = mock.lastCode('+447700900123') ?? '';
    assert.match(code, /^\d{6}$/);

    const wrong = await otp('/validate-code', { authenticationId, code: code === '000000' ? '111111' : '000000' });
    assert.equal(wrong.status, 400);
    assert.equal(((await wrong.json()) as { code: string }).code, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP');
    assert.equal((await otp('/validate-code', { authenticationId, code })).status, 204);
    const again = await otp('/validate-code', { authenticationId, code });
    assert.equal(((await again.json()) as { code: string }).code, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED');

    const noPlace = await otp('/send-code', { phoneNumber: '+447700900123', message: 'no code here' });
    assert.equal(noPlace.status, 400);
  });
});

describe('link codes through the operator (CAMARA One Time Password SMS v1)', () => {
  const phone = '+447700900456';
  const makeCodes = (calls: string[] = []) =>
    new OperatorCodes({
      url: `${mock.url}/one-time-password-sms/v1`,
      version: 'v1',
      headers: {},
      timeoutMs: 2_000,
      peek: (p) => mock.lastCode(p),
      fetch: async (input, init) => {
        calls.push(String(input).split('/').at(-1) ?? '');
        return fetch(input, init);
      },
    });

  it('has the operator text the code, checks it there once, then remembers it for the second confirm', async () => {
    const calls: string[] = [];
    const codes = makeCodes(calls);
    const { devCode } = await codes.send(ACCOUNT, phone);
    assert.equal(devCode, mock.lastCode(phone));
    const code = devCode ?? '';
    assert.equal(await codes.check(ACCOUNT, phone, code === '000000' ? '111111' : '000000'), 'wrong');
    assert.equal(await codes.check(ACCOUNT, phone, code), 'right');
    assert.equal(await codes.check(ACCOUNT, phone, code), 'right');
    assert.deepEqual(calls, ['send-code', 'validate-code', 'validate-code']);
    assert.equal(await codes.check(OTHER, phone, code), 'expired', 'bound to the account');
    codes.spend(ACCOUNT, phone);
    assert.equal(await codes.check(ACCOUNT, phone, code), 'expired');
  });

  it('gives up on a code the operator has burned after too many wrong tries', async () => {
    const codes = makeCodes();
    const code = (await codes.send(ACCOUNT, phone)).devCode ?? '';
    const wrong = code === '000000' ? '111111' : '000000';
    // The bundled operator allows three tries, and says VERIFICATION_FAILED on the third wrong one.
    for (let i = 0; i < 2; i++) assert.equal(await codes.check(ACCOUNT, phone, wrong), 'wrong');
    assert.equal(await codes.check(ACCOUNT, phone, wrong), 'used-up');
    assert.equal(await codes.check(ACCOUNT, phone, code), 'expired');
  });

  it("reports an operator that can't be reached as a carrier error", async () => {
    const codes = new OperatorCodes({ url: 'http://127.0.0.1:9/otp', version: 'v1', headers: {}, timeoutMs: 500 });
    await assert.rejects(codes.send(ACCOUNT, phone), (err: Error) => err.name === 'CarrierError');
  });

  it("speaks v2 to the bundled operator, whose bodies are strict", async () => {
    const codes = new OperatorCodes({
      url: `${mock.url}/one-time-password-sms/v2`,
      version: 'v2',
      headers: {},
      timeoutMs: 2_000,
      peek: (p) => mock.lastCode(p),
    });
    const code = (await codes.send(ACCOUNT, phone)).devCode ?? '';
    assert.equal(await codes.check(ACCOUNT, phone, code === '000000' ? '111111' : '000000'), 'wrong');
    assert.equal(await codes.check(ACCOUNT, phone, code), 'right');
    // v2 refuses a field its spec doesn't declare, which is why the oracle sends only phoneNumber and message.
    const extra = await fetch(`${mock.url}/one-time-password-sms/v2/send-code`, {
      method: 'POST',
      body: JSON.stringify({ phoneNumber: phone, message: '{{code}}', sender: 'x' }),
    });
    assert.equal(extra.status, 400);
  });
});

describe('oracle flow', () => {
  it('hands out the phone hash only for the right code, then links once the chain agrees', async () => {
    const start = await call('POST', '/link/start', { account: ACCOUNT, phoneNumber: '+234 803 123 4567' });
    assert.equal(start.status, 200);
    assert.equal(start.json.phoneHash, undefined);
    assert.match(start.json.devCode, /^\d{6}$/);
    const code = start.json.devCode;

    const wrongCode = code === '000000' ? '111111' : '000000';
    const wrong = await call('POST', '/link/verify', { account: ACCOUNT, phoneNumber: PHONE, code: wrongCode });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.json.error.code, 'BAD_CODE');
    assert.equal(wrong.json.phoneHash, undefined);

    // Right code, but the owner hasn't signed registry.link yet: here's the hash to sign.
    const toSign = await call('POST', '/link/verify', { account: ACCOUNT, phoneNumber: PHONE, code });
    assert.equal(toSign.status, 200);
    assert.equal(toSign.json.linked, false);
    assert.match(toSign.json.phoneHash, /^[0-9a-f]{64}$/);

    registry.link(ACCOUNT, toSign.json.phoneHash);
    const ok = await call('POST', '/link/verify', { account: ACCOUNT, phoneNumber: PHONE, code });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.linked, true);
    assert.equal(ok.json.phoneHash, toSign.json.phoneHash);
    assert.match(ok.json.txHash, /^dryrun-/);
    assert.equal(ok.json.signals.simSwapAt, 0);
    assert.equal(ok.json.signals.simWindowSecs, 120 * 86_400);

    // The code is spent once the link is done.
    const reused = await call('POST', '/link/verify', { account: ACCOUNT, phoneNumber: PHONE, code });
    assert.equal(reused.status, 400);
    assert.equal(reused.json.error.code, 'CODE_EXPIRED');
  });

  it('reconnects a number that is already linked on chain, with no new link', async () => {
    // What an oracle restart looks like: the chain still has the link, the oracle's store doesn't.
    const phone = '+99955501234';
    registry.link(RESTORED, phoneHash(phone, PEPPER));
    const start = await call('POST', '/link/start', { account: RESTORED, phoneNumber: phone });
    const res = await call('POST', '/link/verify', { account: RESTORED, phoneNumber: phone, code: start.json.devCode });
    assert.equal(res.status, 200);
    assert.equal(res.json.linked, true);
    assert.match(res.json.txHash, /^dryrun-/);
    const status = await call('GET', `/status?account=${RESTORED}`);
    assert.equal(status.json.linked, true);
  });

  it("turns away codes that can't be real before asking the operator", async () => {
    await call('POST', '/link/start', { account: OTHER, phoneNumber: PHONE });
    for (const code of ['12', 'x'.repeat(5_000), 'ab-12', '']) {
      const res = await call('POST', '/link/verify', { account: OTHER, phoneNumber: PHONE, code });
      assert.equal(res.status, 400, `${code.slice(0, 12)}…`);
      assert.equal(res.json.error.code, 'BAD_CODE');
    }
  });

  it('tells a wrong code from one that is used up or gone', async () => {
    const start = await call('POST', '/link/start', { account: OTHER, phoneNumber: PHONE });
    const wrong = start.json.devCode === '000000' ? '111111' : '000000';
    const verify = (code: string) => call('POST', '/link/verify', { account: OTHER, phoneNumber: PHONE, code });
    const answers = [];
    for (let i = 0; i < 4; i++) answers.push((await verify(i === 3 ? start.json.devCode : wrong)).json.error.code);
    // Two wrong tries, the third burns it at the operator, and then even the right code is gone.
    assert.deepEqual(answers, ['BAD_CODE', 'BAD_CODE', 'CODE_USED_UP', 'CODE_EXPIRED']);
  });

  it('runs a fresh check on demand and refuses unknown accounts', async () => {
    const ok = await call('POST', '/check', { account: ACCOUNT });
    assert.equal(ok.status, 200);
    const missing = await call('POST', '/check', { account: OTHER });
    assert.equal(missing.status, 404);
    const bad = await call('POST', '/check', { account: 'GABC' });
    assert.equal(bad.status, 400);
  });

  it('raises the alarm on chain when the operator reports a SIM swap', async () => {
    const swap = await call('POST', '/demo/swap', { account: ACCOUNT, kind: 'sim' });
    assert.equal(swap.status, 200);
    assert.equal(swap.json.webhook.status, 200);
    const report = swap.json.webhook.body.reports[0];
    assert.equal(report.account, ACCOUNT);
    assert.ok(report.signals.simSwapAt > 0);

    const status = await call('GET', `/status?account=${ACCOUNT}`);
    assert.equal(status.json.linked, true);
    assert.equal(status.json.status.simSwapAt, report.signals.simSwapAt);
    // Anyone may ask about any wallet, so the answer names no number, not even masked.
    assert.equal('phone' in status.json, false);
    assert.doesNotMatch(JSON.stringify(status.json), /\+\d|•/);
  });

  it('keeps the alarm even if a later check says no swap', async () => {
    const before = await call('GET', `/status?account=${ACCOUNT}`);
    await call('POST', '/check', { account: ACCOUNT });
    const afterCheck = await call('GET', `/status?account=${ACCOUNT}`);
    assert.equal(afterCheck.json.status.simSwapAt, before.json.status.simSwapAt);
  });

  it('refuses notifications without the shared token', async () => {
    const res = await call('POST', '/webhooks/camara', { type: 'x.sim-swap.swapped', data: { phoneNumber: PHONE } });
    assert.equal(res.status, 401);
    const ignored = await call('POST', '/webhooks/camara', { type: 'something.else' }, { authorization: `Bearer ${TOKEN}` });
    assert.deepEqual(ignored.json, { ignored: true });
  });

  it('trusts no forwarded header unless configured to', async () => {
    const res = await call('GET', '/whoami', undefined, { 'x-forwarded-for': '1.2.3.4', 'true-client-ip': '5.6.7.8' });
    assert.equal(res.status, 200);
    assert.equal(res.json.address, '127.0.0.1');
  });

  it('answers CORS preflight and unknown routes', async () => {
    const pre = await fetch(`${base}/check`, { method: 'OPTIONS' });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), '*');
    const missing = await call('GET', '/nope');
    assert.equal(missing.status, 404);
  });
});

describe('oracle rate limits', () => {
  it('slows down a visitor asking for too many codes, faked headers or not, and an account asking for too many checks', async () => {
    const registry = new MemoryRegistry();
    const store = new LinkStore(null);
    registry.link(ACCOUNT, 'ab'.repeat(32));
    store.set({ account: ACCOUNT, phone: PHONE, phoneHash: 'ab'.repeat(32), verifiedAt: 0 });
    const strict = createOracleServer({
      registry,
      carrier: {
        name: 'clean-line',
        signals: async () => {
          const checkedAt = Math.floor(Date.now() / 1000);
          return { simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt };
        },
      },
      store,
      pepper: PEPPER,
      mode: 'mock',
      limits: { ...roomy(), checks: new RateLimiter(1, 10, 60_000), visitors: new RateLimiter(2, 10, 60_000) },
      clientIp: { header: 'true-client-ip', trustedProxies: 2 },
      log: () => {},
    });
    await new Promise<void>((resolve) => strict.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(strict.address() as AddressInfo).port}`;
    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as Record<string, any> };
    };
    try {
      // A new made-up X-Forwarded-For on every try doesn't get a visitor a fresh allowance.
      const codes = [];
      for (let i = 0; i < 3; i++) {
        const headers = {
          'x-forwarded-for': `198.51.100.${i}, 203.0.113.7, 104.22.17.40`,
          'true-client-ip': '203.0.113.7',
        };
        codes.push(await post('/link/start', { account: OTHER, phoneNumber: PHONE }, headers));
      }
      assert.deepEqual(codes.map((r) => r.status), [200, 200, 429]);
      assert.equal(codes[2].json.error.code, 'SLOW_DOWN');
      // Someone else behind the same proxy still gets in.
      const other = await post('/link/start', { account: OTHER, phoneNumber: PHONE }, { 'true-client-ip': '203.0.113.99' });
      assert.equal(other.status, 200);

      assert.equal((await post('/check', { account: ACCOUNT })).status, 200);
      const again = await post('/check', { account: ACCOUNT });
      assert.equal(again.status, 429);
      assert.equal(again.json.error.code, 'SLOW_DOWN');
    } finally {
      await new Promise<void>((resolve) => strict.close(() => resolve()));
    }
  });
});

/** An oracle on its own port, for tests that need their own operator or limits. */
async function startOracle(overrides: Partial<Parameters<typeof createOracleServer>[0]>) {
  const lines: string[] = [];
  const oracle = createOracleServer({
    registry: new MemoryRegistry(),
    carrier: { name: 'unused', signals: async () => ({ simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt: 0 }) },
    store: new LinkStore(null),
    pepper: PEPPER,
    mode: 'camara',
    limits: roomy(),
    clientIp: { header: 'true-client-ip', trustedProxies: 0 },
    log: (line) => lines.push(line),
    ...overrides,
  });
  await new Promise<void>((resolve) => oracle.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(oracle.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown, from = '203.0.113.1') => {
    const res = await fetch(`${url}${path}`, { method: 'POST', headers: { 'true-client-ip': from }, body: JSON.stringify(body) });
    return { status: res.status, retryAfter: res.headers.get('retry-after'), json: (await res.json()) as Record<string, any> };
  };
  const stop = () => new Promise<void>((resolve) => oracle.close(() => resolve()));
  return { post, stop, lines };
}

describe('oracle and an operator in trouble', () => {
  const operatorCodes = (op: ReturnType<typeof scripted>) =>
    new OperatorCodes({ url: 'https://operator.example/one-time-password-sms/v1', version: 'v1', headers: {}, timeoutMs: 1_000, fetch: op.fetch });
  const SENT = { status: 200, body: { authenticationId: 'a1b2c3d4-0000-4000-8000-000000000002' } };

  it('says the operator is down instead of calling the code wrong, and the same code works after', async () => {
    const op = scripted(SENT, camara(503, 'UNAVAILABLE', 'Service Unavailable'), { status: 204 });
    const oracle = await startOracle({ codes: operatorCodes(op) });
    try {
      const link = { account: ACCOUNT, phoneNumber: PHONE };
      assert.equal((await oracle.post('/link/start', link)).status, 200);
      const down = await oracle.post('/link/verify', { ...link, code: '482913' });
      assert.equal(down.status, 502);
      assert.equal(down.json.error.code, 'CARRIER_UNAVAILABLE');
      assert.doesNotMatch(down.json.error.message, /x-correlator|operator\.example/, 'details stay in the log');
      assert.ok(oracle.lines.some((line) => /^\[operator\] UNAVAILABLE \(503\): validate-code: .*x-correlator/.test(line)));
      assert.ok(oracle.lines.every((line) => !line.includes('482913')), 'the code never reaches the log');
      const again = await oracle.post('/link/verify', { ...link, code: '482913' });
      assert.equal(again.status, 200);
      assert.equal(again.json.linked, false);
    } finally {
      await oracle.stop();
    }
  });

  it("answers a busy operator, a refused number and the operator's own code limit plainly", async () => {
    const op = scripted(
      { ...camara(429, 'TOO_MANY_REQUESTS'), headers: { 'retry-after': '20' } },
      camara(403, 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_BLOCKED'),
      camara(403, 'ONE_TIME_PASSWORD_SMS.MAX_OTP_CODES_EXCEEDED'),
      camara(404, 'NOT_FOUND'),
    );
    const oracle = await startOracle({ codes: operatorCodes(op) });
    try {
      const start = () => oracle.post('/link/start', { account: ACCOUNT, phoneNumber: PHONE });
      const busy = await start();
      assert.deepEqual([busy.status, busy.json.error.code, busy.retryAfter], [503, 'OPERATOR_BUSY', '20']);
      const blocked = await start();
      assert.deepEqual([blocked.status, blocked.json.error.code], [422, 'NUMBER_REFUSED']);
      const flooded = await start();
      assert.deepEqual([flooded.status, flooded.json.error.code], [429, 'TOO_MANY_CODES']);
      const unknown = await start();
      assert.deepEqual([unknown.status, unknown.json.error.code], [422, 'NUMBER_UNKNOWN']);
    } finally {
      await oracle.stop();
    }
  });
});

describe('oracle code limits', () => {
  it('limits codes per number and per wallet, wherever the requests come from', async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const op = scripted(...Array.from({ length: 20 }, (_, i) => ({ status: 200, body: { authenticationId: `id-${i}` } })));
    const oracle = await startOracle({
      codes: new OperatorCodes({ url: 'https://operator.example/one-time-password-sms/v1', version: 'v1', headers: {}, timeoutMs: 1_000, fetch: op.fetch }),
      limits: {
        ...roomy(),
        codes: {
          gap: new RateLimiter(1, 1_000, 30_000, now),
          perNumber: new RateLimiter(2, 1_000, 15 * 60_000, now),
          perAccount: new RateLimiter(3, 1_000, 60 * 60_000, now),
        },
      },
    });
    const start = (account: string, phoneNumber: string, from: string) => oracle.post('/link/start', { account, phoneNumber }, from);
    try {
      assert.equal((await start(ACCOUNT, PHONE, '198.51.100.1')).status, 200);
      // Another wallet, from another address, asking for the same number right away: too soon.
      const soon = await start(OTHER, PHONE, '198.51.100.2');
      assert.deepEqual([soon.status, soon.json.error.code, soon.retryAfter], [429, 'TOO_MANY_CODES', '30']);
      assert.match(soon.json.error.message, /30 seconds/);
      clock += 31_000;
      assert.equal((await start(OTHER, PHONE, '198.51.100.3')).status, 200);
      clock += 31_000;
      // Two codes for this number in 15 minutes is the cap here, whoever asks.
      assert.equal((await start(RESTORED, PHONE, '198.51.100.4')).status, 429);

      // Many requests at once, from many addresses, still get one number one code.
      const burst = await Promise.all(
        Array.from({ length: 6 }, (_, i) => start(`C${String.fromCharCode(69 + i).repeat(55)}`, '+447700900999', `192.0.2.${i}`)),
      );
      assert.deepEqual(burst.map((r) => r.status).sort(), [200, 429, 429, 429, 429, 429]);

      // A wallet trying number after number runs into its own cap: 3 here.
      const numbers = ['+447700900101', '+447700900102', '+447700900103'];
      const tries = [];
      for (const n of numbers) tries.push((await start(ACCOUNT, n, '198.51.100.9')).status);
      assert.deepEqual(tries, [200, 200, 429]);
    } finally {
      await oracle.stop();
    }
  });

  it("doesn't count a code the operator never sent", async () => {
    const op = scripted(camara(500, 'INTERNAL'), { status: 200, body: { authenticationId: 'id-ok' } });
    const oracle = await startOracle({
      codes: new OperatorCodes({ url: 'https://operator.example/one-time-password-sms/v1', version: 'v1', headers: {}, timeoutMs: 1_000, fetch: op.fetch }),
      limits: { ...roomy(), codes: { ...roomy().codes, gap: new RateLimiter(1, 1_000, 30_000) } },
    });
    try {
      const link = { account: ACCOUNT, phoneNumber: PHONE };
      assert.equal((await oracle.post('/link/start', link)).status, 502);
      assert.equal((await oracle.post('/link/start', link)).status, 200, 'the failed try left the number its turn');
      assert.equal((await oracle.post('/link/start', link)).status, 429);
    } finally {
      await oracle.stop();
    }
  });
});

describe('oracle without a webhook token', () => {
  it('refuses every swap notification instead of trusting them all', async () => {
    const open = createOracleServer({
      registry: new MemoryRegistry(),
      carrier: { name: 'unused', signals: async () => ({ simSwapAt: 0, simWindowSecs: 0, deviceSwapAt: 0, checkedAt: 0 }) },
      store: new LinkStore(null),
      pepper: PEPPER,
      mode: 'mock',
      log: () => {},
    });
    await new Promise<void>((resolve) => open.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${(open.address() as AddressInfo).port}/webhooks/camara`;
    const event = JSON.stringify({ type: 'org.camaraproject.sim-swap.v0.swapped', data: { phoneNumber: PHONE } });
    try {
      for (const authorization of [undefined, 'Bearer ', 'Bearer null']) {
        const headers: Record<string, string> = authorization === undefined ? {} : { authorization };
        const res = await fetch(url, { method: 'POST', headers, body: event });
        assert.equal(res.status, 401, String(authorization));
      }
    } finally {
      await new Promise<void>((resolve) => open.close(() => resolve()));
    }
  });
});
