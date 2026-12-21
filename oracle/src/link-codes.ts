import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CarrierError, operatorPost, type OperatorReply } from './carrier.ts';
import type { TokenSource } from './operator-auth.ts';
import type { CodeCheck, OtpBook } from './otp.ts';

export type { CodeCheck } from './otp.ts';

/** How a link code reaches the phone, and how the oracle checks it. */
export interface LinkCodes {
  /**
   * Sends a code to the number. Only in demo mode does the result carry the
   * code, for the app to show. Throws CodeRefused when the operator won't text
   * this number, and CarrierError when it can't be reached or fails.
   */
  send(account: string, phone: string): Promise<{ devCode?: string }>;
  /**
   * What the typed code is. Linking confirms twice (once to get the hash to
   * sign, once after the chain has it), so a right code keeps working until
   * `spend`. Throws CarrierError when the operator can't answer, and then the
   * code is kept, so the user can try the same one again.
   */
  check(account: string, phone: string, code: string): Promise<CodeCheck>;
  /** Forget the code once the link is done. */
  spend(account: string, phone: string): void;
}

/** The operator won't text this number. Not an outage: the user has to change something. */
export class CodeRefused extends Error {
  readonly code: 'NUMBER_REFUSED' | 'NUMBER_UNKNOWN' | 'TOO_MANY_CODES';

  constructor(code: CodeRefused['code'], message: string) {
    super(message);
    this.name = 'CodeRefused';
    this.code = code;
  }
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

/** Versions of CAMARA One Time Password SMS this client speaks: 1.1.x and 2.0.0. */
export type OtpVersion = 'v1' | 'v2';

export type OperatorCodesConfig = {
  /** The operator's One Time Password SMS API, e.g. https://operator.example/camara/one-time-password-sms/v1 */
  url: string;
  /** The version the operator runs. The requests are the same; some answers read differently. */
  version: OtpVersion;
  /** Auth headers the operator needs, as for SIM Swap. */
  headers: Record<string, string>;
  /** Fetches and renews the operator's access token, for operators that use OAuth. */
  token?: TokenSource | null;
  /** The scope to ask for. CAMARA's is one-time-password-sms:send-validate. */
  scope?: string;
  timeoutMs: number;
  /** Demo only: the code the bundled operator "texted", so the app can show it. */
  peek?: (phone: string) => string | null;
  /** How long a code is kept, and a confirmed one keeps working for the second confirm. */
  ttlSecs?: number;
  /** Wrong tries before the oracle drops a code, in case the operator allows more. */
  maxWrongTries?: number;
  now?: () => number;
  fetch?: typeof fetch;
};

const MESSAGE = '{{code}} is your Ringfence code. It links this number to your wallet.';
const SCOPE = 'one-time-password-sms:send-validate';

/** What an authenticationId may look like: v1 only caps it at 36 characters, v2 also fixes the letters. */
const AUTHENTICATION_ID: Record<OtpVersion, RegExp> = { v1: /^[\x21-\x7e]{1,36}$/, v2: /^[a-zA-Z0-9-]{1,36}$/ };

/** validate-code answers that mean the user typed something wrong, which they can fix. */
const WRONG = new Set(['ONE_TIME_PASSWORD_SMS.INVALID_OTP', 'INVALID_ARGUMENT', 'OUT_OF_RANGE']);

type Pending = { authenticationId: string; expiresAt: number; confirmed: Buffer | null; wrongTries: number };

/**
 * CAMARA One Time Password SMS: the operator makes the code, texts it
 * (send-code) and checks what the user typed (validate-code). The oracle
 * passes the typed code along and stores only the operator's
 * authenticationId. After the operator accepts a code, the oracle keeps a
 * keyed hash of it (HMAC with a key made when the oracle starts), so the
 * second confirm doesn't need the operator again: an operator code only
 * validates once.
 *
 * Every operator answer ends up as one of three things. A code the user can
 * fix or replace ("wrong", "expired", "used-up"). A number the operator won't
 * text (CodeRefused). Or an operator that can't answer right now
 * (CarrierError), which never counts against the user's code.
 */
export class OperatorCodes implements LinkCodes {
  readonly #cfg: OperatorCodesConfig;
  readonly #now: () => number;
  readonly #ttlSecs: number;
  readonly #maxWrongTries: number;
  readonly #hashKey = randomBytes(32);
  #pending = new Map<string, Pending>();

  constructor(cfg: OperatorCodesConfig) {
    this.#cfg = cfg;
    this.#now = cfg.now ?? (() => Math.floor(Date.now() / 1000));
    this.#ttlSecs = cfg.ttlSecs ?? 600;
    this.#maxWrongTries = cfg.maxWrongTries ?? 5;
  }

  async send(account: string, phone: string) {
    const r = await this.#call('/send-code', { phoneNumber: phone, message: MESSAGE });
    if (!r.ok) throw this.#refusal(r) ?? outage(r, this.#cfg.url, 'send-code');
    const authenticationId = r.json?.authenticationId;
    if (typeof authenticationId !== 'string' || !AUTHENTICATION_ID[this.#cfg.version].test(authenticationId)) {
      throw new CarrierError(
        502,
        'BAD_RESPONSE',
        `send-code: no usable authenticationId in the answer (x-correlator ${r.correlator})`,
      );
    }
    if (this.#pending.size > 10_000) this.#sweep();
    this.#pending.set(key(account, phone), {
      authenticationId,
      expiresAt: this.#now() + this.#ttlSecs,
      confirmed: null,
      wrongTries: 0,
    });
    const devCode = this.#cfg.peek?.(phone);
    return devCode ? { devCode } : {};
  }

