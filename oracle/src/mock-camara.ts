import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalizePhone } from './phone.ts';

/**
 * A stand-in mobile operator that speaks CAMARA SIM Swap v1 and Device Swap v1,
 * so the whole flow runs without operator credentials. Swap it for a real
 * provider by changing CAMARA_BASE_URL; the oracle code doesn't change.
 *
 * Unknown numbers are treated as clean lines. Fixtures for testing:
 *   +99999991001  SIM swapped two hours ago
 *   +99999991002  operator gives no date and no monitoredPeriod (can't vouch)
 */

type Line = { simChange: number | null; deviceChange: number | null; vouches: boolean };
export type SwapKind = 'sim' | 'device';

export type MockCamara = {
  url: string;
  /** Simulate a swap and notify the subscriber, as a SIM swap subscription would. */
  swap(phoneNumber: string, kind: SwapKind, at?: number): Promise<SwapResult>;
  setWebhook(url: string | null, token?: string | null): void;
  close(): Promise<void>;
};

export type SwapResult = { event: CloudEvent; webhook: { status: number; body: unknown } | null };

type CloudEvent = {
  id: string;
  source: string;
  type: string;
  specversion: '1.0';
  time: string;
  datacontenttype: 'application/json';
  data: { phoneNumber: string; subscriptionId: string };
};

export type MockCamaraOptions = {
  port?: number;
  host?: string;
  /** Days the mock vouches for when it has no swap to report. */
  monitoredPeriodDays?: number;
  now?: () => number;
};

const isoAt = (unix: number) => new Date(unix * 1000).toISOString();

export async function startMockCamara(opts: MockCamaraOptions = {}): Promise<MockCamara> {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const monitoredPeriod = opts.monitoredPeriodDays ?? 120;
  const lines = new Map<string, Line>([
    ['+99999991001', { simChange: now() - 2 * 3600, deviceChange: null, vouches: true }],
    ['+99999991002', { simChange: null, deviceChange: null, vouches: false }],
  ]);
  let webhook: { url: string; token: string | null } | null = null;

  const line = (phone: string): Line => {
    let l = lines.get(phone);
    if (!l) {
      l = { simChange: null, deviceChange: null, vouches: true };
      lines.set(phone, l);
    }
    return l;
  };

  const retrieveDate = (change: number | null, vouches: boolean, field: string) => {
    if (change !== null) return { [field]: isoAt(change) };
    return vouches ? { [field]: null, monitoredPeriod } : { [field]: null };
  };

  const check = (change: number | null, maxAgeHours: number) =>
    ({ swapped: change !== null && now() - change <= maxAgeHours * 3600 });

  async function swap(phoneNumber: string, kind: SwapKind, at = now()): Promise<SwapResult> {
    const phone = normalizePhone(phoneNumber);
    const l = line(phone);
    if (kind === 'sim') l.simChange = at;
    else l.deviceChange = at;

    const event: CloudEvent = {
      id: randomUUID(),
      source: 'urn:ringfence:mock-camara',
      type: `org.camaraproject.${kind}-swap-subscriptions.v0.swapped`,
      specversion: '1.0',
      time: isoAt(at),
      datacontenttype: 'application/json',
      data: { phoneNumber: phone, subscriptionId: `mock-${kind}-subscription` },
    };
    if (!webhook) return { event, webhook: null };

    const headers: Record<string, string> = { 'content-type': 'application/cloudevents+json' };
    if (webhook.token) headers.authorization = `Bearer ${webhook.token}`;
    const res = await fetch(webhook.url, { method: 'POST', headers, body: JSON.stringify(event) });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // keep raw text
    }
    return { event, webhook: { status: res.status, body } };
  }

  const routes: Record<string, (body: Record<string, unknown>) => Promise<[number, unknown]>> = {
    '/sim-swap/v1/retrieve-date': async (b) => {
      const l = line(normalizePhone(String(b.phoneNumber ?? '')));
      return [200, retrieveDate(l.simChange, l.vouches, 'latestSimChange')];
    },
    '/sim-swap/v1/check': async (b) => {
      const l = line(normalizePhone(String(b.phoneNumber ?? '')));
      return [200, check(l.simChange, Number(b.maxAge ?? 240))];
    },
    '/device-swap/v1/retrieve-date': async (b) => {
      const l = line(normalizePhone(String(b.phoneNumber ?? '')));
      return [200, retrieveDate(l.deviceChange, l.vouches, 'latestDeviceChange')];
    },
    '/device-swap/v1/check': async (b) => {
      const l = line(normalizePhone(String(b.phoneNumber ?? '')));
      return [200, check(l.deviceChange, Number(b.maxAge ?? 240))];
    },
    '/_mock/swap': async (b) => {
      const kind: SwapKind = b.kind === 'device' ? 'device' : 'sim';
      return [200, await swap(String(b.phoneNumber ?? ''), kind)];
    },
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://mock').pathname;
    const handler = req.method === 'POST' ? routes[path] : undefined;
    if (!handler) return send(res, 404, { status: 404, code: 'NOT_FOUND', message: `No route ${req.method} ${path}` });
    try {
      const [status, payload] = await handler(await readJson(req));
      send(res, status, payload);
    } catch (err) {
      send(res, 400, { status: 400, code: 'INVALID_ARGUMENT', message: (err as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    swap,
    setWebhook(url, token = null) {
      webhook = url ? { url, token } : null;
    },
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('Body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, payload: unknown) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}
