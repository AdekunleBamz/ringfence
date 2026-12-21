import { readFileSync } from 'node:fs';
import type { OtpVersion } from './link-codes.ts';
import { clientKey, signingAlg, type TokenSettings } from './operator-auth.ts';

export type OracleConfig = {
  port: number;
  publicUrl: string;
  corsOrigin: string;
  storeFile: string;
  pepper: string;
  webhookToken: string | null;
  dryRun: boolean;
  stellar: {
    rpcUrl: string;
    networkPassphrase: string;
    registryId: string;
    oracleSecret: string;
  };
  /** The git commit being run, when the host says (Render sets RENDER_GIT_COMMIT). */
  commit: string | null;
  /** Where the caller's address comes from behind a proxy, for rate limits. */
  clientIp: { header: string | null; trustedProxies: number };
  /** Fee relay for the web app (POST /relay). Null when FEE_PAYER_SECRET isn't set, or in a dry run. */
  relay: { feePayerSecret: string; accountWasmHash: string; maxFeeStroops: bigint } | null;
  /**
   * Where pending link codes wait (CODE_STORE_URL): null keeps them in memory,
   * a redis:// or rediss:// URL keeps them in Redis, shared by every oracle that
   * uses it and kept through restarts.
   */
  codeStoreUrl: string | null;
  /**
   * Who texts and checks link codes (LINK_CODES): the operator, through CAMARA
   * One Time Password SMS (the bundled one in mock mode), or Twilio Verify for
   * numbers whose operator doesn't offer it.
   */
  linkCodes: { via: 'operator' } | { via: 'twilio-verify'; serviceSid: string; username: string; password: string };
  carrier:
    | { mode: 'mock'; mockPort: number }
    | {
        mode: 'camara';
        baseUrl: string;
        simSwapPath: string;
        deviceSwapPath: string | null;
        /** One Time Password SMS version the operator runs (CAMARA_OTP_VERSION), never guessed from the path. */
        otpVersion: OtpVersion;
        /** Path of the operator's One Time Password SMS API, which texts the link codes. */
        otpPath: string;
        headers: Record<string, string>;
        /** OAuth client credentials for operators that hand out access tokens; null when CAMARA_HEADERS carries the auth. */
        token: TokenSettings | null;
        /** Scopes to ask the token endpoint for, per API. */
        scopes: { simSwap: string; deviceSwap: string; otp: string };
      };
};

