/**
 * What Ringfence records on chain for an account, in Unix seconds.
 * Mirrors `CarrierStatus` in contracts/ringfence-core.
 */
export type CarrierSignals = {
  /** Latest SIM change, or 0 if the carrier reported none in its window. */
  simSwapAt: number;
  /** How far back the carrier vouches for "no SIM change" when simSwapAt is 0. */
  simWindowSecs: number;
  /** Latest device change, or 0 if none known. Can only block, never vouch. */
  deviceSwapAt: number;
  /** When the carrier was asked. */
  checkedAt: number;
};

/** CAMARA SIM Swap `POST /retrieve-date` response. */
export type SimSwapDate = { latestSimChange?: string | null; monitoredPeriod?: number };

/** CAMARA Device Swap `POST /retrieve-date` response. */
export type DeviceSwapDate = { latestDeviceChange?: string | null; monitoredPeriod?: number };

/** Used as the window when the carrier gives an actual date: the date speaks for itself. */
export const UNBOUNDED_WINDOW_SECS = 10 * 365 * 86_400;

export function toUnix(iso: string): number {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new Error(`Carrier sent an invalid timestamp: ${iso}`);
  return Math.floor(ms / 1000);
}

/**
 * Map CAMARA answers onto what the contract stores.
 *
 * CAMARA's `latestSimChange` may be null. With `monitoredPeriod: N` that means
 * "no SIM change in the last N days". Without it, null cannot tell "never
 * swapped" from "not allowed to say", so the window is 0 and the policy will
 * refuse to treat the number as clear. Failing closed is the point.
 */
export function toSignals(sim: SimSwapDate, device: DeviceSwapDate | null, checkedAt: number): CarrierSignals {
  let simSwapAt = 0;
  let simWindowSecs = 0;
  if (sim.latestSimChange) {
    simSwapAt = toUnix(sim.latestSimChange);
    simWindowSecs = UNBOUNDED_WINDOW_SECS;
  } else if (typeof sim.monitoredPeriod === 'number' && sim.monitoredPeriod > 0) {
    simWindowSecs = Math.floor(sim.monitoredPeriod * 86_400);
  }
  const deviceSwapAt = device?.latestDeviceChange ? toUnix(device.latestDeviceChange) : 0;
  return { simSwapAt, simWindowSecs, deviceSwapAt, checkedAt };
}

/** Signals built from a carrier notification alone, when a fresh lookup fails. */
export function signalsFromEvent(kind: 'sim' | 'device', at: number, checkedAt: number): CarrierSignals {
  return {
    simSwapAt: kind === 'sim' ? at : 0,
    simWindowSecs: 0,
    deviceSwapAt: kind === 'device' ? at : 0,
    checkedAt,
  };
}
