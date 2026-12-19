// Prepares the web app's settings for the live demo on Vercel.
//
//   npm run live:env -- https://<your-oracle>.onrender.com
//
// Creates (once) a testnet-only fee payer just for the live site, checks that
// the live oracle answers with the right key, and writes .live/vercel.env
// (git-ignored) to paste into Vercel. The fee payer's key ends up in the public
// app, so it must never hold anything but testnet XLM.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const FEE_PAYER = process.env.LIVE_FEE_PAYER_KEY ?? 'ringfence-live-fee-payer';
const ORACLE_KEY = process.env.ORACLE_KEY ?? 'ringfence-oracle';

const fail = (message) => {
  console.error(message);
  process.exit(1);
};

const oracleUrl = (process.argv[2] ?? '').trim().replace(/\/+$/, '');
if (!/^https:\/\/[^\s/]+/.test(oracleUrl)) {
  fail('Usage: npm run live:env -- https://<your-oracle>.onrender.com\nUse the https address Render shows for the oracle.');
}

const readEnv = (file) => (existsSync(join(root, file)) ? parseEnv(readFileSync(join(root, file), 'utf8')) : null);
const local = readEnv('app/.env');
if (!local?.VITE_REGISTRY_ID || !local?.VITE_POLICY_ID) fail('app/.env has no contract IDs yet. Run "npm run deploy:testnet" first.');
const defaults = readEnv('app/.env.example') ?? {};

const stellar = (...args) => execFileSync('stellar', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
try {
  stellar('--version');
} catch {
  fail("Missing 'stellar' CLI. See README, How to run.");
}

// 1. A separate fee payer for the live site, so the local one stays private.
let created = false;
try {
  stellar('keys', 'address', FEE_PAYER);
} catch {
  execFileSync('stellar', ['keys', 'generate', FEE_PAYER, '--network', 'testnet', '--fund'], { stdio: 'inherit' });
  created = true;
}
const feePayer = stellar('keys', 'address', FEE_PAYER);
let secret;
try {
  secret = stellar('keys', 'secret', FEE_PAYER); // newer CLIs
} catch {
  secret = stellar('keys', 'show', FEE_PAYER); // older CLIs
}

// 2. Is the live oracle up, and does it sign with the key the registry accepts?
let expectedOracle = null;
try {
  expectedOracle = stellar('keys', 'address', ORACLE_KEY);
} catch {
  // No local oracle identity: skip the key comparison.
}
let health = null;
try {
  console.log(`Checking ${oracleUrl}/health (a sleeping free server can take a minute to wake up)...`);
  const res = await fetch(`${oracleUrl}/health`, { signal: AbortSignal.timeout(90_000) });
  health = res.ok ? await res.json() : null;
  if (!health) console.warn(`The oracle answered ${res.status}. Check the Render logs.`);
} catch (err) {
  console.warn(`Couldn't reach the oracle yet: ${err instanceof Error ? err.message : err}`);
}
if (health) {
  console.log(`Oracle is up: carrier ${health.carrier}, registry ${health.registry}, oracle ${health.oracle}`);
  if (health.registry && health.registry !== local.VITE_REGISTRY_ID) {
    console.warn(`Warning: the live oracle reports to registry ${health.registry}, but app/.env uses ${local.VITE_REGISTRY_ID}.`);
  }
  if (expectedOracle && health.oracle && health.oracle !== expectedOracle) {
    console.warn(`Warning: the live oracle signs as ${health.oracle}, but the registry only accepts ${expectedOracle}.`);
    console.warn('Set ORACLE_SECRET on Render to the value in oracle/.env.');
  }
}

// 3. The app's settings: what differs from its built-in testnet defaults, plus the live values.
const vars = {};
for (const [key, value] of Object.entries(local)) {
  if (!key.startsWith('VITE_') || !value) continue;
  if (['VITE_ORACLE_URL', 'VITE_DEPLOYER_SECRET', 'VITE_RELAYER_URL'].includes(key)) continue;
  if (defaults[key] === value) continue;
  vars[key] = value;
}
vars.VITE_ORACLE_URL = oracleUrl;
vars.VITE_DEPLOYER_SECRET = secret;

const line = ([key, value]) => `${key}=${/[\s#;"']/.test(value) ? JSON.stringify(value) : value}`;
mkdirSync(join(root, '.live'), { recursive: true });
writeFileSync(join(root, '.live/vercel.env'), `${Object.entries(vars).map(line).join('\n')}\n`, { mode: 0o600 });

console.log(`\n${created ? 'Created and funded' : 'Using'} the live fee payer ${feePayer} (testnet only).`);
console.log(`Wrote .live/vercel.env with ${Object.keys(vars).join(', ')}.`);
console.log('Paste its contents into Vercel under Settings > Environment Variables. The folder is git-ignored.');
