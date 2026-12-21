import type { IncomingMessage } from 'node:http';

/**
 * Where to read the caller's address from, for the rate limits. Behind a proxy
 * the socket address is the proxy's, so the address has to come from a header,
 * and only a header the caller can't write is worth anything.
 *
 * On Render that's True-Client-IP: Cloudflare sits in front of every Render
 * service and sets it. Render's own proxy only appends to X-Forwarded-For, so
 * the first entry there is whatever the caller sent. If the trusted header is
 * missing, `trustedProxies` counts in from the right end of X-Forwarded-For,
 * where each proxy in front of the oracle appended the address it saw.
 */
export type ClientAddressRule = {
  /** A header your proxy sets and callers can't, such as "true-client-ip". */
  header?: string | null;
  /** How many proxies in front of the oracle append to X-Forwarded-For. 0 trusts none of it. */
  trustedProxies?: number;
};

export function clientAddress(req: IncomingMessage, rule: ClientAddressRule = {}): string {
  if (rule.header) {
    const trusted = headerText(req, rule.header).split(',')[0]?.trim();
    if (trusted) return trusted;
  }
  const hops = rule.trustedProxies ?? 0;
  if (hops > 0) {
    const entries = headerText(req, 'x-forwarded-for')
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    const caller = entries[entries.length - hops];
    if (caller) return caller;
  }
  return req.socket.remoteAddress || 'unknown';
}

function headerText(req: IncomingMessage, name: string): string {
  const value = req.headers[name.toLowerCase()];
  return Array.isArray(value) ? value.join(',') : (value ?? '');
}
