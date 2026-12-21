import { CarrierError, unreachable } from './carrier.ts';
import { CodeRefused, type CodeCheck, type CodeProvider } from './link-codes.ts';

export type TwilioVerifyConfig = {
  /** The Verify service (VA…). Its settings decide the code length, the expiry and the sender. */
  serviceSid: string;
  /** Basic auth: an API key SID (SK…) and its secret, or the account SID (AC…) and auth token. */
  username: string;
  password: string;
  /** https://verify.twilio.com/v2 unless a test points it elsewhere. */
  baseUrl?: string;
  timeoutMs: number;
  fetch?: typeof fetch;
};

type TwilioReply = {
  status: number;
  json: Record<string, unknown> | null;
  /** Twilio's own error number, such as 60200. */
  code: number | null;
  message: string | null;
  retryAfterSecs: number | null;
};

const VERIFICATION_SID = /^VE[0-9a-fA-F]{32}$/;

/** How long to wait for Twilio. Starting a verification for a Nigerian number once took it more than 8 seconds. */
export const TWILIO_TIMEOUT_MS = 20_000;

/**
 * Link codes through Twilio Verify, for numbers whose operator doesn't offer
 * CAMARA One Time Password SMS. Twilio makes the code, texts it and checks
 * what the user typed, so a wrong, expired or reused code is refused by a real
 * provider and not only by the oracle.
 *
 * Twilio answers a check with 200 and `approved` for the right code, and with
 * 200 and `pending` for a wrong one. It deletes a verification once it is
 * approved, has expired (10 minutes) or is out of tries, and answers 404 from
 * then on. Five wrong tries get 429 with error 60202, five codes to one number
 * within 10 minutes get 60203.
 */
export class TwilioVerify implements CodeProvider {
  /** The service's base URL, for logs. */
  readonly url: string;
  readonly #cfg: TwilioVerifyConfig;
  readonly #auth: string;

  constructor(cfg: TwilioVerifyConfig) {
    this.#cfg = cfg;
    this.url = `${(cfg.baseUrl ?? 'https://verify.twilio.com/v2').replace(/\/$/, '')}/Services/${cfg.serviceSid}`;
    this.#auth = `Basic ${Buffer.from(`${cfg.username}:${cfg.password}`).toString('base64')}`;
  }

  async send(phone: string) {
    const r = await this.#post('Verifications', { To: phone, Channel: 'sms' });
    if (r.status === 200 || r.status === 201) {
      const sid = r.json?.sid;
      if (typeof sid === 'string' && VERIFICATION_SID.test(sid)) return sid;
      throw new CarrierError(502, 'BAD_RESPONSE', 'Twilio Verify: no verification SID in the answer');
    }
    throw refusal(r) ?? this.#outage(r, 'starting a verification');
  }

  async validate(sid: string, _phone: string, code: string): Promise<CodeCheck> {
    const r = await this.#post('VerificationCheck', { VerificationSid: sid, Code: code });
    if (r.status === 200) {
      switch (r.json?.status) {
        case 'approved':
          return 'right';
        case 'pending':
          return 'wrong';
        case 'max_attempts_reached':
          return 'used-up';
        case 'expired':
        case 'canceled':
        case 'deleted':
        case 'failed':
          return 'expired';
      }
      throw new CarrierError(
        502,
        'BAD_RESPONSE',
        `Twilio Verify: a check came back as ${JSON.stringify(r.json?.status)}`,
      );
    }
    // Approved before, expired or out of tries: Twilio has deleted the verification.
    if (r.status === 404) return 'expired';
    if (r.status === 429 && r.code === 60202) return 'used-up';
    // A code Twilio can't take at all, such as one with letters in it. A 60200 about anything else is the oracle's setup.
    if (r.status === 400 && r.code === 60200 && /\bCode\b/.test(r.message ?? '')) return 'wrong';
    throw this.#outage(r, 'checking a code');
  }

  async #post(path: string, form: Record<string, string>): Promise<TwilioReply> {
    const url = `${this.url}/${path}`;
    let res: Response;
    try {
      res = await (this.#cfg.fetch ?? fetch)(url, {
        method: 'POST',
        headers: {
          authorization: this.#auth,
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body: new URLSearchParams(form).toString(),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
    } catch (err) {
      throw new CarrierError(
        503,
        'UNAVAILABLE',
        `Twilio Verify unreachable at ${url}: ${unreachable(err, this.#cfg.timeoutMs)}`,
      );
    }
    const text = await res.text();
    let json: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
    } catch {
      // Not JSON: an outage, unless the status says otherwise.
    }
    const retryAfter = Number(res.headers.get('retry-after'));
    return {
      status: res.status,
      json,
      code: typeof json?.code === 'number' ? json.code : null,
      message: typeof json?.message === 'string' ? json.message : null,
      retryAfterSecs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : null,
    };
  }

  /** An answer that isn't about the user's code or number, as an error for the logs. */
  #outage(r: TwilioReply, doing: string): CarrierError {
    let why = 'Twilio answered with an error';
    if (r.status === 401) why = 'Twilio refused our credentials';
    else if (r.status === 403) why = "this account isn't allowed to do that";
    else if (r.status === 404) why = `there is no Verify service at ${this.url}`;
    else if (r.status === 429) why = 'Twilio is limiting how often we call';
    else if (r.status === 400) why = "Twilio refused one of the oracle's settings";
    else if (r.json === null) why = 'Twilio sent something that is not JSON';
    const answer = r.code ? `${r.code}${r.message ? `: ${r.message}` : ''}` : `status ${r.status}`;
    return new CarrierError(
      r.status,
      r.code ? `TWILIO_${r.code}` : 'CARRIER_ERROR',
      `Twilio Verify, ${doing}: ${why} (${answer})`,
      r.retryAfterSecs,
    );
  }
}

/** Answers to starting a verification that are about the number, not about Twilio's health. */
function refusal(r: TwilioReply): CodeRefused | null {
  switch (r.code) {
    case 60200:
      // Any parameter Twilio didn't like. Only one naming `To` is about the number; another is the oracle's setup.
      return /\bTo\b/.test(r.message ?? '')
        ? new CodeRefused('NUMBER_REFUSED', "Twilio won't send a code to this number. Check it, with the country code.")
        : null;
    case 60203:
      return new CodeRefused('TOO_MANY_CODES', 'Twilio has sent this number too many codes. Try again in 10 minutes.');
    case 60205:
      return new CodeRefused('NUMBER_REFUSED', "This number can't get text messages.");
    case 21608:
      return new CodeRefused('NUMBER_REFUSED', 'A Twilio trial account only texts numbers verified on that account.');
    case 21610:
      return new CodeRefused('NUMBER_REFUSED', 'This number has opted out of texts from Twilio.');
    case 60410:
    case 60605:
      return new CodeRefused('NUMBER_REFUSED', "Twilio won't text codes to this number.");
    default:
      return null;
  }
}
