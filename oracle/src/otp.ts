import { randomInt, timingSafeEqual } from 'node:crypto';

type Pending = { code: string; expiresAt: number; attemptsLeft: number };

/**
 * One-time codes that prove the person linking an account holds the phone.
 * Without this, anyone could link a stranger's number and read its swap
 * history off the chain.
 *
 * Delivery is out of scope here: in demo mode the code is returned to the app.
 * A production oracle would send it by SMS or, better, skip it entirely with
 * CAMARA Number Verification, which asks the network instead of the user.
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
   * True for the right code before it expires. A right code stays valid until
   * `spend`, because linking asks twice: once for the hash to sign, and once
   * more after the owner has signed it on chain. Five wrong tries burn it.
   */
  check(account: string, phone: string, code: string): boolean {
    const k = key(account, phone);
    const p = this.#pending.get(k);
    if (!p || p.expiresAt < this.#now()) {
      this.#pending.delete(k);
      return false;
    }
    const given = Buffer.from(code);
    const expected = Buffer.from(p.code);
    const ok = given.length === expected.length && timingSafeEqual(given, expected);
    if (!ok) {
      p.attemptsLeft -= 1;
      if (p.attemptsLeft <= 0) this.#pending.delete(k);
    }
    return ok;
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
