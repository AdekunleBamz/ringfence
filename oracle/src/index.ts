import { randomBytes } from 'node:crypto';
import { CamaraCarrier } from './carrier.ts';
import { RedisCodeLimits } from './code-limits.ts';
import { MemoryCodeStore, RedisCodeStore, storeHint } from './code-store.ts';
import { loadConfig } from './config.ts';
import { CamaraOtp, ProviderCodes, SplitCodes, codeHashKey, type CodeProvider } from './link-codes.ts';
import { startMockCamara } from './mock-camara.ts';
import { TokenSource } from './operator-auth.ts';
import { RedisClient } from './redis.ts';
import { MemoryRegistry, type Registry } from './registry.ts';
import { createOracleServer, type FeeRelayLike } from './server.ts';
import { LinkStore } from './store.ts';
import { TWILIO_TIMEOUT_MS, TwilioVerify } from './twilio-verify.ts';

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
// Link codes go out through the operator's One Time Password SMS API, the bundled one included,
// unless LINK_CODES picks Twilio Verify.
let operatorCodes: CodeProvider;
let operatorLine: string;
let peek: ((phone: string) => string | null) | undefined;
let authLine = 'none (the bundled operator)';
if (cfg.carrier.mode === 'mock') {
  const mock = await startMockCamara({ port: cfg.carrier.mockPort });
  mock.setWebhook(`${cfg.publicUrl}/webhooks/camara`, webhookToken);
  mockCamaraUrl = mock.url;
  carrier = new CamaraCarrier(
    { baseUrl: mock.url, simSwapPath: '/sim-swap/v1', deviceSwapPath: '/device-swap/v1', headers: {}, timeoutMs: 5_000 },
    { name: 'mock-camara' },
  );
  operatorCodes = new CamaraOtp({ url: `${mock.url}/one-time-password-sms/v1`, version: 'v1', headers: {}, timeoutMs: 5_000 });
  operatorLine = 'One Time Password SMS v1 on the bundled operator';
  peek = (phone) => mock.lastCode(phone);
} else {
  const c = cfg.carrier;
  const token = c.token ? new TokenSource(c.token) : null;
  carrier = new CamaraCarrier(
    { baseUrl: c.baseUrl, simSwapPath: c.simSwapPath, deviceSwapPath: c.deviceSwapPath, headers: c.headers, token, scopes: c.scopes, timeoutMs: 8_000 },
    { name: 'camara' },
  );
  const url = `${c.baseUrl}${c.otpPath}`;
  operatorCodes = new CamaraOtp({ url, version: c.otpVersion, headers: c.headers, token, scope: c.scopes.otp, timeoutMs: 8_000 });
  operatorLine = `One Time Password SMS ${c.otpVersion} at ${url}`;
  authLine = token ? `tokens from ${token.url} (${token.method})` : Object.keys(c.headers).length ? 'CAMARA_HEADERS' : 'none';
}

// With CODE_STORE_URL, waiting codes and their limits live in Redis, over one connection. Their keys are
// hashes made with PHONE_PEPPER, so every oracle sharing the store reads the same ones.
const redis = cfg.codeStoreUrl ? new RedisClient(cfg.codeStoreUrl) : null;
const pending = { store: redis ? new RedisCodeStore(redis) : new MemoryCodeStore(), hashKey: codeHashKey(cfg.pepper) };
const codeLimits = redis ? new RedisCodeLimits(redis) : undefined;
const lc = cfg.linkCodes;
const operator = new ProviderCodes(operatorCodes, { ...pending, peek });
const twilio =
  lc.via === 'twilio-verify'
    ? new ProviderCodes(
        new TwilioVerify({
          serviceSid: lc.serviceSid,
          username: lc.username,
          password: lc.password,
          timeoutMs: TWILIO_TIMEOUT_MS,
        }),
        pending,
      )
    : null;
// In mock mode, made-up +999 numbers stay with the bundled operator, so anyone can still run the demo.
const codes = !twilio ? operator : cfg.carrier.mode === 'mock' ? new SplitCodes(operator, twilio) : twilio;
const codesLine =
  lc.via === 'twilio-verify'
    ? `Twilio Verify, service ${lc.serviceSid}${cfg.carrier.mode === 'mock' ? ', for real numbers (+999 demo numbers stay on the bundled operator)' : ''}; waiting codes and their limits ${operator.where}`
    : `${operatorLine}; waiting codes and their limits ${operator.where}`;

const server = createOracleServer({
  registry,
  carrier,
  store: new LinkStore(cfg.storeFile),
  codes,
  pepper: cfg.pepper,
  clientIp: cfg.clientIp,
  commit: cfg.commit,
  codeLimits,
  codesInfo: { codes: lc.via, codeStore: cfg.codeStoreUrl ? 'redis' : 'memory' },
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
  // A store that can't be reached makes every link code answer 503, so say so now, not at the first code.
  redis?.pipeline([['PING']]).then(
    () => console.log(`  store:    Redis answers`),
    (err: unknown) =>
      console.warn(
        `  store:    can't reach ${redis.where}: ${err instanceof Error ? err.message : String(err)}.` +
          `${storeHint(redis.where, process.env.RENDER === 'true')} Until then, link codes answer 503 CODE_STORE_UNAVAILABLE.`,
      ),
  );
});

function describeClientIp(rule: { header: string | null; trustedProxies: number }): string {
  const parts = [];
  if (rule.header) parts.push(`${rule.header} header`);
  if (rule.trustedProxies > 0) parts.push(`X-Forwarded-For, ${rule.trustedProxies} in from the right`);
  parts.push('socket address');
  return `counted by ${parts.join(', then ')}`;
}