const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
/** Smart-account WASM that Smart Account Kit deploys (OpenZeppelin stellar-accounts v0.8.0). */
const ACCOUNT_WASM_HASH = 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
/** 1 XLM: well above what a deploy or wallet call costs on testnet. */
const RELAY_MAX_FEE_STROOPS = 10_000_000n;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): OracleConfig {
  const dryRun = env.DRY_RUN === '1';
  const port = Number(env.PORT ?? 8787);
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is missing. Run "npm run deploy:testnet" or copy oracle/.env.example to oracle/.env.`);
    return value;
  };

  const mode = env.CARRIER_MODE === 'camara' ? 'camara' : 'mock';
  let carrier: OracleConfig['carrier'];
  if (mode === 'mock') {
    carrier = { mode, mockPort: Number(env.MOCK_CAMARA_PORT ?? 8788) };
  } else {
    // The requests are the same in 1.1.x and 2.0.0, but some answers read differently, so the version is set, not guessed.
    const otpVersion = env.CAMARA_OTP_VERSION?.trim() || 'v1';
    if (otpVersion !== 'v1' && otpVersion !== 'v2') {
      throw new Error('CAMARA_OTP_VERSION must be v1 (One Time Password SMS 1.1.x) or v2 (2.0.0)');
    }
    const headers = parseHeaders(env.CAMARA_HEADERS);
    const scope = env.CAMARA_SCOPE?.trim();
    carrier = {
      mode,
      baseUrl: required('CAMARA_BASE_URL').replace(/\/$/, ''),
      simSwapPath: env.CAMARA_SIM_SWAP_PATH ?? '/sim-swap/v1',
      deviceSwapPath: env.CAMARA_DEVICE_SWAP_PATH === 'off' ? null : (env.CAMARA_DEVICE_SWAP_PATH ?? '/device-swap/v1'),
      otpVersion,
      otpPath: env.CAMARA_OTP_PATH ?? `/one-time-password-sms/${otpVersion}`,
      headers,
      token: tokenSettings(env, headers),
      // The scopes the CAMARA specs name, unless the provider wants one scope for everything.
      scopes: {
        simSwap: scope || 'sim-swap:retrieve-date',
        deviceSwap: scope || 'device-swap:retrieve-date',
        otp: scope || 'one-time-password-sms:send-validate',
      },
    };
  }

  const feePayerSecret = env.FEE_PAYER_SECRET?.trim() || '';
  const accountWasmHash = (env.ACCOUNT_WASM_HASH?.trim() || ACCOUNT_WASM_HASH).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(accountWasmHash)) throw new Error('ACCOUNT_WASM_HASH must be 64 hex characters');
  const webhookToken = env.WEBHOOK_TOKEN?.trim() || null;
  // A real operator's notifications lock wallets, so they have to be authenticated.
  if (mode === 'camara' && !dryRun && !webhookToken) {
    throw new Error('WEBHOOK_TOKEN is missing. With a real operator, swap notifications must carry it, or anyone could post fake ones.');
  }
  const maxFee = env.RELAY_MAX_FEE_STROOPS?.trim();
  if (maxFee && !/^\d+$/.test(maxFee)) throw new Error('RELAY_MAX_FEE_STROOPS must be a whole number of stroops');
  // Render sets RENDER=true. There, Cloudflare writes True-Client-IP, and two proxies
  // (Cloudflare, then Render) append to X-Forwarded-For.
  const onRender = env.RENDER === 'true';
  const clientIpHeader = env.CLIENT_IP_HEADER?.trim().toLowerCase() || (onRender ? 'true-client-ip' : null);
  const trustedProxies = env.TRUSTED_PROXIES?.trim() || (onRender ? '2' : '0');
  if (!/^\d+$/.test(trustedProxies)) throw new Error('TRUSTED_PROXIES must be a whole number');

  return {
    port,
    publicUrl: (env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ''),
    corsOrigin: env.CORS_ORIGIN ?? '*',
    storeFile: env.STORE_FILE ?? 'data/links.json',
    pepper: dryRun ? (env.PHONE_PEPPER ?? 'dry-run-pepper-not-secret') : required('PHONE_PEPPER'),
    webhookToken,
    clientIp: { header: clientIpHeader, trustedProxies: Number(trustedProxies) },
    commit: env.RENDER_GIT_COMMIT?.trim().slice(0, 7) || null,
    dryRun,
    stellar: {
      rpcUrl: env.STELLAR_RPC_URL ?? TESTNET_RPC,
      networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE ?? TESTNET_PASSPHRASE,
      registryId: dryRun ? '' : required('REGISTRY_ID'),
      oracleSecret: dryRun ? '' : required('ORACLE_SECRET'),
    },
    relay:
      dryRun || !feePayerSecret
        ? null
        : { feePayerSecret, accountWasmHash, maxFeeStroops: maxFee ? BigInt(maxFee) : RELAY_MAX_FEE_STROOPS },
    codeStoreUrl: codeStoreUrl(env),
    linkCodes: linkCodes(env),
    carrier,
  };
}

function codeStoreUrl(env: NodeJS.ProcessEnv): string | null {
  const url = env.CODE_STORE_URL?.trim();
  if (!url) return null;
  if (!/^rediss?:\/\/[^/]/.test(url)) throw new Error('CODE_STORE_URL must be a redis:// or rediss:// URL');
  return url;
}

/** LINK_CODES and, for Twilio Verify, the service and the credentials to call it with. */
function linkCodes(env: NodeJS.ProcessEnv): OracleConfig['linkCodes'] {
  const via = env.LINK_CODES?.trim() || 'operator';
  if (via === 'operator') return { via };
  if (via !== 'twilio-verify') throw new Error('LINK_CODES must be operator or twilio-verify');
  const serviceSid = env.TWILIO_VERIFY_SERVICE_SID?.trim() ?? '';
  if (!/^VA[0-9a-fA-F]{32}$/.test(serviceSid)) {
    throw new Error('TWILIO_VERIFY_SERVICE_SID must be the Verify service SID: VA and 32 more letters and digits');
  }
  // An API key is Twilio's advice for servers. The account SID and auth token work too.
  const keySid = env.TWILIO_API_KEY_SID?.trim();
  if (keySid) {
    if (!/^SK[0-9a-fA-F]{32}$/.test(keySid)) throw new Error('TWILIO_API_KEY_SID must start with SK');
    const secret = env.TWILIO_API_KEY_SECRET?.trim();
    if (!secret) throw new Error('TWILIO_API_KEY_SID needs TWILIO_API_KEY_SECRET');
    return { via, serviceSid, username: keySid, password: secret };
  }
  const accountSid = env.TWILIO_ACCOUNT_SID?.trim() ?? '';
  const authToken = env.TWILIO_AUTH_TOKEN?.trim();
  if (!/^AC[0-9a-fA-F]{32}$/.test(accountSid) || !authToken) {
    throw new Error(
      'LINK_CODES=twilio-verify needs TWILIO_ACCOUNT_SID (AC…) and TWILIO_AUTH_TOKEN, or TWILIO_API_KEY_SID and TWILIO_API_KEY_SECRET',
    );
  }
  return { via, serviceSid, username: accountSid, password: authToken };
}

/**
 * Client credentials for the operator's token endpoint. CAMARA's security
 * profile signs in with private_key_jwt (CAMARA_CLIENT_KEY or
 * CAMARA_CLIENT_KEY_FILE); sandboxes often use a client secret instead.
 */
function tokenSettings(env: NodeJS.ProcessEnv, headers: Record<string, string>): TokenSettings | null {
  const url = env.CAMARA_TOKEN_URL?.trim();
  if (!url) return null;
  if (!/^https:\/\//.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url)) {
    throw new Error('CAMARA_TOKEN_URL must be an https URL');
  }
  if (Object.keys(headers).some((name) => name.toLowerCase() === 'authorization')) {
    throw new Error('Set CAMARA_TOKEN_URL or an Authorization header in CAMARA_HEADERS, not both');
  }
  const clientId = env.CAMARA_CLIENT_ID?.trim();
  if (!clientId) throw new Error('CAMARA_CLIENT_ID is missing. The operator gives it to you with the client secret or key.');

  let pem = env.CAMARA_CLIENT_KEY?.trim().replace(/\\n/g, '\n') || '';
  const keyFile = env.CAMARA_CLIENT_KEY_FILE?.trim();
  if (keyFile) {
    try {
      pem = readFileSync(keyFile, 'utf8');
    } catch (err) {
      throw new Error(`CAMARA_CLIENT_KEY_FILE can't be read: ${(err as Error).message}`);
    }
  }
  const secret = env.CAMARA_CLIENT_SECRET?.trim() || '';
  const method = env.CAMARA_CLIENT_AUTH?.trim() || (pem ? 'private_key_jwt' : secret ? 'client_secret_basic' : '');
  if (!method) {
    throw new Error(
      'CAMARA_TOKEN_URL needs a key or a secret. For private_key_jwt, set CAMARA_CLIENT_KEY_FILE and CAMARA_CLIENT_KEY_ID ' +
        '(npm run setup:operator-key prints both). For a client secret, set CAMARA_CLIENT_SECRET.',
    );
  }
  if (method === 'private_key_jwt') {
    if (!pem) throw new Error('CAMARA_CLIENT_KEY or CAMARA_CLIENT_KEY_FILE is missing: private_key_jwt signs with your private key');
    const key = clientKey(pem);
    let alg;
    try {
      alg = signingAlg(key, env.CAMARA_CLIENT_KEY_ALG?.trim());
    } catch (err) {
      throw new Error(`CAMARA_CLIENT_KEY_ALG: ${(err as Error).message}`);
    }
    return { url, clientId, auth: { method, key, keyId: env.CAMARA_CLIENT_KEY_ID?.trim() || null, alg } };
  }
  if (method === 'client_secret_basic' || method === 'client_secret_post') {
    if (!secret) throw new Error(`CAMARA_CLIENT_SECRET is missing, and ${method} needs it`);
    return { url, clientId, auth: { method, secret } };
  }
  throw new Error('CAMARA_CLIENT_AUTH must be private_key_jwt, client_secret_basic or client_secret_post');
}

/** CAMARA_HEADERS is a JSON object, e.g. {"Authorization":"Bearer ..."}. */
function parseHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CAMARA_HEADERS must be a JSON object of header names to values');
  }
  return Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, String(v)]));
}
