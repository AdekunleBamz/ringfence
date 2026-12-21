import { randomUUID } from 'node:crypto';
import { toSignals, type CarrierSignals, type DeviceSwapDate, type SimSwapDate } from './signals.ts';

/** Anything that can tell us about SIM and device swaps on a number. */
export interface Carrier {
  readonly name: string;
  signals(phoneNumber: string): Promise<CarrierSignals>;
}

export type CamaraConfig = {
  /** e.g. https://api.example-operator.com/camara or the local mock. */
  baseUrl: string;
  /** Path of the SIM Swap API, e.g. /sim-swap/v1. */
  simSwapPath: string;
  /** Path of the Device Swap API, or null where the operator doesn't offer it. */
  deviceSwapPath: string | null;
  /** Auth headers your provider needs (bearer token, API key, ...). */
  headers: Record<string, string>;
  timeoutMs: number;
};

/** A CAMARA error response, or a transport failure. */
export class CarrierError extends Error {
  readonly status: number;
  readonly code: string;
  /** What the operator's Retry-After header asked for, in seconds, when it sent one. */
  readonly retryAfterSecs: number | null;

  constructor(status: number, code: string, message: string, retryAfterSecs: number | null = null) {
    super(message);
    this.name = 'CarrierError';
    this.status = status;
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** How to reach a CAMARA API: auth headers, and how long to wait. */
export type OperatorRequest = {
  headers: Record<string, string>;
  timeoutMs: number;
  fetch?: typeof fetch;
};

/** An operator's answer, whatever its status. */
export type OperatorReply = {
  status: number;
  ok: boolean;
  /** The body as an object: {} when empty, null when it isn't a JSON object. */
  json: Record<string, unknown> | null;
  /** A CAMARA error body's code and message. A gateway's own error page usually has no code. */
  code: string | null;
  message: string | null;
  retryAfterSecs: number | null;
  /** Sent as x-correlator, so an operator can find the call in their logs. */
  correlator: string;
};

/**
 * One POST to a CAMARA API. A network failure or timeout throws a
 * CarrierError; any answer comes back as is.
 */
export async function operatorPost(url: string, body: unknown, req: OperatorRequest): Promise<OperatorReply> {
  const doFetch = req.fetch ?? fetch;
  const correlator = randomUUID();
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    accept: 'application/json',
    'x-correlator': correlator,
    ...req.headers,
  };
  let res: Response;
  try {
    res = await doFetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(req.timeoutMs),
    });
  } catch (err) {
    throw new CarrierError(503, 'UNAVAILABLE', `Operator unreachable at ${url}: ${unreachable(err, req.timeoutMs)}`);
  }
  const text = await res.text();
  let json: Record<string, unknown> | null = {};
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text);
      json = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    } catch {
      json = null;
    }
  }
  const retryAfter = Number(res.headers.get('retry-after'));
  return {
    status: res.status,
    ok: res.ok,
    json,
    code: typeof json?.code === 'string' ? json.code : null,
    message: typeof json?.message === 'string' ? json.message : null,
    retryAfterSecs: Number.isFinite(retryAfter) && retryAfter > 0 ? Math.ceil(retryAfter) : null,
    correlator,
  };
}

/** Why a request never got an answer, in words for the logs. */
export function unreachable(err: unknown, timeoutMs: number): string {
  if (err instanceof Error && err.name === 'TimeoutError') return `no answer within ${timeoutMs} ms`;
  const message = err instanceof Error ? err.message : String(err);
  const cause = (err as { cause?: { code?: unknown } } | null)?.cause?.code;
  return typeof cause === 'string' ? `${message} (${cause})` : message;
}

/**
 * Talks to any CAMARA-compliant SIM Swap / Device Swap endpoint (GSMA Open
 * Gateway operators, aggregators, or the bundled mock). Only `retrieve-date`
 * is used: it returns the actual swap time, which the contract needs to run
 * cooldowns, where `check` only answers yes or no for one window.
 */
export class CamaraCarrier implements Carrier {
  readonly name: string;
  #cfg: CamaraConfig;
  #fetch: typeof fetch;
  #now: () => number;

  constructor(cfg: CamaraConfig, opts: { name?: string; fetch?: typeof fetch; now?: () => number } = {}) {
    this.#cfg = cfg;
    this.name = opts.name ?? 'camara';
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  }

  async signals(phoneNumber: string): Promise<CarrierSignals> {
    const checkedAt = this.#now();
    // The SIM lookup must succeed: without it we have nothing to vouch with.
    const sim = await this.#post<SimSwapDate>(`${this.#cfg.simSwapPath}/retrieve-date`, { phoneNumber });

    // Device swap support varies by operator. It can only add an alarm, so a
    // failed lookup is logged and skipped rather than blocking the check.
    let device: DeviceSwapDate | null = null;
    if (this.#cfg.deviceSwapPath) {
      try {
        device = await this.#post<DeviceSwapDate>(`${this.#cfg.deviceSwapPath}/retrieve-date`, { phoneNumber });
      } catch (err) {
        console.warn(`[carrier] device swap lookup skipped: ${(err as Error).message}`);
      }
    }
    return toSignals(sim, device, checkedAt);
  }

  async #post<T>(path: string, body: unknown): Promise<T> {
    const reply = await operatorPost(`${this.#cfg.baseUrl}${path}`, body, {
      headers: this.#cfg.headers,
      timeoutMs: this.#cfg.timeoutMs,
      fetch: this.#fetch,
    });
    if (reply.json === null)
      throw new CarrierError(reply.status, 'BAD_RESPONSE', `Carrier sent non-JSON (${reply.status})`);
    if (!reply.ok) {
      throw new CarrierError(
        reply.status,
        reply.code ?? 'CARRIER_ERROR',
        reply.message ?? `Carrier returned ${reply.status}`,
        reply.retryAfterSecs,
      );
    }
    return reply.json as T;
  }
}
