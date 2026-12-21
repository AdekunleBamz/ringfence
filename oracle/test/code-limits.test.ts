import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import {
  MemoryCodeLimits,
  RedisCodeLimits,
  codeLimiters,
  type CodeLimits,
  type CodeWindows,
} from '../src/code-limits.ts';
import { StoreError } from '../src/code-store.ts';
import { RedisClient } from '../src/redis.ts';
import { startFakeRedis } from './fake-redis.ts';
import { startOracle } from './start-oracle.ts';

/** The real windows, with a lower overall cap per number so tests can reach it. */
const WINDOWS: CodeWindows = {
  gap: { perKey: 1, overall: Infinity, windowMs: 30_000 },
  perNumber: { perKey: 3, overall: 5, windowMs: 15 * 60_000 },
  perAccount: { perKey: 5, overall: Infinity, windowMs: 60 * 60_000 },
};

type Opened = { limits: CodeLimits; at: (ms: number) => void; close: () => Promise<void> };

/** Each subject starts empty, on a clock the test sets. */
const subjects: Array<{ name: string; open: () => Promise<Opened> }> = [
  {
    name: 'memory',
    open: async () => {
      let t = 0;
      return {
        limits: new MemoryCodeLimits(codeLimiters(WINDOWS, () => t)),
        at: (ms) => {
          t = ms;
        },
        close: async () => {},
      };
    },
  },
  {
    name: 'Redis (the fake one in test/fake-redis.ts)',
    open: async () => {
      const fake = await startFakeRedis();
      const redis = new RedisClient(fake.url);
      let t = 0;
      return {
        limits: new RedisCodeLimits(redis, { windows: WINDOWS, now: () => t }),
        at: (ms) => {
          t = ms;
        },
        close: async () => {
          redis.close();
          await fake.close();
        },
      };
    },
  },
];
const realRedis = process.env.REDIS_TEST_URL;
if (realRedis) {
  subjects.push({
    name: `Redis at ${new RedisClient(realRedis).where}`,
    open: async () => {
      const redis = new RedisClient(realRedis);
      const prefix = `ringfence-test:${randomUUID()}:`;
      let t = Date.now();
      const start = t;
      return {
        limits: new RedisCodeLimits(redis, { windows: WINDOWS, prefix, now: () => t }),
        at: (ms) => {
          t = start + ms;
        },
        close: async () => {
          const [keys] = await redis.pipeline([['KEYS', `${prefix}*`]]);
          if (Array.isArray(keys) && keys.length) await redis.pipeline([['DEL', ...(keys as string[])]]);
          redis.close();
        },
      };
    },
  });
}

const waitOf = (r: Awaited<ReturnType<CodeLimits['reserve']>>) => ('waitMs' in r ? r.waitMs : 0);

for (const subject of subjects) {
  describe(`code limits: ${subject.name}`, () => {
    const run = (test: (s: Opened) => Promise<void>) => async () => {
      const s = await subject.open();
      try {
        await test(s);
      } finally {
        await s.close();
      }
    };

    it(
      'lets a number get one code every 30 seconds, says how long to wait, and never counts a refusal',
      run(async (s) => {
        s.at(0);
        assert.equal(waitOf(await s.limits.reserve('n1', 'wallet-a')), 0);
        s.at(10_000);
        assert.equal(waitOf(await s.limits.reserve('n1', 'wallet-b')), 20_000);
        // Had the refusal at 10 s counted, this would wait until 40 s.
        s.at(30_001);
        assert.equal(waitOf(await s.limits.reserve('n1', 'wallet-b')), 0);
      }),
    );

    it(
      'gives a number 3 codes in 15 minutes, and everyone 5 together',
      run(async (s) => {
        for (const t of [100_000, 140_000, 180_000]) {
          s.at(t);
          assert.equal(waitOf(await s.limits.reserve('n2', 'wallet-a')), 0);
        }
        s.at(220_000);
        assert.equal(waitOf(await s.limits.reserve('n2', 'wallet-b')), 780_000, 'until the code at 100 s ages out');
        for (const [t, n] of [
          [300_000, 'n3'],
          [310_000, 'n4'],
        ] as const) {
          s.at(t);
          assert.equal(waitOf(await s.limits.reserve(n, 'wallet-c')), 0);
        }
        s.at(320_000);
        assert.equal(waitOf(await s.limits.reserve('n5', 'wallet-d')), 680_000, 'five codes already went out');
      }),
    );

    it(
      'gives a wallet 5 codes an hour over every number it tries',
      run(async (s) => {
        for (let i = 0; i < 5; i += 1) {
          s.at(i * 1_000);
          assert.equal(waitOf(await s.limits.reserve(`m${i}`, 'wallet-w')), 0);
        }
        s.at(5_000);
        assert.equal(waitOf(await s.limits.reserve('m5', 'wallet-w')), 3_595_000);
      }),
    );

    it(
      'gives back exactly the code that never went out',
      run(async (s) => {
        s.at(0);
        const first = await s.limits.reserve('n9', 'wallet-a');
        assert.ok('ticket' in first);
        await first.ticket.refund();
        s.at(1_000);
        assert.equal(waitOf(await s.limits.reserve('n9', 'wallet-b')), 0);
        s.at(2_000);
        assert.equal(waitOf(await s.limits.reserve('n9', 'wallet-c')), 29_000);
      }),
    );
  });
}

