/** A swap notification, reduced to what the oracle needs. */
export type SwapEvent = {
  kind: 'sim' | 'device';
  phoneNumber: string;
  /** Unix seconds. */
  at: number;
};

/**
 * Parse a CAMARA subscription notification (CloudEvents 1.0, structured mode),
 * e.g. type "org.camaraproject.sim-swap-subscriptions.v0.swapped". Returns null
 * for anything that isn't a SIM or device swap, such as subscription-ended
 * events. Operators differ in where they put the number, so both
 * `data.phoneNumber` and `data.device.phoneNumber` are accepted.
 */
export function parseSwapEvent(body: unknown, now: () => number = () => Math.floor(Date.now() / 1000)): SwapEvent | null {
  if (!body || typeof body !== 'object') return null;
  const event = body as Record<string, unknown>;
  const type = typeof event.type === 'string' ? event.type : '';
  if (!type.endsWith('.swapped')) return null;

  let kind: SwapEvent['kind'];
  if (type.includes('sim-swap')) kind = 'sim';
  else if (type.includes('device-swap')) kind = 'device';
  else return null;

  const data = (event.data ?? {}) as Record<string, unknown>;
  const device = (data.device ?? {}) as Record<string, unknown>;
  const phoneNumber = typeof data.phoneNumber === 'string' ? data.phoneNumber : device.phoneNumber;
  if (typeof phoneNumber !== 'string') return null;

  const parsed = typeof event.time === 'string' ? Date.parse(event.time) : Number.NaN;
  const at = Number.isNaN(parsed) ? now() : Math.floor(parsed / 1000);
  return { kind, phoneNumber, at };
}
