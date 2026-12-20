/**
 * Demo mode keeps one swap history per phone number, and a swap alarms every
 * wallet linked to that number. If testers shared a number, one person's SIM
 * swap would lock everyone else's wallet, so each wallet gets a made-up number
 * of its own.
 */

/** A random number under +999, which isn't any country's code, so no real phone has it. */
export function randomTestNumber(random: () => number = Math.random): string {
  let digits = '5';
  for (let i = 0; i < 8; i++) digits += Math.floor(random() * 10).toString();
  return `+999 ${digits.slice(0, 4)} ${digits.slice(4)}`;
}

const key = (account: string) => `ringfence.demoPhone.${account}`;

/** The demo number this wallet linked, so it can be entered again if the oracle forgets it. */
export function savedTestNumber(account: string): string | null {
  try {
    return localStorage.getItem(key(account));
  } catch {
    return null;
  }
}

export function saveTestNumber(account: string, phone: string): void {
  try {
    localStorage.setItem(key(account), phone);
  } catch {
    // Some private windows refuse storage. The number is only a convenience.
  }
}
