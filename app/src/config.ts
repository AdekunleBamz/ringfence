const env = import.meta.env;

const oracleUrl = ((env.VITE_ORACLE_URL as string | undefined) ?? 'http://127.0.0.1:8787').replace(/\/$/, '');

/** Testnet defaults come from stellar/smart-account-kit (stellar-accounts v0.8.0). */
export const config = {
  rpcUrl: (env.VITE_RPC_URL as string | undefined) ?? 'https://soroban-testnet.stellar.org',
  networkPassphrase: (env.VITE_NETWORK_PASSPHRASE as string | undefined) ?? 'Test SDF Network ; September 2015',
  accountWasmHash:
    (env.VITE_ACCOUNT_WASM_HASH as string | undefined) ?? 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1',
  webauthnVerifier:
    (env.VITE_WEBAUTHN_VERIFIER_ADDRESS as string | undefined) ?? 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F',
  nativeToken:
    (env.VITE_NATIVE_TOKEN_CONTRACT as string | undefined) ?? 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
  /**
   * Fee relay for Smart Account Kit. The oracle runs one at /relay and pays the
   * fees from a testnet account on the server, so the browser never holds a key.
   */
  relayerUrl: ((env.VITE_RELAYER_URL as string | undefined) || `${oracleUrl}/relay`).replace(/\/$/, ''),
  registryId: (env.VITE_REGISTRY_ID as string | undefined) ?? '',
  policyId: (env.VITE_POLICY_ID as string | undefined) ?? '',
  oracleUrl,
  explorer: 'https://stellar.expert/explorer/testnet',
};

/** Settings missing from app/.env; the app shows a setup notice instead of failing later. */
export const missingConfig: string[] = [
  !config.registryId && 'VITE_REGISTRY_ID',
  !config.policyId && 'VITE_POLICY_ID',
].filter((v): v is string => Boolean(v));

/** True when fees go through the oracle's own relay (the default). */
export const usesOracleRelay = config.relayerUrl === `${config.oracleUrl}/relay`;
