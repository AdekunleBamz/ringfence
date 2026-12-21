import { timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Carrier } from './carrier.ts';
import { CarrierError } from './carrier.ts';
import { parseSwapEvent } from './cloudevents.ts';
import { clientAddress, type ClientAddressRule } from './client-address.ts';
import { MemoryCodeLimits, codeLimiters, type CodeLimiters, type CodeLimits, type CodeTicket } from './code-limits.ts';
import { StoreError } from './code-store.ts';
import { CodeRefused, LocalCodes, type CodeCheck, type LinkCodes } from './link-codes.ts';
import { OtpBook } from './otp.ts';
import { maskPhone, normalizePhone, phoneHash } from './phone.ts';
import { RateLimiter } from './rate-limit.ts';
import type { Registry } from './registry.ts';
import { RelayError } from './relay-rules.ts';
import { signalsFromEvent, type CarrierSignals } from './signals.ts';
import type { Link, LinkStore } from './store.ts';

export type OracleDeps = {
  registry: Registry;
  carrier: Carrier;
  store: LinkStore;
  /**
   * Sends and checks link codes. The oracle passes the operator's One Time
   * Password SMS API; without it, the oracle keeps codes itself (tests do this).
   */
  codes?: LinkCodes;
  pepper: string;
  /** 'mock' enables /demo routes and returns one-time codes to the app. */
  mode: 'mock' | 'camara';
  /** Base URL of the mock operator, for /demo/swap. */
  mockCamaraUrl?: string | null;
  /** Shared secret the operator must send with notifications. */
  webhookToken?: string | null;
  corsOrigin?: string;
  /** Pays the web app's transaction fees (POST /relay). Absent when no fee payer is set up. */
  relay?: FeeRelayLike | null;
  /** How often callers may use the routes that cost the oracle money. Anything left out comes from `defaultLimits()`. */
  limits?: Partial<OracleLimits>;
  /** Where the caller's address comes from behind a proxy. Without it, the socket address is used. */
  clientIp?: ClientAddressRule;
  /** The git commit this oracle runs, shown in /health so anyone can tell which code is live. */
  commit?: string | null;
  /**
   * Where link code counts are kept. Without it, they live in this process,
   * with `limits.codes`; with Redis, every oracle on it counts together.
   */
  codeLimits?: CodeLimits;
  /** Who texts link codes and where waiting ones are kept, also shown in /health. */
  codesInfo?: { codes: 'operator' | 'twilio-verify'; codeStore: 'memory' | 'redis' };
  now?: () => number;
  log?: (line: string) => void;
};

/**
 * Fresh checks cost an operator API call plus an on-chain write the oracle pays
 * for, and link codes and demo swaps lead to the same. These caps keep a busy
 * or hostile visitor from running up that bill.
 */
export type OracleLimits = {
  /** Fresh checks, per account. */
  checks: RateLimiter;
  /** Link codes, link confirmations and demo swaps, per client address. */
  visitors: RateLimiter;
  /**
   * Link codes. Each one is a text message someone pays for, and spreading
   * requests over many addresses mustn't get one number a flood of them.
   */
  codes: CodeLimiters;
};

/**
 * Per minute: 5 checks per account (60 in all), 10 link or demo calls per
 * visitor (200 in all). Codes: one per number every 30 seconds, 3 per number
 * in 15 minutes (500 in all), and 5 per wallet an hour.
 */
export function defaultLimits(): OracleLimits {
  return {
    checks: new RateLimiter(5, 60, 60_000),
    visitors: new RateLimiter(10, 200, 60_000),
    codes: codeLimiters(),
  };
}

export type FeeRelayLike = {
  readonly address: string;
  submit(body: Record<string, unknown>, client: string): Promise<{ hash: string; kind?: string }>;
};

