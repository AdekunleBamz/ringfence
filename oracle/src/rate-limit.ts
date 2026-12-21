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
    if (this.wait(key) > 0) return false;
    const now = this.#now();
    const mine = this.#byKey.get(key) ?? [];
    if (this.#byKey.size > 10_000) this.#byKey.clear();
    mine.push(now);
    this.#all.push(now);
    this.#byKey.set(key, mine);
    return true;
  }

  /** How many milliseconds until `take(key)` would succeed; 0 when it would now. Counts nothing. */
  wait(key: string): number {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    this.#all = this.#all.filter((t) => t > cutoff);
    const mine = (this.#byKey.get(key) ?? []).filter((t) => t > cutoff);
    if (mine.length) this.#byKey.set(key, mine);
    else this.#byKey.delete(key);
    let wait = 0;
    // The request that has to age out of the window before there is room again.
    if (mine.length >= this.#perKey) wait = mine[mine.length - this.#perKey] + this.#windowMs - now;
    if (this.#all.length >= this.#overall) {
      wait = Math.max(wait, this.#all[this.#all.length - this.#overall] + this.#windowMs - now);
    }
    return wait;
  }

  /** Hands back the last request counted for this key, for work that never happened. */
  refund(key: string): void {
    const t = this.#byKey.get(key)?.pop();
    if (t === undefined) return;
    const i = this.#all.lastIndexOf(t);
    if (i >= 0) this.#all.splice(i, 1);
  }
}
