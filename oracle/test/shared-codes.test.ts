import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { RedisCodeStore, StoreError } from '../src/code-store.ts';
import { OperatorCodes, ProviderCodes, codeHashKey, type CodeProvider } from '../src/link-codes.ts';
import { startMockCamara, type MockCamara } from '../src/mock-camara.ts';
import { RedisClient } from '../src/redis.ts';
import { startFakeRedis } from './fake-redis.ts';
import { startOracle } from './start-oracle.ts';

const PHONE = '+2348031234567';
const ACCOUNT = `C${'A'.repeat(55)}`;
const KEY = codeHashKey('test-pepper-0123456789');

describe('link codes shared by several oracles', () => {
  let fake: Awaited<ReturnType<typeof startFakeRedis>>;
  let operator: MockCamara;
  const clients: RedisClient[] = [];
  const redis = (timeoutMs?: number) => {
    const client = new RedisClient(fake.url, { timeoutMs });
    clients.push(client);
    return client;
  };
  // One oracle process: its own connection to the shared store, the same key as the others.
  const oracle = (opts: { key?: Buffer; timeoutMs?: number } = {}) =>
    new OperatorCodes({
      url: `${operator.url}/one-time-password-sms/v1`,
      version: 'v1',
      headers: {},
      timeoutMs: 2_000,
      store: new RedisCodeStore(redis(opts.timeoutMs)),
      hashKey: opts.key ?? KEY,
    });

  before(async () => {
    fake = await startFakeRedis();
    operator = await startMockCamara({ port: 0 });
  });
  after(async () => {
    clients.forEach((c) => c.close());
    await operator.close();
    await fake.close();
  });

  it('checks a code on another oracle than the one that sent it, and after a restart', async () => {
    const a = oracle();
    const b = oracle();
    await a.send(ACCOUNT, PHONE);
    const code = operator.lastCode(PHONE) ?? '';
    assert.equal(await b.check(ACCOUNT, PHONE, code === '000000' ? '111111' : '000000'), 'wrong');
    assert.equal(await a.check(ACCOUNT, PHONE, code), 'right');
    // The second confirm lands on a freshly started oracle. The operator has spent the code by now.
    const restarted = oracle();
    assert.equal(await restarted.check(ACCOUNT, PHONE, code), 'right');
    await restarted.spend(ACCOUNT, PHONE);
    assert.equal(await b.check(ACCOUNT, PHONE, code), 'expired');
  });

  it('adds up wrong tries across oracles', async () => {
    const alwaysWrong: CodeProvider = { send: async () => 'id-1', validate: async () => 'wrong' };
    const store = () => new RedisCodeStore(redis());
    const a = new ProviderCodes(alwaysWrong, { store: store(), hashKey: KEY });
    const b = new ProviderCodes(alwaysWrong, { store: store(), hashKey: KEY });
    await a.send(ACCOUNT, PHONE);
    const answers = [];
    for (const o of [a, b, a, b, a]) answers.push(await o.check(ACCOUNT, PHONE, '123456'));
    assert.deepEqual(answers, ['wrong', 'wrong', 'wrong', 'wrong', 'used-up']);
  });

  it('keeps no phone number or wallet in the store, so every oracle needs the same key', async () => {
    const a = oracle();
    await a.send(ACCOUNT, PHONE);
    const keys = fake.keys();
    assert.ok(keys.length > 0);
    for (const key of keys) {
      assert.match(key, /^ringfence:code:[0-9a-f]{64}:(id|wrong|ok)$/);
      assert.ok(!key.includes(PHONE.slice(1)) && !key.includes(ACCOUNT));
    }
    const otherKey = oracle({ key: codeHashKey('another-pepper') });
    assert.equal(await otherKey.check(ACCOUNT, PHONE, operator.lastCode(PHONE) ?? ''), 'expired');
  });

  it("keeps the code while the store is down, and doesn't count the outage as a try", async () => {
    const a = oracle({ timeoutMs: 200 });
    await a.send(ACCOUNT, PHONE);
    const code = operator.lastCode(PHONE) ?? '';
    fake.hang(true);
    await assert.rejects(a.check(ACCOUNT, PHONE, code), StoreError);
    fake.hang(false);
    assert.equal(await a.check(ACCOUNT, PHONE, code), 'right');
  });
});

describe('oracle and its code store', () => {
  it('answers 503 while the store is down, without counting a wrong code, and the code works after', async () => {
    const fake = await startFakeRedis();
    const operator = await startMockCamara({ port: 0 });
    const client = new RedisClient(fake.url, { timeoutMs: 200 });
    const codes = new OperatorCodes({
      url: `${operator.url}/one-time-password-sms/v1`,
      version: 'v1',
      headers: {},
      timeoutMs: 2_000,
      store: new RedisCodeStore(client),
      hashKey: KEY,
    });
    const oracle = await startOracle({ codes });
    try {
      const link = { account: ACCOUNT, phoneNumber: PHONE };
      assert.equal((await oracle.post('/link/start', link)).status, 200);
      const code = operator.lastCode(PHONE) ?? '';
      fake.hang(true);
      const down = await oracle.post('/link/verify', { ...link, code });
      assert.deepEqual([down.status, down.json.error.code, down.retryAfter], [503, 'CODE_STORE_UNAVAILABLE', '60']);
      assert.doesNotMatch(down.json.error.message, /127\.0\.0\.1|redis/i, 'details stay in the log');
      assert.ok(
        oracle.lines.some((line) => /^\[codes\] Redis redis:\/\/127\.0\.0\.1:\d+: no answer within 200 ms/.test(line)),
      );
      fake.hang(false);
      const back = await oracle.post('/link/verify', { ...link, code });
      assert.equal(back.status, 200);
      assert.match(back.json.phoneHash, /^[0-9a-f]{64}$/);
      const health = (await (await fetch(`${oracle.url}/health`)).json()) as Record<string, unknown>;
      assert.deepEqual(
        [health.codes, health.codeStore],
        ['operator', 'memory'],
        'the defaults, when the oracle is told nothing',
      );
    } finally {
      await oracle.stop();
      client.close();
      await operator.close();
      await fake.close();
    }
  });
});
