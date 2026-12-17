import { createHmac } from 'node:crypto';

const E164 = /^\+[1-9]\d{6,14}$/;

/** Accepts "+234 803 123 4567", "+1 (555) 010-0000" and the like; returns strict E.164. */
export function normalizePhone(input: string): string {
  const compact = input.replace(/[\s\-().]/g, '');
  if (!E164.test(compact)) {
    throw new Error('Phone number must be in international format, e.g. +2348031234567');
  }
  return compact;
}

/**
 * What goes on chain instead of the number: HMAC-SHA256 with a secret pepper,
 * as 64 hex chars (32 bytes). Phone numbers are short enough to brute-force
 * from a plain hash, so the pepper never leaves the oracle.
 */
export function phoneHash(e164: string, pepper: string): string {
  if (pepper.length < 16) throw new Error('PHONE_PEPPER must be at least 16 characters');
  return createHmac('sha256', pepper).update(e164).digest('hex');
}

/** "+2348031234567" -> "+234•••••4567", for logs and the UI. */
export function maskPhone(e164: string): string {
  if (e164.length <= 8) return e164;
  return `${e164.slice(0, 4)}${'•'.repeat(e164.length - 8)}${e164.slice(-4)}`;
}
