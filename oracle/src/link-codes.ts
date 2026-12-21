import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { CarrierError, operatorPost, type OperatorReply } from './carrier.ts';
import { MemoryCodeStore, type CodeStore } from './code-store.ts';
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
  spend(account: string, phone: string): void | Promise<void>;
}

/**
 * Who texts the code and checks what the user typed: the operator's CAMARA
 * One Time Password SMS API, or an SMS verification service such as Twilio
 * Verify. A provider keeps no state; `ProviderCodes` does that for it.
 */
export interface CodeProvider {
  /** Has a code texted to the number and returns the provider's id for it. Throws CodeRefused or CarrierError. */
  send(phone: string): Promise<string>;
  /**
   * What the provider says about a typed code. "wrong" means the user can try
   * again, "expired" and "used-up" end the code. Throws CarrierError when the
   * provider can't answer, which never counts against the user.
   */
  validate(id: string, phone: string, code: string): Promise<CodeCheck>;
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

/** How to reach an operator's One Time Password SMS API. */
export type CamaraOtpConfig = {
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
  fetch?: typeof fetch;
};

/** How `ProviderCodes` keeps codes between sending and the two confirms. */
export type PendingCodesOptions = {
  /** Where pending codes wait. Memory unless given; Redis when several oracles share the work. */
  store?: CodeStore;
  /**
   * Key for the keyed hashes of store keys and accepted codes. Oracles that
   * share a store need the same one (the oracle derives it from PHONE_PEPPER).
   * Without it, each instance makes its own.
   */
  hashKey?: Buffer;
  /** Demo only: the code the bundled operator "texted", so the app can show it. */
  peek?: (phone: string) => string | null;
  /** How long a code is kept, and a confirmed one keeps working for the second confirm. */
  ttlSecs?: number;
  /** Wrong tries before the oracle drops a code, in case the provider allows more. */
  maxWrongTries?: number;
  /** Clock in seconds, for the in-memory store. */
  now?: () => number;
};

export type OperatorCodesConfig = CamaraOtpConfig & PendingCodesOptions;

const MESSAGE = '{{code}} is your Ringfence code. It links this number to your wallet.';
const SCOPE = 'one-time-password-sms:send-validate';

/** What an authenticationId may look like: v1 only caps it at 36 characters, v2 also fixes the letters. */
const AUTHENTICATION_ID: Record<OtpVersion, RegExp> = { v1: /^[\x21-\x7e]{1,36}$/, v2: /^[a-zA-Z0-9-]{1,36}$/ };

/** validate-code answers that mean the user typed something wrong, which they can fix. */
const WRONG = new Set(['ONE_TIME_PASSWORD_SMS.INVALID_OTP', 'INVALID_ARGUMENT', 'OUT_OF_RANGE']);

/**
 * CAMARA One Time Password SMS: the operator makes the code, texts it
 * (send-code) and checks what the user typed (validate-code). The oracle
 * passes the typed code along and gets back the operator's authenticationId.
 *
 * Every operator answer ends up as one of three things. A code the user can
 * fix or replace ("wrong", "expired", "used-up"). A number the operator won't
 * text (CodeRefused). Or an operator that can't answer right now
 * (CarrierError), which never counts against the user's code.
 */
export class CamaraOtp implements CodeProvider {
  readonly #cfg: CamaraOtpConfig;

  constructor(cfg: CamaraOtpConfig) {
    this.#cfg = cfg;
  }

  async send(phone: string) {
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
    return authenticationId;
  }

