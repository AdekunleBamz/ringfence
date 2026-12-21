import { RedisReplyError, type RedisClient, type RedisCommand, type RedisReply } from './redis.ts';

/** The code store can't be reached. Not the user's doing, and their code isn't lost. */
export class StoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreError';
  }
}

/** A code that went out and hasn't been used up yet. */
export type PendingCode = {
  /** The provider's id for the code: CAMARA's authenticationId or a Twilio verification SID. */
  id: string;
  /** Keyed hash (hex) of the code the provider accepted, for the second confirm. Null until then. */
  confirmed: string | null;
  wrongTries: number;
};

/**
 * Where pending link codes wait between "send me a code" and the two
 * confirms. Keys are keyed hashes of the wallet and number, so the store
 * never sees a phone number. Everything in it expires with the code.
 */
export interface CodeStore {
  /** Where the codes are, for the startup log. Never holds a password. */
  readonly where: string;
  /** Keeps a new code for `ttlSecs`, in place of any earlier one for the same key. */
  start(key: string, id: string, ttlSecs: number): Promise<void>;
  /** The pending code, or null when there is none or it has expired. */
  get(key: string): Promise<PendingCode | null>;
  /** Counts one wrong try and returns the total, or null when the code is gone. */
  addWrong(key: string): Promise<number | null>;
  /**
   * Records the hash of the accepted code, unless a confirm already did.
   * Returns the hash that stands, or null when the code is gone.
   */
  confirm(key: string, digest: string): Promise<string | null>;
  /** Forgets the code. */
  drop(key: string): Promise<void>;
}

/** Codes in this process's memory: right for one oracle, and a restart forgets them. */
export class MemoryCodeStore implements CodeStore {
  readonly where = 'in memory';
  readonly #now: () => number;
  #codes = new Map<string, PendingCode & { expiresAtMs: number }>();

  /** `now` is in milliseconds. */
  constructor(now: () => number = Date.now) {
    this.#now = now;
  }

  async start(key: string, id: string, ttlSecs: number) {
    if (this.#codes.size > 10_000) this.#sweep();
    this.#codes.set(key, { id, confirmed: null, wrongTries: 0, expiresAtMs: this.#now() + ttlSecs * 1000 });
  }

  async get(key: string): Promise<PendingCode | null> {
    const p = this.#live(key);
    return p ? { id: p.id, confirmed: p.confirmed, wrongTries: p.wrongTries } : null;
  }

  async addWrong(key: string) {
    const p = this.#live(key);
    if (!p) return null;
    p.wrongTries += 1;
    return p.wrongTries;
  }

  async confirm(key: string, digest: string) {
    const p = this.#live(key);
    if (!p) return null;
    p.confirmed ??= digest;
    return p.confirmed;
  }

  async drop(key: string) {
    this.#codes.delete(key);
  }

  #live(key: string) {
    const p = this.#codes.get(key);
    if (p && p.expiresAtMs < this.#now()) {
      this.#codes.delete(key);
      return null;
    }
    return p ?? null;
  }

  #sweep() {
    const now = this.#now();
    for (const [k, p] of this.#codes) if (p.expiresAtMs < now) this.#codes.delete(k);
  }
}

/**
 * Codes in Redis, shared by every oracle that points at it and kept through
 * restarts. Each code is three keys that Redis expires together: the
 * provider's id, the wrong-try count and, once a code is accepted, its keyed
 * hash. The wrong-try count is an INCR, so two oracles counting at once don't
 * lose a try, and the hash is SET NX, so the first accepted code stands.
 */
export class RedisCodeStore implements CodeStore {
  readonly where: string;
  readonly #redis: RedisClient;
  readonly #prefix: string;

  constructor(redis: RedisClient, prefix = 'ringfence:code:') {
    this.#redis = redis;
    this.#prefix = prefix;
    this.where = `in Redis at ${redis.where}`;
  }

  async start(key: string, id: string, ttlSecs: number) {
    const k = this.#keys(key);
    await this.#run([
      ['SET', k.id, id, 'EX', ttlSecs],
      ['SET', k.wrong, 0, 'EX', ttlSecs],
      ['DEL', k.ok],
    ]);
  }

  async get(key: string): Promise<PendingCode | null> {
    const k = this.#keys(key);
    const [values] = await this.#run([['MGET', k.id, k.ok, k.wrong]]);
    const [id, ok, wrong] = Array.isArray(values) ? values : [];
    if (typeof id !== 'string') return null;
    return { id, confirmed: typeof ok === 'string' ? ok : null, wrongTries: Number(wrong ?? 0) || 0 };
  }

  async addWrong(key: string) {
    const k = this.#keys(key);
    const [tries, ttl] = await this.#run([
      ['INCR', k.wrong],
      ['PTTL', k.wrong],
    ]);
    // No expiry means the count had already expired and INCR started a new one: the code is gone.
    if (ttl === -1) {
      await this.#run([['DEL', k.wrong]]);
      return null;
    }
    return typeof tries === 'number' ? tries : null;
  }

  async confirm(key: string, digest: string) {
    const k = this.#keys(key);
    const [ttl] = await this.#run([['PTTL', k.id]]);
    if (typeof ttl !== 'number' || ttl <= 0) return null;
    const [, standing] = await this.#run([
      ['SET', k.ok, digest, 'NX', 'PX', ttl],
      ['GET', k.ok],
    ]);
    return typeof standing === 'string' ? standing : null;
  }

  async drop(key: string) {
    const k = this.#keys(key);
    await this.#run([['DEL', k.id, k.ok, k.wrong]]);
  }

  #keys(key: string) {
    const base = this.#prefix + key;
    return { id: `${base}:id`, ok: `${base}:ok`, wrong: `${base}:wrong` };
  }

  async #run(commands: RedisCommand[]): Promise<RedisReply[]> {
    let replies: RedisReply[];
    try {
      replies = await this.#redis.pipeline(commands);
    } catch (err) {
      throw new StoreError(`Redis ${this.#redis.where}: ${err instanceof Error ? err.message : String(err)}`);
    }
    const failed = replies.find((r) => r instanceof RedisReplyError);
    if (failed instanceof RedisReplyError) throw new StoreError(`Redis ${this.#redis.where}: ${failed.message}`);
    return replies;
  }
}

/**
 * Why a Redis at this address may not answer, when the address gives it
 * away: a Render internal URL (redis://red-…:6379) only works from Render
 * services in the same region. Empty when there's nothing to say.
 */
export function storeHint(where: string, onRender: boolean): string {
  const host = new URL(where).hostname;
  if (onRender || !/^red-[a-z0-9]+$/.test(host)) return '';
  return (
    " That's a Render internal URL, which only works from Render services in the same region. " +
    "On your own machine, leave CODE_STORE_URL unset, or use a local Redis or the Key Value's external URL."
  );
}
