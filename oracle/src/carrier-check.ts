/**
 * Asks the carrier about one number and prints what the oracle would record.
 * Nothing goes on chain and nothing is stored. It uses the oracle's carrier
 * settings (CARRIER_MODE and CAMARA_* from oracle/.env or the shell). In mock
 * mode it starts the bundled mock operator just for this lookup.
 *
 *   npm run carrier:check -- +99999991001
 *
 * Telefónica Open Gateway's sandbox answers in mock mode to a public token:
 *
 *   CARRIER_MODE=camara \
 *   CAMARA_BASE_URL=https://sandbox.opengateway.telefonica.com/apigateway \
 *   CAMARA_HEADERS='{"Authorization":"Bearer mock_sandbox_access_token"}' \
 *   npm run carrier:check -- +346661113334
 */
import { CamaraCarrier } from './carrier.ts';
import { loadConfig } from './config.ts';
import { TokenSource } from './operator-auth.ts';
import { startMockCamara } from './mock-camara.ts';
import { normalizePhone } from './phone.ts';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: rely on the real environment.
}

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: npm run carrier:check -- <phone number with country code>');
  process.exit(1);
}
const phone = normalizePhone(arg);

// Prints each request and answer. Headers stay out, since they hold the provider's credentials.
const loggingFetch: typeof fetch = async (input, init) => {
  console.log(`→ POST ${String(input)} ${typeof init?.body === 'string' ? init.body : ''}`);
  const res = await fetch(input, init);
  console.log(`← ${res.status} ${(await res.clone().text()).slice(0, 600)}`);
  return res;
};

// Only the carrier settings matter here, so skip the chain and its secrets.
const cfg = loadConfig({ ...process.env, DRY_RUN: '1' });
let carrier: CamaraCarrier;
let stopMock = async () => {};
if (cfg.carrier.mode === 'mock') {
  const mock = await startMockCamara({ port: 0 });
  stopMock = () => mock.close();
  const paths = { simSwapPath: '/sim-swap/v1', deviceSwapPath: '/device-swap/v1' };
  carrier = new CamaraCarrier(
    { baseUrl: mock.url, ...paths, headers: {}, timeoutMs: 5_000 },
    { name: 'mock-camara', fetch: loggingFetch },
  );
  console.log(`Carrier: the bundled mock operator (set CARRIER_MODE=camara for a real one)\n`);
} else {
  const c = cfg.carrier;
  // The token request isn't printed: it carries the client's credentials.
  const token = c.token ? new TokenSource(c.token) : null;
  carrier = new CamaraCarrier(
    {
      baseUrl: c.baseUrl,
      simSwapPath: c.simSwapPath,
      deviceSwapPath: c.deviceSwapPath,
      headers: c.headers,
      token,
      scopes: c.scopes,
      timeoutMs: 8_000,
    },
    { name: 'camara', fetch: loggingFetch },
  );
  console.log(`Carrier: ${c.baseUrl}${token ? ` (tokens from ${token.url})` : ''}\n`);
}

try {
  const s = await carrier.signals(phone);
  const day = 86_400;
  const when = (t: number) => `${new Date(t * 1000).toISOString()} (${((s.checkedAt - t) / day).toFixed(1)} days ago)`;
  let window = 'none, so Ringfence treats the line as unverified and holds large payments';
  if (s.simSwapAt) window = 'not needed, the swap date speaks for itself';
  else if (s.simWindowSecs) window = `no SIM swap in the last ${Math.round(s.simWindowSecs / day)} days`;
  console.log('\nWhat the oracle would write on chain:');
  console.log(`  last SIM swap:    ${s.simSwapAt ? when(s.simSwapAt) : 'none reported'}`);
  console.log(`  operator vouches: ${window}`);
  console.log(`  last device swap: ${s.deviceSwapAt ? when(s.deviceSwapAt) : 'none reported'}`);
  console.log(`  checked at:       ${new Date(s.checkedAt * 1000).toISOString()}`);
  console.log('\nRingfence holds large payments for 72 hours after a SIM swap and 24 hours after a device swap.');
} finally {
  await stopMock();
}
