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
  carrier:
    | { mode: 'mock'; mockPort: number }
    | {
        mode: 'camara';
        baseUrl: string;
        simSwapPath: string;
        deviceSwapPath: string | null;
        headers: Record<string, string>;
      };
};

const TESTNET_RPC = 'https://soroban-testnet.stellar.org';
const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';

export function loadConfig(env: NodeJS.ProcessEnv = process.env): OracleConfig {
  const dryRun = env.DRY_RUN === '1';
  const port = Number(env.PORT ?? 8787);
  const required = (name: string): string => {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is missing. Run "npm run deploy:testnet" or copy oracle/.env.example to oracle/.env.`);
    return value;
  };

  const mode = env.CARRIER_MODE === 'camara' ? 'camara' : 'mock';
  const carrier: OracleConfig['carrier'] =
    mode === 'mock'
      ? { mode, mockPort: Number(env.MOCK_CAMARA_PORT ?? 8788) }
      : {
          mode,
          baseUrl: required('CAMARA_BASE_URL').replace(/\/$/, ''),
          simSwapPath: env.CAMARA_SIM_SWAP_PATH ?? '/sim-swap/v1',
          deviceSwapPath: env.CAMARA_DEVICE_SWAP_PATH === 'off' ? null : (env.CAMARA_DEVICE_SWAP_PATH ?? '/device-swap/v1'),
          headers: parseHeaders(env.CAMARA_HEADERS),
        };

  return {
    port,
    publicUrl: (env.PUBLIC_URL ?? `http://127.0.0.1:${port}`).replace(/\/$/, ''),
    corsOrigin: env.CORS_ORIGIN ?? '*',
    storeFile: env.STORE_FILE ?? 'data/links.json',
    pepper: dryRun ? (env.PHONE_PEPPER ?? 'dry-run-pepper-not-secret') : required('PHONE_PEPPER'),
    webhookToken: env.WEBHOOK_TOKEN?.trim() || null,
    dryRun,
    stellar: {
      rpcUrl: env.STELLAR_RPC_URL ?? TESTNET_RPC,
      networkPassphrase: env.STELLAR_NETWORK_PASSPHRASE ?? TESTNET_PASSPHRASE,
      registryId: dryRun ? '' : required('REGISTRY_ID'),
      oracleSecret: dryRun ? '' : required('ORACLE_SECRET'),
    },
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
