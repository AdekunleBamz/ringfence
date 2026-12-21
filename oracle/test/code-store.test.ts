import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { MemoryCodeStore, RedisCodeStore, StoreError, storeHint, type CodeStore } from '../src/code-store.ts';
import { RedisClient } from '../src/redis.ts';
import { startFakeRedis } from './fake-redis.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Opened = { store: CodeStore; pass: (ms: number) => Promise<void>; close: () => Promise<void> };

/**
 * Every store gets the same tests. Memory and the fake Redis move their clocks;
 * a real Redis (REDIS_TEST_URL, e.g. redis://127.0.0.1:6379) needs real waiting.
 */
const subjects: Array<{ name: string; open: () => Promise<Opened> }> = [
  {
    name: 'memory',
    open: async () => {
      let t = Date.now();
      return {
        store: new MemoryCodeStore(() => t),
        pass: async (ms) => {
          t += ms;
        },
        close: async () => {},
      };
    },
  },
  {
    name: 'Redis (the fake one in test/fake-redis.ts)',
    open: async () => {
      const fake = await startFakeRedis({ password: 'test-password' });
      const redis = new RedisClient(fake.url);
      return {
        store: new RedisCodeStore(redis),
        pass: async (ms) => fake.advance(ms),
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
      return {
        store: new RedisCodeStore(redis, prefix),
        pass: (ms) => sleep(ms),
        close: async () => {
          const [keys] = await redis.pipeline([['KEYS', `${prefix}*`]]);
          if (Array.isArray(keys) && keys.length) await redis.pipeline([['DEL', ...(keys as string[])]]);
          redis.close();
        },
      };
    },
  });
}

for (const subject of subjects) {
  describe(`code store: ${subject.name}`, () => {
    let s: Opened;
    before(async () => {
      s = await subject.open();
    });
    after(() => s.close());

    it('keeps a code until it expires', async () => {
      await s.store.start('k1', 'id-1', 1);
      assert.deepEqual(await s.store.get('k1'), { id: 'id-1', confirmed: null, wrongTries: 0 });
      await s.pass(1_100);
      assert.equal(await s.store.get('k1'), null);
    });

    it('counts wrong tries, and none once the code is gone', async () => {
      await s.store.start('k2', 'id-2', 60);
      assert.equal(await s.store.addWrong('k2'), 1);
      assert.equal(await s.store.addWrong('k2'), 2);
      assert.equal((await s.store.get('k2'))?.wrongTries, 2);
      await s.store.drop('k2');
      assert.equal(await s.store.addWrong('k2'), null);
      assert.equal(await s.store.get('k2'), null);
    });

    it('keeps the first accepted code, and forgets it with the code', async () => {
      await s.store.start('k3', 'id-3', 1);
      assert.equal(await s.store.confirm('k3', 'aa'), 'aa');
      assert.equal(await s.store.confirm('k3', 'bb'), 'aa', 'the first accepted code stands');
      assert.equal((await s.store.get('k3'))?.confirmed, 'aa');
      await s.pass(1_100);
      assert.equal(await s.store.get('k3'), null);
      assert.equal(await s.store.confirm('k3', 'cc'), null);
    });

    it('replaces an old code, tries and all', async () => {
      await s.store.start('k4', 'id-4', 60);
      await s.store.addWrong('k4');
      await s.store.confirm('k4', 'aa');
      await s.store.start('k4', 'id-5', 60);
      assert.deepEqual(await s.store.get('k4'), { id: 'id-5', confirmed: null, wrongTries: 0 });
    });
  });
}

describe('code store errors', () => {
  it("turns a Redis that doesn't answer into a StoreError, and works again after", async () => {
    const fake = await startFakeRedis();
    const store = new RedisCodeStore(new RedisClient(fake.url, { timeoutMs: 200 }));
    try {
      await store.start('k', 'id', 60);
      fake.hang(true);
      await assert.rejects(
        store.get('k'),
        (err: unknown) => err instanceof StoreError && /no answer within 200 ms/.test(err.message),
      );
      fake.hang(false);
      assert.equal((await store.get('k'))?.id, 'id');
    } finally {
      await fake.close();
    }
  });

  it('turns an error reply into a StoreError', async () => {
    const fake = await startFakeRedis({ password: 'pw' });
    const store = new RedisCodeStore(new RedisClient(fake.url.replace(':pw@', '@')));
    try {
      await assert.rejects(store.get('k'), (err: unknown) => err instanceof StoreError && /NOAUTH/.test(err.message));
    } finally {
      await fake.close();
    }
  });
});

describe('code store hints', () => {
  it('explains a Render internal URL used away from Render, and nothing else', () => {
    assert.match(storeHint('redis://red-dckmdsc9v7es7380216g:6379', false), /Render internal URL/);
    assert.equal(storeHint('redis://red-dckmdsc9v7es7380216g:6379', true), '', 'on Render it works');
    assert.equal(storeHint('redis://127.0.0.1:6379', false), '');
    assert.equal(
      storeHint('rediss://frankfurt-keyvalue.render.com:6379', false),
      '',
      'the external URL works anywhere',
    );
  });
});
