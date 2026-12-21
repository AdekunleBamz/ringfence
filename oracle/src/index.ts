import { randomBytes } from 'node:crypto';
import { CamaraCarrier } from './carrier.ts';
import { loadConfig } from './config.ts';
import { OperatorCodes, type LinkCodes } from './link-codes.ts';
import { startMockCamara } from './mock-camara.ts';
import { TokenSource } from './operator-auth.ts';
import { MemoryRegistry, type Registry } from './registry.ts';
import { createOracleServer, type FeeRelayLike } from './server.ts';
import { LinkStore } from './store.ts';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: rely on the real environment.
}

const cfg = loadConfig();

let registry: Registry;
if (cfg.dryRun) {
  registry = new MemoryRegistry();
} else {
  const { StellarRegistry } = await import('./stellar.ts');
  registry = new StellarRegistry(cfg.stellar);
}

let relay: FeeRelayLike | null = null;
if (cfg.relay) {
  const { FeeRelay } = await import('./relay.ts');
  relay = new FeeRelay({ ...cfg.relay, rpcUrl: cfg.stellar.rpcUrl, networkPassphrase: cfg.stellar.networkPassphrase });
  if (relay.address === registry.oracleAddress) {
    console.warn('FEE_PAYER_SECRET should be a different account from ORACLE_SECRET, or their transactions can collide.');
  }
}

// Swap notifications are never accepted without a token. In mock mode the only
// sender is the bundled operator, so if none is configured, make one up for this run.
const webhookToken = cfg.webhookToken ?? randomBytes(24).toString('hex');

let mockCamaraUrl: string | null = null;
let carrier: CamaraCarrier;
// Link codes go out through the operator's One Time Password SMS API, the bundled one included.
let codes: LinkCodes;
let codesLine: string;
let authLine = 'none (the bundled operator)';
if (cfg.carrier.mode === 'mock') {
  const mock = await startMockCamara({ port: cfg.carrier.mockPort });
  mock.setWebhook(`${cfg.publicUrl}/webhooks/camara`, webhookToken);
  mockCamaraUrl = mock.url;
  carrier = new CamaraCarrier(
    { baseUrl: mock.url, simSwapPath: '/sim-swap/v1', deviceSwapPath: '/device-swap/v1', headers: {}, timeoutMs: 5_000 },
    { name: 'mock-camara' },
  );
  codes = new OperatorCodes({
    url: `${mock.url}/one-time-password-sms/v1`,
    version: 'v1',
    headers: {},
    timeoutMs: 5_000,
    peek: (phone) => mock.lastCode(phone),
  });
  codesLine = 'One Time Password SMS v1 on the bundled operator';
} else {
  const c = cfg.carrier;
  const token = c.token ? new TokenSource(c.token) : null;
  carrier = new CamaraCarrier(
    { baseUrl: c.baseUrl, simSwapPath: c.simSwapPath, deviceSwapPath: c.deviceSwapPath, headers: c.headers, token, scopes: c.scopes, timeoutMs: 8_000 },
    { name: 'camara' },
  );
  const url = `${c.baseUrl}${c.otpPath}`;
  codes = new OperatorCodes({ url, version: c.otpVersion, headers: c.headers, token, scope: c.scopes.otp, timeoutMs: 8_000 });
  codesLine = `One Time Password SMS ${c.otpVersion} at ${url}`;
  authLine = token ? `tokens from ${token.url} (${token.method})` : Object.keys(c.headers).length ? 'CAMARA_HEADERS' : 'none';
}

const server = createOracleServer({
  registry,
  carrier,
  store: new LinkStore(cfg.storeFile),
  codes,
  pepper: cfg.pepper,
  clientIp: cfg.clientIp,
  commit: cfg.commit,
  mode: cfg.carrier.mode,
  mockCamaraUrl,
  webhookToken,
  corsOrigin: cfg.corsOrigin,
  relay,
});

server.listen(cfg.port, () => {
  console.log(`Ringfence oracle on ${cfg.publicUrl}`);
  console.log(`  carrier:  ${carrier.name}${mockCamaraUrl ? ` (${mockCamaraUrl})` : ''}`);
  console.log(`  codes:    ${codesLine}`);
  console.log(`  auth:     ${authLine}`);
  console.log(`  registry: ${registry.contractId}${cfg.dryRun ? ' (dry run, nothing goes on chain)' : ''}`);
  console.log(`  oracle:   ${registry.oracleAddress}`);
  console.log(`  fees:     ${relay ? `paid by ${relay.address} (POST /relay)` : 'no fee payer, run npm run setup:fee-payer'}`);
  console.log(`  callers:  ${describeClientIp(cfg.clientIp)}`);
});

function describeClientIp(rule: { header: string | null; trustedProxies: number }): string {
  const parts = [];
  if (rule.header) parts.push(`${rule.header} header`);
  if (rule.trustedProxies > 0) parts.push(`X-Forwarded-For, ${rule.trustedProxies} in from the right`);
  parts.push('socket address');
  return `counted by ${parts.join(', then ')}`;
}
