import { randomInt, timingSafeEqual } from 'node:crypto';

type Pending = { code: string; expiresAt: number; attemptsLeft: number };

/**
 * What a typed code turned out to be. "expired" also covers a code that was
 * never sent or is already spent; "used-up" means too many wrong tries burned it.
 */
export type CodeCheck = 'right' | 'wrong' | 'expired' | 'used-up';

/**
 * One-time codes that prove the person linking an account holds the phone.
 * Without this, anyone could link a stranger's number and read its swap
 * history off the chain.
 *
 * The oracle itself has the operator make and text its codes (OperatorCodes in
 * link-codes.ts). This book makes them locally, for tests that don't care how
 * a code travels.
 */
export class OtpBook {
  #pending = new Map<string, Pending>();
  #ttlSecs: number;
  #now: () => number;

  constructor(opts: { ttlSecs?: number; now?: () => number } = {}) {
    this.#ttlSecs = opts.ttlSecs ?? 600;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  issue(account: string, phone: string): string {
    if (this.#pending.size > 10_000) this.#sweep();
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    this.#pending.set(key(account, phone), { code, expiresAt: this.#now() + this.#ttlSecs, attemptsLeft: 5 });
    return code;
  }

  /**
   * "right" for the right code before it expires. A right code stays valid until
   * `spend`, because linking asks twice: once for the hash to sign, and once
   * more after the owner has signed it on chain. Five wrong tries burn it.
   */
  check(account: string, phone: string, code: string): CodeCheck {
    const k = key(account, phone);
    const p = this.#pending.get(k);
    if (!p || p.expiresAt < this.#now()) {
      this.#pending.delete(k);
      return 'expired';
    }
    const given = Buffer.from(code);
    const expected = Buffer.from(p.code);
    if (given.length === expected.length && timingSafeEqual(given, expected)) return 'right';
    p.attemptsLeft -= 1;
    if (p.attemptsLeft > 0) return 'wrong';
    this.#pending.delete(k);
    return 'used-up';
  }

  /** Forget the code once the link is done. */
  spend(account: string, phone: string): void {
    this.#pending.delete(key(account, phone));
  }

  #sweep() {
    const now = this.#now();
    for (const [k, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(k);
  }
}

const key = (account: string, phone: string) => `${account}|${phone}`;
