import { constants, randomBytes, randomInt, randomUUID, verify, type KeyObject } from 'node:crypto';
import type { SigningAlg } from './operator-auth.ts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { normalizePhone } from './phone.ts';

/**
 * A stand-in mobile operator that speaks CAMARA SIM Swap v1, Device Swap v1 and
 * One Time Password SMS v1 and v2, so the whole flow runs without operator
 * credentials. Swap it for a real provider by changing CAMARA_BASE_URL; the
 * oracle code doesn't change. Its "texts" never leave the process: the demo
 * shows the code in the app instead. With `auth` set, its APIs take OAuth
 * access tokens from POST /oauth/token, the way real operators' do.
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
  /** The code in the last text "sent" to a number, which the demo shows instead of an SMS. */
  lastCode(phoneNumber: string): string | null;
  /** With `auth`: how many tokens the token endpoint has handed out. */
  tokensIssued(): number;
  /** With `auth`: forget every token handed out, as if the operator had revoked them. */
  revokeTokens(): void;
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
  /**
   * Make the APIs ask for access tokens (OAuth 2.0 client credentials). The
   * client signs in with `secret` (Basic or form fields) or, as CAMARA's
   * security profile asks, a private_key_jwt assertion `publicKey` verifies.
   * With `alg`, only assertions signed that way count, like a client an
   * operator registered for one algorithm.
   */
  auth?: { clientId: string; secret?: string; publicKey?: KeyObject; alg?: SigningAlg; tokenTtlSecs?: number };
};