  async check(account: string, phone: string, code: string): Promise<CodeCheck> {
    const k = key(account, phone);
    const p = this.#pending.get(k);
    if (!p || p.expiresAt < this.#now()) {
      this.#pending.delete(k);
      return 'expired';
    }
    const given = this.#digest(code);
    if (p.confirmed) return timingSafeEqual(p.confirmed, given) ? 'right' : this.#wrong(k, p);

    const r = await this.#call('/validate-code', { authenticationId: p.authenticationId, code });
    if (r.ok) {
      p.confirmed = given;
      return 'right';
    }
    // Another confirm for the same code got there first and the operator has spent it.
    if (p.confirmed) return timingSafeEqual(p.confirmed, given) ? 'right' : this.#wrong(k, p);
    if (r.status === 400 && r.code === 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED') return this.#drop(k, 'expired');
    if (r.status === 400 && r.code === 'ONE_TIME_PASSWORD_SMS.VERIFICATION_FAILED') return this.#drop(k, 'used-up');
    if (r.status === 400 && r.code && WRONG.has(r.code)) return this.#wrong(k, p);
    // A CAMARA 404 means the operator no longer knows this authenticationId. A
    // 404 without a CAMARA code is a missing route, which is an outage.
    if (r.status === 404 && r.code === 'NOT_FOUND') return this.#drop(k, 'expired');
    throw outage(r, this.#cfg.url, 'validate-code');
  }

  spend(account: string, phone: string) {
    this.#pending.delete(key(account, phone));
  }

  /** send-code answers that are about the number, not the operator's health. */
  #refusal(r: OperatorReply): CodeRefused | null {
    // Ringfence's request is fixed and valid, so a 400 can only be about the number.
    if (r.status === 400 && r.code === 'INVALID_ARGUMENT') {
      return new CodeRefused(
        'NUMBER_REFUSED',
        "The operator won't send a code to this number. Check it, with the country code.",
      );
    }
    if (r.status === 403 && r.code === 'ONE_TIME_PASSWORD_SMS.MAX_OTP_CODES_EXCEEDED') {
      return new CodeRefused('TOO_MANY_CODES', 'The operator has sent this number too many codes. Try again later.');
    }
    if (
      r.status === 403 &&
      (r.code === 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_NOT_ALLOWED' ||
        r.code === 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_BLOCKED')
    ) {
      return new CodeRefused('NUMBER_REFUSED', "The operator won't text codes to this number.");
    }
    // v2 says IDENTIFIER_NOT_FOUND for a number it doesn't know. v1 used the generic NOT_FOUND for the same thing.
    if (
      r.status === 404 &&
      (r.code === 'IDENTIFIER_NOT_FOUND' || (this.#cfg.version === 'v1' && r.code === 'NOT_FOUND'))
    ) {
      return new CodeRefused('NUMBER_UNKNOWN', "The operator doesn't know this number.");
    }
    return null;
  }

  #wrong(k: string, p: Pending): CodeCheck {
    p.wrongTries += 1;
    return p.wrongTries < this.#maxWrongTries ? 'wrong' : this.#drop(k, 'used-up');
  }

  #drop(k: string, result: CodeCheck): CodeCheck {
    this.#pending.delete(k);
    return result;
  }

  #digest(code: string): Buffer {
    return createHmac('sha256', this.#hashKey).update(code).digest();
  }

  #call(path: string, body: unknown): Promise<OperatorReply> {
    return operatorPost(`${this.#cfg.url}${path}`, body, {
      headers: this.#cfg.headers,
      token: this.#cfg.token,
      scope: this.#cfg.scope ?? SCOPE,
      timeoutMs: this.#cfg.timeoutMs,
      fetch: this.#cfg.fetch,
    });
  }

  #sweep() {
    const now = this.#now();
    for (const [k, p] of this.#pending) if (p.expiresAt < now) this.#pending.delete(k);
  }
}

/** An operator answer that isn't about the user's code or number, as an error for the logs. */
function outage(r: OperatorReply, url: string, what: string): CarrierError {
  let why = 'the operator answered with an error';
  if (r.status === 401) why = 'the operator refused our credentials';
  else if (r.status === 403) why = "this app isn't allowed to use the API (check its scope or subscription)";
  else if (r.status === 404) why = `there is no One Time Password SMS API at ${url}`;
  else if (r.status === 429) why = 'the operator is limiting how often we call';
  else if (r.json === null) why = 'the operator sent something that is not JSON';
  const answer = r.code ? `${r.code}${r.message ? `: ${r.message}` : ''}` : `status ${r.status}`;
  return new CarrierError(
    r.status,
    r.code ?? 'CARRIER_ERROR',
    `${what}: ${why} (${answer}, x-correlator ${r.correlator})`,
    r.retryAfterSecs,
  );
}

const key = (account: string, phone: string) => `${account}|${phone}`;
