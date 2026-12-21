import type { OtpVersion } from './link-codes.ts';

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
    carrier = {
      mode,
      baseUrl: required('CAMARA_BASE_URL').replace(/\/$/, ''),
      simSwapPath: env.CAMARA_SIM_SWAP_PATH ?? '/sim-swap/v1',
      deviceSwapPath: env.CAMARA_DEVICE_SWAP_PATH === 'off' ? null : (env.CAMARA_DEVICE_SWAP_PATH ?? '/device-swap/v1'),
      otpVersion,
      otpPath: env.CAMARA_OTP_PATH ?? `/one-time-password-sms/${otpVersion}`,
      headers: parseHeaders(env.CAMARA_HEADERS),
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
    carrier,
  };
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
