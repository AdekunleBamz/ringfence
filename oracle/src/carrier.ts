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

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CarrierError';
    this.status = status;
    this.code = code;
  }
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
    let res: Response;
    try {
      res = await this.#fetch(`${this.#cfg.baseUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json', ...this.#cfg.headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.#cfg.timeoutMs),
      });
    } catch (err) {
      throw new CarrierError(503, 'UNAVAILABLE', `Carrier unreachable: ${(err as Error).message}`);
    }
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new CarrierError(res.status, 'BAD_RESPONSE', `Carrier sent non-JSON (${res.status})`);
    }
    if (!res.ok) {
      const code = typeof json.code === 'string' ? json.code : 'CARRIER_ERROR';
      const message = typeof json.message === 'string' ? json.message : `Carrier returned ${res.status}`;
      throw new CarrierError(res.status, code, message);
    }
    return json as T;
  }
}