  async validate(authenticationId: string, _phone: string, code: string): Promise<CodeCheck> {
    const r = await this.#call('/validate-code', { authenticationId, code });
    if (r.ok) return 'right';
    if (r.status === 400 && r.code === 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED') return 'expired';
    if (r.status === 400 && r.code === 'ONE_TIME_PASSWORD_SMS.VERIFICATION_FAILED') return 'used-up';
    if (r.status === 400 && r.code && WRONG.has(r.code)) return 'wrong';
    // A CAMARA 404 means the operator no longer knows this authenticationId. A
    // 404 without a CAMARA code is a missing route, which is an outage.
    if (r.status === 404 && r.code === 'NOT_FOUND') return 'expired';
    throw outage(r, this.#cfg.url, 'validate-code');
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

  #call(path: string, body: unknown): Promise<OperatorReply> {
    return operatorPost(`${this.#cfg.url}${path}`, body, {
      headers: this.#cfg.headers,
      token: this.#cfg.token,
      scope: this.#cfg.scope ?? SCOPE,
      timeoutMs: this.#cfg.timeoutMs,
      fetch: this.#cfg.fetch,
    });
  }
}

/**
 * Link codes from a provider that texts them and checks them. The oracle
 * keeps only the provider's id for each code, in a CodeStore under a keyed
 * hash of the wallet and number. After the provider accepts a code, the oracle
 * keeps a keyed hash of it, so the second confirm doesn't need the provider
 * again: a provider code only validates once.
 */
export class ProviderCodes implements LinkCodes {
  readonly #provider: CodeProvider;
  readonly #store: CodeStore;
  readonly #hashKey: Buffer;
  readonly #peek: ((phone: string) => string | null) | undefined;
  readonly #ttlSecs: number;
  readonly #maxWrongTries: number;

  constructor(provider: CodeProvider, opts: PendingCodesOptions = {}) {
    const now = opts.now;
    this.#provider = provider;
    this.#store = opts.store ?? new MemoryCodeStore(now ? () => now() * 1000 : Date.now);
    this.#hashKey = opts.hashKey ?? randomBytes(32);
    this.#peek = opts.peek;
    this.#ttlSecs = opts.ttlSecs ?? 600;
    this.#maxWrongTries = opts.maxWrongTries ?? 5;
  }

  /** Where pending codes are kept, for the startup log. */
  get where() {
    return this.#store.where;
  }

  async send(account: string, phone: string) {
    const id = await this.#provider.send(phone);
    await this.#store.start(this.#key(account, phone), id, this.#ttlSecs);
    const devCode = this.#peek?.(phone);
    return devCode ? { devCode } : {};
  }

  async check(account: string, phone: string, code: string): Promise<CodeCheck> {
    const k = this.#key(account, phone);
    const p = await this.#store.get(k);
    if (!p) return 'expired';
    const given = this.#digest(code);
    if (p.confirmed) return same(p.confirmed, given) ? 'right' : this.#wrong(k);

    const answer = await this.#provider.validate(p.id, phone, code);
    if (answer === 'right') {
      await this.#store.confirm(k, given);
      return 'right';
    }
    // Another confirm for the same code got there first and the provider has spent it.
    const now = await this.#store.get(k);
    if (now?.confirmed) return same(now.confirmed, given) ? 'right' : this.#wrong(k);
    if (answer === 'wrong') return this.#wrong(k);
    await this.#store.drop(k);
    return answer;
  }

  async spend(account: string, phone: string) {
    await this.#store.drop(this.#key(account, phone));
  }

  async #wrong(k: string): Promise<CodeCheck> {
    const tries = await this.#store.addWrong(k);
    if (tries === null) return 'expired';
    if (tries < this.#maxWrongTries) return 'wrong';
    await this.#store.drop(k);
    return 'used-up';
  }

  /** Store key: a keyed hash, so the store holds no wallet or phone number. */
  #key(account: string, phone: string) {
    return createHmac('sha256', this.#hashKey).update(`key|${account}|${phone}`).digest('hex');
  }

  #digest(code: string) {
    return createHmac('sha256', this.#hashKey).update(`code|${code}`).digest('hex');
  }
}

/** Link codes through the operator's CAMARA One Time Password SMS API, the bundled mock's included. */
export class OperatorCodes extends ProviderCodes {
  constructor(cfg: OperatorCodesConfig) {
    super(new CamaraOtp(cfg), cfg);
  }
}

/** A made-up demo number: +999 isn't any country's code, so no real provider could text it. */
export const isDemoNumber = (phone: string) => phone.startsWith('+999');

/**
 * Codes for a demo that also sends real texts: made-up +999 numbers stay with
 * the bundled operator, which hands the code to the app, and real numbers go
 * to a real provider such as Twilio Verify.
 */
export class SplitCodes implements LinkCodes {
  readonly #demo: LinkCodes;
  readonly #real: LinkCodes;

  constructor(demo: LinkCodes, real: LinkCodes) {
    this.#demo = demo;
    this.#real = real;
  }

  send(account: string, phone: string) {
    return this.#pick(phone).send(account, phone);
  }

  check(account: string, phone: string, code: string) {
    return this.#pick(phone).check(account, phone, code);
  }

  spend(account: string, phone: string) {
    return this.#pick(phone).spend(account, phone);
  }

  #pick(phone: string) {
    return isDemoNumber(phone) ? this.#demo : this.#real;
  }
}

/** The key for pending codes' hashes, the same in every oracle that has this PHONE_PEPPER. */
export function codeHashKey(pepper: string): Buffer {
  return createHmac('sha256', pepper).update('ringfence link codes').digest();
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

/** Constant-time compare of two hex digests. */
function same(a: string, b: string) {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && timingSafeEqual(x, y);
}
