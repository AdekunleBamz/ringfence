import { randomUUID } from 'node:crypto';
import { StoreError } from './code-store.ts';
import { RateLimiter } from './rate-limit.ts';
import { RedisClient, RedisReplyError, type RedisCommand, type RedisReply } from './redis.ts';

/** One sliding window: so many codes per key, and so many for everyone together. */
export type CodeWindow = { perKey: number; overall: number; windowMs: number };

/**
 * Link code limits. Each code is a text someone pays for, so a number gets
 * one every 30 seconds and 3 in 15 minutes (500 in all for everyone), and a
 * wallet gets 5 an hour over every number it tries.
 */
export const CODE_WINDOWS = {
  /** Per number, by its keyed hash: the wait between two codes. */
  gap: { perKey: 1, overall: Infinity, windowMs: 30_000 },
  /** Per number, by its keyed hash, over a longer window. */
  perNumber: { perKey: 3, overall: 500, windowMs: 15 * 60_000 },
  /** Per wallet, over every number it tries. */
  perAccount: { perKey: 5, overall: Infinity, windowMs: 60 * 60_000 },
} satisfies Record<string, CodeWindow>;

export type CodeWindows = Record<keyof typeof CODE_WINDOWS, CodeWindow>;

/** A counted code, to give back when no text went out. */
export type CodeTicket = { refund(): Promise<void> };

export interface CodeLimits {
  /** Where the counts are kept, for the startup log. */
  readonly where: string;
  /**
   * Counts one code against the number (its keyed hash) and the wallet, or
   * against neither when either is at a limit, and then says how many
   * milliseconds until there is room.
   */
  reserve(number: string, account: string): Promise<{ ticket: CodeTicket } | { waitMs: number }>;
}

/** The limiters a memory count needs, one per window. */
export type CodeLimiters = Record<keyof typeof CODE_WINDOWS, RateLimiter>;

/** RateLimiters for the code windows. */
export function codeLimiters(windows: CodeWindows = CODE_WINDOWS, now?: () => number): CodeLimiters {
  const make = (w: CodeWindow) => new RateLimiter(w.perKey, w.overall, w.windowMs, now);
  return { gap: make(windows.gap), perNumber: make(windows.perNumber), perAccount: make(windows.perAccount) };
}

/** Counts in this oracle's memory: right for one oracle, and a restart starts them over. */
export class MemoryCodeLimits implements CodeLimits {
  readonly where = 'in memory';
  readonly #limiters: CodeLimiters;

  constructor(limiters: CodeLimiters = codeLimiters()) {
    this.#limiters = limiters;
  }

  async reserve(number: string, account: string) {
    const l = this.#limiters;
    const slots: Array<[RateLimiter, string]> = [
      [l.gap, number],
      [l.perNumber, number],
      [l.perAccount, account],
    ];
    const waitMs = Math.max(...slots.map(([limiter, key]) => limiter.wait(key)));
    if (waitMs > 0) return { waitMs };
    for (const [limiter, key] of slots) limiter.take(key);
    return { ticket: { refund: async () => slots.forEach(([limiter, key]) => limiter.refund(key)) } };
  }
}

type Slot = { key: string; limit: number; windowMs: number };

/**
 * Counts in Redis, shared by every oracle that points at it and kept through
 * restarts. Each window is a sorted set of times per key, plus one for
 * everyone when there is an overall limit. A code adds itself first, then
 * counts, and takes itself back out if it went over. So two oracles counting
 * at the same moment may both be refused, but never both let through. Keys
 * expire with their window, and numbers only appear as keyed hashes.
 */
export class RedisCodeLimits implements CodeLimits {
  readonly where: string;
  readonly #redis: RedisClient;
  readonly #windows: CodeWindows;
  readonly #prefix: string;
  readonly #now: () => number;

  constructor(redis: RedisClient, opts: { windows?: CodeWindows; prefix?: string; now?: () => number } = {}) {
    this.#redis = redis;
    this.#windows = opts.windows ?? CODE_WINDOWS;
    this.#prefix = opts.prefix ?? 'ringfence:limit:';
    this.#now = opts.now ?? Date.now;
    this.where = `in Redis at ${redis.where}`;
  }

  async reserve(number: string, account: string) {
    const now = this.#now();
    const member = `${now}:${randomUUID()}`;
    const slots = this.#slots(number, account);
    const replies = await this.#run(
      slots.flatMap((s): RedisCommand[] => [
        ['ZREMRANGEBYSCORE', s.key, '-inf', now - s.windowMs],
        ['ZADD', s.key, now, member],
        ['ZCARD', s.key],
        ['PEXPIRE', s.key, s.windowMs],
      ]),
    );
    const counts = slots.map((_, i) => Number(replies[i * 4 + 2]));
    const refund = () => this.#run(slots.map((s): RedisCommand => ['ZREM', s.key, member])).then(() => {});
    if (slots.every((s, i) => counts[i] <= s.limit)) return { ticket: { refund } };

    // Over a limit: take this code back out everywhere, then find when the oldest entry in the way ages out.
    await refund();
    const blocked = slots.flatMap((s, i) => (counts[i] - 1 >= s.limit ? [{ s, rank: counts[i] - 1 - s.limit }] : []));
    const oldest = await this.#run(
      blocked.map(({ s, rank }): RedisCommand => ['ZRANGE', s.key, rank, rank, 'WITHSCORES']),
    );
    const waits = oldest.map((r, i) =>
      // Gone meanwhile: someone else's code aged out or was given back, so try again soon.
      Array.isArray(r) && r.length === 2 ? Number(r[1]) + blocked[i].s.windowMs - now : 1_000,
    );
    return { waitMs: Math.max(1, ...waits) };
  }

  #slots(number: string, account: string): Slot[] {
    const w = this.#windows;
    const per = (name: string, key: string, win: CodeWindow): Slot[] => [
      { key: `${this.#prefix}${name}:${key}`, limit: win.perKey, windowMs: win.windowMs },
      ...(Number.isFinite(win.overall)
        ? [{ key: `${this.#prefix}${name}:all`, limit: win.overall, windowMs: win.windowMs }]
        : []),
    ];
    return [
      ...per('gap', number, w.gap),
      ...per('number', number, w.perNumber),
      ...per('wallet', account, w.perAccount),
    ];
  }

  async #run(commands: RedisCommand[]): Promise<RedisReply[]> {
    if (!commands.length) return [];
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
