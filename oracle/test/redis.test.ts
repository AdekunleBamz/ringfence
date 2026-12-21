import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RedisClient, RedisReplyError, parse } from '../src/redis.ts';
import { startFakeRedis } from './fake-redis.ts';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('Redis client', () => {
  it("signs in with the URL's user and password and keeps replies in order", async () => {
    const fake = await startFakeRedis({ user: 'oracle', password: 'p@ss word' });
    const redis = new RedisClient(fake.url.replace('redis://:', 'redis://oracle:'));
    try {
      assert.match(redis.where, /^redis:\/\/127\.0\.0\.1:\d+$/, 'no credentials in what gets logged');
      const replies = await redis.pipeline([['SET', 'a', '1'], ['GET', 'a'], ['INCR', 'a'], ['GET', 'none'], ['NOPE']]);
      assert.deepEqual(replies.slice(0, 4), ['OK', '1', 2, null]);
      assert.match(String(replies[4]), /unknown command/);
    } finally {
      redis.close();
      await fake.close();
    }
  });

  it('says when the server refuses the password, without showing it', async () => {
    const fake = await startFakeRedis({ password: 'the-right-one' });
    const redis = new RedisClient(fake.url.replace('the-right-one', 'not-this-one'));
    try {
      await assert.rejects(redis.pipeline([['PING']]), (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /refused the connection settings: WRONGPASS/);
        assert.doesNotMatch(err.message, /not-this-one|the-right-one/);
        return true;
      });
    } finally {
      await fake.close();
    }
  });

  it('opens a new connection after the old one drops', async () => {
    const fake = await startFakeRedis();
    const redis = new RedisClient(fake.url);
    try {
      assert.deepEqual(await redis.pipeline([['PING']]), ['PONG']);
      fake.dropConnections();
      await sleep(50);
      assert.deepEqual(await redis.pipeline([['PING']]), ['PONG']);
    } finally {
      redis.close();
      await fake.close();
    }
  });

  it("gives up on a server that doesn't answer, then works again", async () => {
    const fake = await startFakeRedis();
    const redis = new RedisClient(fake.url, { timeoutMs: 200 });
    try {
      await redis.pipeline([['SET', 'k', 'v']]);
      fake.hang(true);
      await assert.rejects(redis.pipeline([['GET', 'k']]), /no answer within 200 ms/);
      fake.hang(false);
      assert.deepEqual(await redis.pipeline([['GET', 'k']]), ['v']);
    } finally {
      redis.close();
      await fake.close();
    }
  });

  it('says so when nothing listens', async () => {
    const redis = new RedisClient('redis://127.0.0.1:1', { timeoutMs: 500 });
    await assert.rejects(redis.pipeline([['PING']]), /ECONNREFUSED/);
  });

  it('reads replies that arrive in pieces, nested arrays and missing values', () => {
    const reply = Buffer.from('*3\r\n$5\r\nhello\r\n*2\r\n:7\r\n$-1\r\n-ERR nope\r\n');
    assert.equal(parse(reply.subarray(0, 12), 0), null, 'half a reply waits for the rest');
    const [value, next] = parse(reply, 0) ?? [];
    assert.equal(next, reply.length);
    assert.ok(Array.isArray(value));
    assert.deepEqual(value.slice(0, 2), ['hello', [7, null]]);
    assert.ok(value[2] instanceof RedisReplyError && value[2].message === 'ERR nope');
  });
});