describe('code limits shared in Redis', () => {
  it('counts for every oracle on the store, and through a restart', async () => {
    const fake = await startFakeRedis();
    const clients = [0, 1, 2].map(() => new RedisClient(fake.url));
    const [a, b, restarted] = clients.map((c) => new RedisCodeLimits(c, { windows: WINDOWS }));
    try {
      assert.equal(waitOf(await a.reserve('n1', 'wallet-a')), 0);
      assert.ok(waitOf(await b.reserve('n1', 'wallet-b')) > 29_000, 'the other oracle saw the first code');
      assert.ok(waitOf(await restarted.reserve('n1', 'wallet-b')) > 29_000, 'and so does a fresh one');
      for (const key of fake.keys()) assert.match(key, /^ringfence:limit:(gap|number|wallet):(n1|all|wallet-a)$/);
    } finally {
      clients.forEach((c) => c.close());
      await fake.close();
    }
  });

  it('lets no more than the limit through when oracles ask at the same moment', async () => {
    const fake = await startFakeRedis();
    const roomyGap = { ...WINDOWS, gap: { ...WINDOWS.gap, perKey: 100 } };
    const clients = [0, 1, 2, 3, 4, 5].map(() => new RedisClient(fake.url));
    try {
      const answers = await Promise.all(
        clients.map((c, i) => new RedisCodeLimits(c, { windows: roomyGap }).reserve('busy', `wallet-${i}`)),
      );
      const through = answers.filter((r) => 'ticket' in r).length;
      assert.ok(through >= 1 && through <= 3, `${through} got through`);
    } finally {
      clients.forEach((c) => c.close());
      await fake.close();
    }
  });

  it('turns a store that stops answering into a StoreError', async () => {
    const fake = await startFakeRedis();
    const redis = new RedisClient(fake.url, { timeoutMs: 200 });
    try {
      fake.hang(true);
      await assert.rejects(new RedisCodeLimits(redis).reserve('n1', 'wallet-a'), StoreError);
    } finally {
      redis.close();
      await fake.close();
    }
  });

  it('has the oracle refuse a second code to the same number from another oracle', async () => {
    const fake = await startFakeRedis();
    const clients = [new RedisClient(fake.url), new RedisClient(fake.url)];
    const [a, b] = await Promise.all(clients.map((c) => startOracle({ codeLimits: new RedisCodeLimits(c) })));
    try {
      const phoneNumber = '+2348031234567';
      const first = await a.post('/link/start', { account: `C${'A'.repeat(55)}`, phoneNumber });
      assert.equal(first.status, 200);
      const second = await b.post('/link/start', { account: `C${'B'.repeat(55)}`, phoneNumber });
      assert.deepEqual([second.status, second.json.error.code], [429, 'TOO_MANY_CODES']);
      assert.ok(Number(second.retryAfter) >= 29 && Number(second.retryAfter) <= 30);
    } finally {
      await a.stop();
      await b.stop();
      clients.forEach((c) => c.close());
      await fake.close();
    }
  });
});