/** An error with an HTTP status and a stable code for the app to show. */
class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  /** Sent as Retry-After, in seconds. */
  readonly retryAfterSecs: number | null;

  constructor(status: number, code: string, message: string, retryAfterSecs: number | null = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

/** What /link/verify says about a code that isn't right. */
const CODE_ANSWERS: Record<Exclude<CodeCheck, 'right'>, [string, string]> = {
  wrong: ['BAD_CODE', 'That code is wrong. Check it and try again.'],
  expired: ['CODE_EXPIRED', 'No code is waiting for this number, or it has expired. Ask for a new one.'],
  'used-up': ['CODE_USED_UP', 'Too many wrong tries for this code. Ask for a new one.'],
};

const STELLAR_CONTRACT = /^C[A-Z2-7]{55}$/;
const LINK_CODE = /^[A-Za-z0-9]{4,10}$/;
const MAX_BODY_BYTES = 64 * 1024;

type Handler = (req: IncomingMessage, url: URL) => Promise<unknown>;

export function createOracleServer(deps: OracleDeps): Server {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const log = deps.log ?? ((line: string) => console.log(line));
  const limits = { ...defaultLimits(), ...deps.limits };
  const codeLimits = deps.codeLimits ?? new MemoryCodeLimits(limits.codes);
  const caller = (req: IncomingMessage) => clientAddress(req, deps.clientIp);
  const codes = deps.codes ?? new LocalCodes(new OtpBook(), { showCode: deps.mode === 'mock' });

  /**
   * Trouble at the operator while sending or checking a code. A number the
   * operator won't text is the user's to fix. Anything else is the operator's
   * problem, never a wrong code: the details go to the log, and the user is
   * told to try again. The same goes for the store that keeps pending codes.
   */
  async function viaOperator<T>(task: () => Promise<T>): Promise<T> {
    try {
      return await task();
    } catch (err) {
      if (err instanceof CodeRefused) throw new HttpError(err.code === 'TOO_MANY_CODES' ? 429 : 422, err.code, err.message);
      if (err instanceof StoreError) {
        log(`[codes] ${err.message}`);
        throw new HttpError(503, 'CODE_STORE_UNAVAILABLE', "The oracle can't reach its code store. Try again in a minute.", 60);
      }
      if (!(err instanceof CarrierError)) throw err;
      log(`[operator] ${err.code} (${err.status}): ${err.message}`);
      if (err.status === 429) {
        throw new HttpError(503, 'OPERATOR_BUSY', 'The mobile operator is busy. Try again in a minute.', err.retryAfterSecs ?? 60);
      }
      throw new HttpError(502, 'CARRIER_UNAVAILABLE', "The mobile operator didn't answer. Try again in a minute.");
    }
  }

  function throttle(limiter: RateLimiter, key: string) {
    if (!limiter.take(key)) {
      throw new HttpError(429, 'SLOW_DOWN', 'Too many requests to the oracle. Wait a minute and try again.');
    }
  }

  /**
   * Counts one code against the number and the wallet, or against neither if
   * either is at its limit. Counting happens before the operator is asked, so
   * requests sent all at once can't slip past; `refund` gives the count back
   * when no text went out.
   */
  async function reserveCode(account: string, phone: string): Promise<CodeTicket> {
    const counted = await viaOperator(() => codeLimits.reserve(phoneHash(phone, deps.pepper), account));
    if ('waitMs' in counted) {
      const secs = Math.ceil(counted.waitMs / 1000);
      const when = secs < 90 ? `${secs} seconds` : `${Math.ceil(secs / 60)} minutes`;
      throw new HttpError(429, 'TOO_MANY_CODES', `Too many codes for this number or wallet. Try again in ${when}.`, secs);
    }
    return counted.ticket;
  }

  /** Ask the carrier, then write the answer on chain. */
  async function checkAndReport(link: Link): Promise<{ txHash: string; signals: CarrierSignals }> {
    let signals: CarrierSignals;
    try {
      signals = await deps.carrier.signals(link.phone);
    } catch (err) {
      const status = err instanceof CarrierError ? err.status : 0;
      throw new HttpError(502, 'CARRIER_UNAVAILABLE', `Carrier lookup failed (${status}): ${(err as Error).message}`);
    }
    const txHash = await reportOrThrow(link.account, signals);
    log(`[check] ${short(link.account)} ${maskPhone(link.phone)} sim=${signals.simSwapAt} device=${signals.deviceSwapAt} tx=${txHash}`);
    return { txHash, signals };
  }

  async function reportOrThrow(account: string, signals: CarrierSignals): Promise<string> {
    try {
      return await deps.registry.report(account, signals);
    } catch (err) {
      throw new HttpError(502, 'CHAIN_WRITE_FAILED', (err as Error).message);
    }
  }

  function linked(account: string): Link {
    const link = deps.store.get(account);
    if (!link) throw new HttpError(404, 'NOT_LINKED', 'This account has no verified phone yet');
    return link;
  }

  const routes: Record<string, Handler> = {
    'GET /': async () => ({
      name: 'ringfence-oracle',
      ok: true,
      mode: deps.mode,
      carrier: deps.carrier.name,
      oracle: deps.registry.oracleAddress,
      registry: deps.registry.contractId,
      routes: [
        'GET /health',
        'GET /whoami',
        'GET /status?account=C...',
        'POST /link/start',
        'POST /link/verify',
        'POST /check',
        'POST /webhooks/camara',
        ...(deps.relay ? ['POST /relay'] : []),
        ...(deps.mode === 'mock' ? ['POST /demo/swap'] : []),
      ],
    }),

    'GET /health': async () => ({
      ok: true,
      mode: deps.mode,
      carrier: deps.carrier.name,
      oracle: deps.registry.oracleAddress,
      registry: deps.registry.contractId,
      feeRelay: deps.relay?.address ?? null,
      commit: deps.commit ?? null,
      codes: deps.codesInfo?.codes ?? 'operator',
      codeStore: deps.codesInfo?.codeStore ?? 'memory',
    }),

    /** The address the rate limits count you as, so anyone can check the proxy setup. */
    'GET /whoami': async (req) => ({ address: caller(req) }),

    /**
     * Fee relay for Smart Account Kit: the app sends a signed call, the oracle's
     * fee payer wraps and pays for it. Errors use the kit's relayer format.
     */
    'POST /relay': async (req) => {
      if (!deps.relay) {
        throw new HttpError(503, 'RELAY_OFF', 'This oracle has no fee payer yet. Run npm run setup:fee-payer, then restart it.');
      }
      const out = await deps.relay.submit(await readJson(req), caller(req));
      log(`[relay] ${out.kind ?? 'call'} tx=${out.hash}`);
      return out;
    },

    /** Step 1 of linking: the operator texts a one-time code to the number. */
    'POST /link/start': async (req) => {
      throttle(limits.visitors, caller(req));
      const body = await readJson(req);
      const account = accountFrom(body);
      const phone = phoneFrom(body);
      const counted = await reserveCode(account, phone);
      const sent = await viaOperator(() => codes.send(account, phone)).catch(async (err: unknown) => {
        // The operator failed or didn't answer, so most likely no text went out. This try doesn't count.
        if (err instanceof HttpError && (err.code === 'CARRIER_UNAVAILABLE' || err.code === 'OPERATOR_BUSY')) {
          await counted.refund().catch((e: unknown) => log(`[codes] ${String(e)}`));
        }
        throw err;
      });
      log(`[link] code sent to ${maskPhone(phone)} for ${short(account)}`);
      // Demo only: the bundled operator's "text" shows up in the app. A real operator texts the phone.
      return deps.mode === 'mock' && sent.devCode ? { devCode: sent.devCode } : {};
    },

    /**
     * Step 2: prove you hold the number. Only a right code gets the number's
     * keyed hash back, so nobody can ask the oracle which wallet a number
     * belongs to. Until the chain holds that hash for the account, the answer
     * is the hash to sign into `registry.link`, and the code stays valid for
     * the next call. Once the chain agrees, the link is stored and the first
     * carrier check runs. A number already linked on chain (the oracle lost its
     * store, say) reconnects without a new transaction.
     */
    'POST /link/verify': async (req) => {
      throttle(limits.visitors, caller(req));
      const body = await readJson(req);
      const account = accountFrom(body);
      const phone = phoneFrom(body);
      const code = typeof body.code === 'string' ? body.code.trim() : '';
      // Operators pick the format, but a code is 4 to 10 letters or digits. Anything else never reaches them.
      if (!LINK_CODE.test(code)) throw new HttpError(400, 'BAD_CODE', 'A code is 4 to 10 letters or digits');
      const result = await viaOperator(() => codes.check(account, phone, code));
      if (result !== 'right') throw new HttpError(400, ...CODE_ANSWERS[result]);
      const hash = phoneHash(phone, deps.pepper);
      if ((await deps.registry.phoneOf(account)) !== hash) {
        return { linked: false, phoneHash: hash };
      }
      // The link is done either way: a code the store couldn't drop expires on its own.
      await Promise.resolve(codes.spend(account, phone)).catch((err: unknown) => log(`[codes] ${String(err)}`));
      const link: Link = { account, phone, phoneHash: hash, verifiedAt: now() };
      deps.store.set(link);
      return { linked: true, phoneHash: hash, phone: maskPhone(phone), ...(await checkAndReport(link)) };
    },

    /** A fresh carrier check, written on chain. Apps call this before big actions. */
    'POST /check': async (req) => {
      const body = await readJson(req);
      const link = linked(accountFrom(body));
      throttle(limits.checks, link.account);
      return checkAndReport(link);
    },

    /**
     * Anyone can ask about any wallet, and wallet addresses are public, so the
     * answer never names the number, not even masked: a country code and the
     * last digits are a head start for a SIM swapper. The app shows the masked
     * number it got back when it linked.
     */
    'GET /status': async (_req, url) => {
      const account = url.searchParams.get('account') ?? '';
      if (!STELLAR_CONTRACT.test(account)) throw new HttpError(400, 'BAD_ACCOUNT', 'account must be a C... address');
      const link = deps.store.get(account);
      return {
        linked: Boolean(link),
        status: await deps.registry.status(account),
        now: now(),
      };
    },

    /**
     * The tripwire. Operators push SIM and device swap notifications here
     * (CAMARA subscriptions). Every account on that number gets a report
     * within seconds, which locks it until the cooldown ends.
     */
    'POST /webhooks/camara': async (req) => {
      // No token set means no notifications at all, never "anyone can post".
      if (!deps.webhookToken || !sameSecret(req.headers.authorization, `Bearer ${deps.webhookToken}`)) {
        throw new HttpError(401, 'UNAUTHORIZED', 'Bad webhook token');
      }
      const event = parseSwapEvent(await readJson(req), now);
      if (!event) return { ignored: true };
      const phone = normalizePhone(event.phoneNumber);
      const reports = [];
      for (const link of deps.store.accountsForPhone(phone)) {
        let signals: CarrierSignals;
        try {
          signals = await deps.carrier.signals(phone);
        } catch {
          // The notification alone is enough to raise the alarm.
          signals = signalsFromEvent(event.kind, event.at, now());
        }
        const txHash = await reportOrThrow(link.account, signals);
        log(`[tripwire] ${event.kind} swap on ${maskPhone(phone)} -> ${short(link.account)} tx=${txHash}`);
        reports.push({ account: link.account, txHash, signals });
      }
      return { event: { kind: event.kind, at: event.at }, reports };
    },

    /** Demo only: ask the mock operator to swap this account's SIM or device. */
    'POST /demo/swap': async (req) => {
      if (deps.mode !== 'mock' || !deps.mockCamaraUrl) {
        throw new HttpError(404, 'NOT_FOUND', 'Demo routes only exist in mock mode');
      }
      throttle(limits.visitors, caller(req));
      const body = await readJson(req);
      const link = linked(accountFrom(body));
      const kind = body.kind === 'device' ? 'device' : 'sim';
      const res = await fetch(`${deps.mockCamaraUrl}/_mock/swap`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ phoneNumber: link.phone, kind }),
      });
      if (!res.ok) throw new HttpError(502, 'MOCK_FAILED', `Mock operator returned ${res.status}`);
      return res.json();
    },
  };

  return createServer(async (req, res) => {
    const origin = deps.corsOrigin ?? '*';
    res.setHeader('access-control-allow-origin', origin);
    // Smart Account Kit's relayer client also sends X-Client-Name and X-Client-Version.
    res.setHeader('access-control-allow-headers', 'content-type, authorization, x-client-name, x-client-version');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    const url = new URL(req.url ?? '/', 'http://oracle');
    const handler = routes[`${req.method} ${url.pathname}`];
    try {
      if (!handler) throw new HttpError(404, 'NOT_FOUND', `No route ${req.method} ${url.pathname}`);
      send(res, 200, await handler(req, url));
    } catch (err) {
      const e = asHttpError(err);
      if (e.status >= 500) log(`[error] ${e.code}: ${e.message}`);
      // The kit's relayer client reads `message` and `code` at the top level.
      const payload =
        url.pathname === '/relay'
          ? { success: false, code: e.code, message: e.message }
          : { error: { code: e.code, message: e.message } };
      send(res, e.status, payload, e.retryAfterSecs);
    }
  });
}

