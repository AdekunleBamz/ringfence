/**
 * Per-key and overall limits over a sliding window. The fee relay uses it like
 * the kit's proxy does (10 a minute per address, 100 a minute overall), and the
 * oracle's other paid routes have limits of their own.
 */
export class RateLimiter {
  readonly #perKey: number;
  readonly #overall: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  #byKey = new Map<string, number[]>();
  #all: number[] = [];

  constructor(perKey: number, overall: number, windowMs: number, now: () => number = Date.now) {
    this.#perKey = perKey;
    this.#overall = overall;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Counts one request. False when this key, or everyone together, is over the limit. */
  take(key: string): boolean {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    this.#all = this.#all.filter((t) => t > cutoff);
    const mine = (this.#byKey.get(key) ?? []).filter((t) => t > cutoff);
    if (this.#byKey.size > 10_000) this.#byKey.clear();
    if (mine.length >= this.#perKey || this.#all.length >= this.#overall) {
      this.#byKey.set(key, mine);
      return false;
    }
    mine.push(now);
    this.#all.push(now);
    this.#byKey.set(key, mine);
    return true;
  }
}
