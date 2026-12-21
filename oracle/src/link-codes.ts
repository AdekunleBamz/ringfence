import { createHash, timingSafeEqual } from 'node:crypto';
import { CarrierError } from './carrier.ts';
import type { OtpBook } from './otp.ts';

/** How a link code reaches the phone, and how the oracle checks it. */
export interface LinkCodes {
  /** Sends a code to the number. Only in demo mode does the result carry the code, for the app to show. */
  send(account: string, phone: string): Promise<{ devCode?: string }>;
  /**
   * True for the right code. Linking confirms twice (once to get the hash to
   * sign, once after the chain has it), so a right code keeps working until `spend`.
   */
  check(account: string, phone: string, code: string): Promise<boolean>;
  /** Forget the code once the link is done. */
  spend(account: string, phone: string): void;
}

/** Codes the oracle makes and checks itself. The tests use these; no real phone ever gets one. */
export class LocalCodes implements LinkCodes {
  readonly #book: OtpBook;
  readonly #showCode: boolean;

  constructor(book: OtpBook, opts: { showCode: boolean }) {
    this.#book = book;
    this.#showCode = opts.showCode;
  }

  async send(account: string, phone: string) {
    const code = this.#book.issue(account, phone);
    return this.#showCode ? { devCode: code } : {};
  }

  async check(account: string, phone: string, code: string) {
    return this.#book.check(account, phone, code);
  }

  spend(account: string, phone: string) {
    this.#book.spend(account, phone);
  }
}

export type OperatorCodesConfig = {
  /** The operator's One Time Password SMS API, e.g. https://operator.example/camara/one-time-password-sms/v1 */
  url: string;
  /** Auth headers the operator needs, as for SIM Swap. */
  headers: Record<string, string>;
  timeoutMs: number;
  /** Demo only: the code the bundled operator "texted", so the app can show it. */
  peek?: (phone: string) => string | null;
  /** How long a confirmed code keeps working for the second confirm. */
  ttlSecs?: number;
  now?: () => number;
  fetch?: typeof fetch;
};

const MESSAGE = '{{code}} is your Ringfence code. It links this number to your wallet.';

/**
 * CAMARA One Time Password SMS v1: the operator makes the code, texts it
 * (send-code) and checks what the user typed (validate-code). The oracle
 * passes the typed code along and stores only the operator's authenticationId.
 * After the operator accepts a code, the oracle keeps a hash of it so the
 * second confirm doesn't need the operator again (an operator code only
 * validates once).
 */
export class OperatorCodes implements LinkCodes {
  readonly #cfg: OperatorCodesConfig;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #ttlSecs: number;
  #pending = new Map<string, { authenticationId: string; expiresAt: number; confirmed: Buffer | null }>();

  constructor(cfg: OperatorCodesConfig) {
    this.#cfg = cfg;
    this.#fetch = cfg.fetch ?? fetch;
    this.#now = cfg.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttlSecs = cfg.ttlSecs ?? 600;
  }

  async send(account: string, phone: string) {
    const res = await this.#post('/send-code', { phoneNumber: phone, message: MESSAGE });
    if (!res.ok) throw operatorError(res, "The operator couldn't send the code");
    const authenticationId = typeof res.json.authenticationId === 'string' ? res.json.authenticationId : '';
    if (!authenticationId) throw new CarrierError(502, 'BAD_RESPONSE', 'The operator sent no authenticationId');
    if (this.#pending.size > 10_000) this.#sweep();
    this.#pending.set(key(account, phone), {
      authenticationId,
      expiresAt: this.#now() + this.#ttlSecs,
      confirmed: null,
    });
    const devCode = this.#cfg.peek?.(phone);
    return devCode ? { devCode } : {};
  }

  async check(account: string, phone: string, code: string) {
    const k = key(account, phone);
    const p = this.#pending.get(k);
    if (!p || p.expiresAt < this.#now()) {
      this.#pending.delete(k);
      return false;
    }
    const given = digest(code);
    if (p.confirmed) return timingSafeEqual(p.confirmed, given);

    const res = await this.#post('/validate-code', { authenticationId: p.authenticationId, code });
    if (res.ok) {
      p.confirmed = given;
      return true;
    }
    if (res.status === 400 || res.status === 403 || res.status === 404 || res.status === 422) {
      // A wrong code can be retried. An expired or used-up one is gone at the operator, so forget it too.
      if (res.json.code !== 'ONE_TIME_PASSWORD_SMS.INVALID_OTP') this.#pending.delete(k);
      return false;
    }
    throw operatorError(res, "The operator couldn't check the code");
  }

  spend(account: string, phone: string) {
    this.#pending.delete(key(account, phone));
  }

  async #post(path: string, body: unknown): Promise<{ ok: boolean; status: number; json: Record<string, unknown> }> {
    let res: Response;
    try {
      res = await this.#fetch(`${this.#cfg.url}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...this.#cfg.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
    } catch (err) {
      throw new CarrierError(503, 'UNAVAILABLE', `Operator unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (parsed && typeof parsed === 'object') json = parsed as Record<string, unknown>;
    } catch {
      // A body that isn't JSON leaves json empty; the status still says what happened.
    }
    return { ok: res.ok, status: res.status, json };
  }

  #sweep() {
    const now = this.#now();
    for (const [k, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(k);
  }
}

function operatorError(res: { status: number; json: Record<string, unknown> }, what: string): CarrierError {
  const code = typeof res.json.code === 'string' ? res.json.code : 'CARRIER_ERROR';
  const message = typeof res.json.message === 'string' ? res.json.message : `status ${res.status}`;
  return new CarrierError(res.status, code, `${what}: ${message}`);
}

const key = (account: string, phone: string) => `${account}|${phone}`;
const digest = (code: string) => createHash('sha256').update(code).digest();
