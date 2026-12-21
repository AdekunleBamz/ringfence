import { config } from '../config.ts';
import type { CarrierStatus } from './verdict.ts';

export class OracleError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type Health = {
  ok: boolean;
  mode: 'mock' | 'camara';
  carrier: string;
  oracle: string;
  registry: string;
  /** Account that pays the app's fees through POST /relay, or null when the oracle has none. */
  feeRelay?: string | null;
  /** Who texts link codes. With Twilio in demo mode, real numbers get a real text and +999 ones don't. */
  codes?: 'operator' | 'twilio-verify';
  /** Where waiting codes are kept: memory, or Redis, which keeps them through restarts. */
  codeStore?: 'memory' | 'redis';
};
export type Report = { txHash: string; signals: CarrierStatus };
export type StatusView = { linked: boolean; phone: string | null; status: CarrierStatus | null; now: number };
/** Until the chain holds the number's hash, /link/verify hands it over to sign; then it reports the first check. */
export type LinkResult =
  | { linked: false; phoneHash: string }
  | (Report & { linked: true; phoneHash: string; phone: string });
export type DemoSwap = {
  event: { type: string; time: string };
  webhook: { status: number; body: { reports?: Array<Report & { account: string }> } } | null;
};

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${config.oracleUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new OracleError(0, 'ORACLE_OFFLINE', `Can't reach the oracle at ${config.oracleUrl}. Is it running?`);
  }
  const json = (await res.json().catch(() => ({}))) as { error?: { code: string; message: string } };
  if (!res.ok) {
    throw new OracleError(res.status, json.error?.code ?? 'ORACLE_ERROR', json.error?.message ?? `Oracle returned ${res.status}`);
  }
  return json as T;
}

export const oracle = {
  health: () => call<Health>('/health'),
  startLink: (account: string, phoneNumber: string) => call<{ devCode?: string }>('/link/start', { account, phoneNumber }),
  verifyLink: (account: string, phoneNumber: string, code: string) =>
    call<LinkResult>('/link/verify', { account, phoneNumber, code }),
  check: (account: string) => call<Report>('/check', { account }),
  status: (account: string) => call<StatusView>(`/status?account=${encodeURIComponent(account)}`),
  demoSwap: (account: string, kind: 'sim' | 'device') => call<DemoSwap>('/demo/swap', { account, kind }),
};