/** The scope each API asks for, as the CAMARA specs name them. */
const SCOPES: Array<[RegExp, string]> = [
  [/^\/sim-swap\/v1\/retrieve-date$/, 'sim-swap:retrieve-date'],
  [/^\/sim-swap\/v1\/check$/, 'sim-swap:check'],
  [/^\/device-swap\/v1\/retrieve-date$/, 'device-swap:retrieve-date'],
  [/^\/device-swap\/v1\/check$/, 'device-swap:check'],
  [/^\/one-time-password-sms\/v[12]\//, 'one-time-password-sms:send-validate'],
];

const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const camaraError = (status: number, code: string, message: string): [number, unknown] => [status, { status, code, message }];

const isoAt = (unix: number) => new Date(unix * 1000).toISOString();

export async function startMockCamara(opts: MockCamaraOptions = {}): Promise<MockCamara> {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  const monitoredPeriod = opts.monitoredPeriodDays ?? 120;
  const lines = new Map<string, Line>([
    ['+99999991001', { simChange: now() - 2 * 3600, deviceChange: null, vouches: true }],
    ['+99999991002', { simChange: null, deviceChange: null, vouches: false }],
  ]);
  let webhook: { url: string; token: string | null } | null = null;
  // One Time Password SMS: what was sent, by authenticationId, and the last code per number.
  const sentCodes = new Map<string, { phone: string; code: string; expiresAt: number; attemptsLeft: number }>();
  const lastCodes = new Map<string, string>();
  // OAuth: tokens handed out, and assertion IDs already used (an assertion only works once).
  const tokens = new Map<string, { scopes: Set<string>; expiresAt: number }>();
  const usedAssertions = new Set<string>();
  let issued = 0;
  let url = '';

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
    ...otpRoutes('v1'),
    ...otpRoutes('v2'),
    '/_mock/swap': async (b) => {
      const kind: SwapKind = b.kind === 'device' ? 'device' : 'sim';
      return [200, await swap(String(b.phoneNumber ?? ''), kind)];
    },
  };

  /**
   * One Time Password SMS. The requests are the same in both versions; v2
   * refuses body fields it doesn't declare and checks the authenticationId's
   * format, as its spec says.
   */
  function otpRoutes(version: 'v1' | 'v2'): typeof routes {
    const strict = version === 'v2';
    const extra = (b: Record<string, unknown>, allowed: string[]) => strict && Object.keys(b).some((k) => !allowed.includes(k));
    return {
      [`/one-time-password-sms/${version}/send-code`]: async (b) => {
        if (extra(b, ['phoneNumber', 'message'])) return camaraError(400, 'INVALID_ARGUMENT', 'Unknown property in the request body');
        const phone = normalizePhone(String(b.phoneNumber ?? ''));
        const message = typeof b.message === 'string' ? b.message : '';
        if (!message.includes('{{code}}')) return camaraError(400, 'INVALID_ARGUMENT', 'message must contain {{code}}');
        if (sentCodes.size > 10_000) {
          for (const [id, c] of sentCodes) if (c.expiresAt < now()) sentCodes.delete(id);
        }
        const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
        const authenticationId = randomUUID();
        sentCodes.set(authenticationId, { phone, code, expiresAt: now() + 300, attemptsLeft: 3 });
        lastCodes.set(phone, code);
        return [200, { authenticationId }];
      },
      [`/one-time-password-sms/${version}/validate-code`]: async (b) => {
        const id = String(b.authenticationId ?? '');
        if (extra(b, ['authenticationId', 'code']) || (strict && !/^[a-zA-Z0-9-]{1,36}$/.test(id))) {
          return camaraError(400, 'INVALID_ARGUMENT', 'Client specified an invalid argument, request body or query param');
        }
        const sent = sentCodes.get(id);
        if (!sent || sent.expiresAt < now()) {
          sentCodes.delete(id);
          return camaraError(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED', 'The authenticationId is no longer valid');
        }
        if (String(b.code ?? '') !== sent.code) {
          sent.attemptsLeft -= 1;
          if (sent.attemptsLeft <= 0) {
            sentCodes.delete(id);
            return camaraError(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_FAILED', 'The maximum number of attempts for this authenticationId was exceeded');
          }
          return camaraError(400, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP', 'The provided OTP is not valid for this authenticationId');
        }
        sentCodes.delete(id);
        return [204, null];
      },
    };
  }

  /** POST /oauth/token, the client credentials grant. */
  function grantToken(form: URLSearchParams, authorization: string | undefined): [number, unknown] {
    const a = opts.auth;
    if (!a) return [404, { error: 'not_found' }];
    if (form.get('grant_type') !== 'client_credentials') return [400, { error: 'unsupported_grant_type' }];
    const scope = form.get('scope') ?? '';
    if (!scope) return [400, { error: 'invalid_scope', error_description: 'scope is required' }];
    let ok = false;
    if (authorization?.startsWith('Basic ')) {
      const pair = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const at = pair.indexOf(':');
      ok = Boolean(a.secret) && decodeURIComponent(pair.slice(0, at)) === a.clientId && decodeURIComponent(pair.slice(at + 1)) === a.secret;
    } else if (form.has('client_secret')) {
      ok = Boolean(a.secret) && form.get('client_id') === a.clientId && form.get('client_secret') === a.secret;
    } else if (form.get('client_assertion_type') === JWT_BEARER && a.publicKey) {
      ok = assertionHolds(form.get('client_assertion') ?? '', a.publicKey, a.clientId, `${url}/oauth/token`);
    }
    if (!ok) return [401, { error: 'invalid_client' }];
    const token = randomBytes(24).toString('base64url');
    const ttl = a.tokenTtlSecs ?? 3600;
    tokens.set(token, { scopes: new Set(scope.split(' ')), expiresAt: now() + ttl });
    issued += 1;
    return [200, { access_token: token, token_type: 'Bearer', expires_in: ttl, scope }];
  }

  /** A private_key_jwt assertion: signed by the client's key, for this endpoint, short-lived and used once. */
  function assertionHolds(jwt: string, key: KeyObject, clientId: string, audience: string): boolean {
    const [h, p, sig] = jwt.split('.');
    if (!h || !p || !sig) return false;
    try {
      const { alg } = JSON.parse(Buffer.from(h, 'base64url').toString('utf8')) as { alg?: string };
      const claims = JSON.parse(Buffer.from(p, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (opts.auth?.alg && alg !== opts.auth.alg) return false;
      // Checked here on its own terms (RFC 7518), not with the client's signing code.
      let check;
      if (alg === 'ES256') check = { key, dsaEncoding: 'ieee-p1363' as const };
      else if (alg === 'PS256') check = { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
      else if (alg === 'RS256') check = key;
      else return false;
      if (!verify('sha256', Buffer.from(`${h}.${p}`), check, Buffer.from(sig, 'base64url'))) return false;
      const exp = Number(claims.exp);
      const iat = Number(claims.iat ?? now());
      const jti = String(claims.jti ?? '');
      if (claims.iss !== clientId || claims.sub !== clientId || claims.aud !== audience) return false;
      // CAMARA: an assertion lives at most 300 seconds.
      if (!(exp > now()) || exp - iat > 300 || exp - now() > 300 || !jti || usedAssertions.has(jti)) return false;
      usedAssertions.add(jti);
      return true;
    } catch {
      return false;
    }
  }

  /** With `auth`, an API call needs a live token that has the API's scope. */
  function refused(path: string, authorization: string | undefined): [number, unknown] | null {
    if (!opts.auth) return null;
    const need = SCOPES.find(([pattern]) => pattern.test(path))?.[1];
    if (!need) return null;
    const t = tokens.get(authorization?.startsWith('Bearer ') ? authorization.slice(7) : '');
    if (!t || t.expiresAt <= now()) {
      return camaraError(401, 'UNAUTHENTICATED', 'Request not authenticated due to missing, invalid, or expired credentials.');
    }
    if (!t.scopes.has(need)) return camaraError(403, 'PERMISSION_DENIED', 'Client does not have sufficient permissions to perform this action.');
    return null;
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://mock').pathname;
    if (req.method === 'POST' && path === '/oauth/token') {
      const [status, payload] = grantToken(new URLSearchParams(await readText(req)), req.headers.authorization);
      return send(res, status, payload);
    }
    const handler = req.method === 'POST' ? routes[path] : undefined;
    // Like an API gateway: a route that isn't there gets an error page with no CAMARA code.
    if (!handler) return send(res, 404, { statusCode: 404, error: 'Not Found', message: `No route ${req.method} ${path}` });
    const no = refused(path, req.headers.authorization);
    if (no) return send(res, ...no);
    try {
      const [status, payload] = await handler(await readJson(req));
      send(res, status, payload);
    } catch (err) {
      send(res, 400, { status: 400, code: 'INVALID_ARGUMENT', message: (err as Error).message });
    }
  });

  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}`;

  return {
    url,
    swap,
    setWebhook(webhookUrl, token = null) {
      webhook = webhookUrl ? { url: webhookUrl, token } : null;
    },
    lastCode: (phoneNumber) => lastCodes.get(normalizePhone(phoneNumber)) ?? null,
    tokensIssued: () => issued,
    revokeTokens: () => tokens.clear(),
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function readText(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const text = await readText(req);
  if (!text) return {};
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object') throw new Error('Body must be a JSON object');
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, payload: unknown) {
  if (status === 204) {
    res.writeHead(204);
    res.end();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}
