/**
 * The masked number this browser linked for a wallet, such as +234••••••5772,
 * to show it again later. The oracle's /status won't say it, since anyone can
 * ask about any wallet. Another browser just shows that a number is linked.
 */
const key = (account: string) => `ringfence.linkedPhone.${account}`;

export function savedLinkedPhone(account: string): string | null {
  try {
    return localStorage.getItem(key(account));
  } catch {
    return null;
  }
}

export function saveLinkedPhone(account: string, masked: string): void {
  try {
    localStorage.setItem(key(account), masked);
  } catch {
    // Some private windows refuse storage. The number is only shown for convenience.
  }
}