/** HttpError as is; the relay's errors keep their status and code; anything else is a bad request. */
function asHttpError(err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof RelayError) return new HttpError(err.status, err.code, err.message);
  return new HttpError(400, 'BAD_REQUEST', err instanceof Error ? err.message : String(err));
}

function sameSecret(given: string | undefined, expected: string): boolean {
  const a = Buffer.from(given ?? '');
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function accountFrom(body: Record<string, unknown>): string {
  const account = typeof body.account === 'string' ? body.account.trim() : '';
  if (!STELLAR_CONTRACT.test(account)) throw new HttpError(400, 'BAD_ACCOUNT', 'account must be a C... smart account address');
  return account;
}

function phoneFrom(body: Record<string, unknown>): string {
  try {
    return normalizePhone(typeof body.phoneNumber === 'string' ? body.phoneNumber : '');
  } catch (err) {
    throw new HttpError(400, 'BAD_PHONE', (err as Error).message);
  }
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'TOO_LARGE', 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'BAD_JSON', 'Body must be JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'BAD_JSON', 'Body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function send(res: ServerResponse, status: number, payload: unknown, retryAfterSecs: number | null = null) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (retryAfterSecs) headers['retry-after'] = String(retryAfterSecs);
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

const short = (account: string) => `${account.slice(0, 4)}…${account.slice(-4)}`;
