import type { AddressInfo } from 'node:net';
import { RateLimiter } from '../src/rate-limit.ts';
import { MemoryRegistry } from '../src/registry.ts';
import { createOracleServer } from '../src/server.ts';
import { LinkStore } from '../src/store.ts';

/** An oracle on a free port with room for every call a test makes. */
export async function startOracle(overrides: Partial<Parameters<typeof createOracleServer>[0]>) {
  const roomy = () => new RateLimiter(100, 1_000, 60_000);
  const lines: string[] = [];
  const oracle = createOracleServer({
    registry: new MemoryRegistry(),
    carrier: {
      name: 'unused',
      signals: async () => ({ simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt: 0 }),
    },
    store: new LinkStore(null),
    pepper: 'test-pepper-0123456789',
    mode: 'camara',
    limits: { checks: roomy(), visitors: roomy(), codes: { gap: roomy(), perNumber: roomy(), perAccount: roomy() } },
    clientIp: { header: 'true-client-ip', trustedProxies: 0 },
    log: (line) => lines.push(line),
    ...overrides,
  });
  await new Promise<void>((resolve) => oracle.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(oracle.address() as AddressInfo).port}`;
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${url}${path}`, {
      method: 'POST',
      headers: { 'true-client-ip': '203.0.113.9' },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      retryAfter: res.headers.get('retry-after'),
      json: (await res.json()) as Record<string, any>,
    };
  };
  const stop = () => new Promise<void>((resolve) => oracle.close(() => resolve()));
  return { url, post, stop, lines };
}
