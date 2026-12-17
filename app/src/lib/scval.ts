import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { GuardSettings } from './verdict.ts';

export const STROOPS_PER_XLM = 10_000_000;

export const xlmToStroops = (xlm: number) => BigInt(Math.round(xlm * STROOPS_PER_XLM));

const u64 = (n: number) => nativeToScVal(BigInt(Math.round(n)), { type: 'u64' });

/**
 * `RingfenceParams` for a guard rule. Soroban decodes a #[contracttype]
 * struct from a map whose symbol keys are in sorted order, so sort them here
 * instead of trusting object key order.
 */
export function guardParams(registryId: string, s: GuardSettings): xdr.ScVal {
  const fields: Array<[string, xdr.ScVal]> = [
    ['daily_allowance', nativeToScVal(xlmToStroops(s.dailyAllowanceXlm), { type: 'i128' })],
    ['device_cooldown_secs', u64(s.deviceCooldownHours * 3600)],
    ['max_status_age_secs', u64(s.maxStatusAgeMinutes * 60)],
    // Unit enum variants are encoded as a one-element vector of the variant name.
    ['mode', xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('Guard')])],
    ['registry', new Address(registryId).toScVal()],
    ['sim_cooldown_secs', u64(s.simCooldownHours * 3600)],
  ];
  fields.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return xdr.ScVal.scvMap(fields.map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
}

/** SEP-41 `transfer(from, to, amount)`. */
export function transferArgs(from: string, to: string, stroops: bigint): xdr.ScVal[] {
  return [new Address(from).toScVal(), new Address(to).toScVal(), nativeToScVal(stroops, { type: 'i128' })];
}

/** Registry `link(account, phone_hash)`, with the hash as 32 raw bytes. */
export function linkArgs(account: string, phoneHashHex: string): xdr.ScVal[] {
  if (!/^[0-9a-f]{64}$/.test(phoneHashHex)) throw new Error('Phone hash must be 64 hex characters');
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) bytes[i] = parseInt(phoneHashHex.slice(i * 2, i * 2 + 2), 16);
  return [new Address(account).toScVal(), nativeToScVal(bytes)];
}
