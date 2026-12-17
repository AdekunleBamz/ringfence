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
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    this.#pending.set(key(account, phone), { code, expiresAt: this.#now() + this.#ttlSecs, attemptsLeft: 5 });
    return code;
  }

  /** True once, for the right code, before it expires or runs out of attempts. */
  verify(account: string, phone: string, code: string): boolean {
    const k = key(account, phone);
    const p = this.#pending.get(k);
    if (!p || p.expiresAt < this.#now()) {
      this.#pending.delete(k);
      return false;
    }
    p.attemptsLeft -= 1;
    const ok = code.length === p.code.length && timingSafeEqual(Buffer.from(code), Buffer.from(p.code));
    if (ok || p.attemptsLeft <= 0) this.#pending.delete(k);
    return ok;
  }
}

const key = (account: string, phone: string) => `${account}|${phone}`;
