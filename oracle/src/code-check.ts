/**
 * Has a link code texted to one number, then checks it the way the oracle
 * does, and prints every request and answer. Nothing goes on chain and
 * nothing is stored. It uses the oracle's settings from oracle/.env or the
 * shell: LINK_CODES=twilio-verify sends through Twilio Verify, otherwise the
 * operator's One Time Password SMS API (CARRIER_MODE and CAMARA_*). In mock
 * mode it starts the bundled operator and reads the code from it; otherwise
 * it asks you for the code.
 *
 *   npm run code:check -- +99999991234
 *
 * It tries a wrong code first, then yours, then asks the provider about yours
 * once more, to show the three answers the oracle has to read.
 */
import { createInterface } from 'node:readline/promises';
import { CarrierError } from './carrier.ts';
import { loadConfig } from './config.ts';
import { CamaraOtp, CodeRefused, ProviderCodes, type CodeCheck, type CodeProvider } from './link-codes.ts';
import { startMockCamara } from './mock-camara.ts';
import { TokenSource } from './operator-auth.ts';
import { normalizePhone } from './phone.ts';
import { TWILIO_TIMEOUT_MS, TwilioVerify } from './twilio-verify.ts';

try {
  process.loadEnvFile('.env');
} catch {
  // No .env file: rely on the real environment.
}

const arg = process.argv[2];
if (!arg) {
  console.error('Usage: npm run code:check -- <phone number with country code>');
  process.exit(1);
}
const phone = normalizePhone(arg);
// Codes are kept per wallet and number. This stands in for a wallet; nothing is linked.
const account = 'code-check';

// Prints each request and answer. Headers stay out, since they hold the provider's credentials.
const loggingFetch: typeof fetch = async (input, init) => {
  console.log(`→ POST ${String(input)} ${typeof init?.body === 'string' ? init.body : ''}`);
  const started = Date.now();
  const res = await fetch(input, init);
  const text = await res.clone().text();
  console.log(`← ${res.status} after ${((Date.now() - started) / 1000).toFixed(1)} s: ${text.slice(0, 600)}`);
  return res;
};

const MEANING: Record<CodeCheck, string> = {
  right: 'right: the oracle would hand out the hash to link',
  wrong: 'wrong: the app says "That code is wrong", and the code stays for another try',
  expired: 'expired: the app asks for a new code',
  'used-up': 'used up: too many wrong tries, the app asks for a new code',
};

const cfg = loadConfig({ ...process.env, DRY_RUN: '1' });
let stopMock = async () => {};
let provider: CodeProvider;
// Who texts the code, for the printout.
let who: string;
let peek: ((p: string) => string | null) | undefined;
if (cfg.linkCodes.via === 'twilio-verify') {
  const lc = cfg.linkCodes;
  provider = new TwilioVerify({ ...lc, timeoutMs: TWILIO_TIMEOUT_MS, fetch: loggingFetch });
  who = 'Twilio';
  console.log(`Codes: Twilio Verify, service ${lc.serviceSid}`);
} else if (cfg.carrier.mode === 'mock') {
  const mock = await startMockCamara({ port: 0 });
  stopMock = () => mock.close();
  peek = (p) => mock.lastCode(p);
  provider = new CamaraOtp({
    url: `${mock.url}/one-time-password-sms/v1`,
    version: 'v1',
    headers: {},
    timeoutMs: 5_000,
    fetch: loggingFetch,
  });
  who = 'the operator';
  console.log('Operator: the bundled mock (set CARRIER_MODE=camara for a real one, or LINK_CODES=twilio-verify)');
} else {
  const c = cfg.carrier;
  // The token request isn't printed: it carries the client's credentials.
  const token = c.token ? new TokenSource(c.token) : null;
  const url = `${c.baseUrl}${c.otpPath}`;
  provider = new CamaraOtp({
    url,
    version: c.otpVersion,
    headers: c.headers,
    token,
    scope: c.scopes.otp,
    timeoutMs: 8_000,
    fetch: loggingFetch,
  });
  who = 'the operator';
  console.log(`Operator: One Time Password SMS ${c.otpVersion} at ${url}${token ? ` (tokens from ${token.url})` : ''}`);
}

// Keeps the provider's id for the code, for step 4.
let codeId = '';
const codes = new ProviderCodes(
  {
    send: async (p) => (codeId = await provider.send(p)),
    validate: (id, p, code) => provider.validate(id, p, code),
  },
  { peek },
);

try {
  console.log(`\n1. Ask ${who} to text a code`);
  await codes.send(account, phone);
  let code = peek?.(phone) ?? '';
  if (code) {
    console.log(`   The bundled operator's "text" says ${code}`);
  } else {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    code = (await rl.question('   Type the code from the text: ')).replace(/[^A-Za-z0-9]/g, '');
    rl.close();
  }

  // A typo of the real code, so it's surely wrong.
  const last = code.at(-1) ?? '0';
  const typo = code.slice(0, -1) + (/\d/.test(last) ? String((Number(last) + 1) % 10) : last === 'A' ? 'B' : 'A');
  console.log(`\n2. A wrong code first (${typo}), as a typo would be`);
  const typoResult = await codes.check(account, phone, typo);
  // A real operator says INVALID_OTP here, and Twilio says "pending". Some sandboxes answer every code with 204.
  const takesAnything = typoResult === 'right';
  if (takesAnything) {
    console.log(`   → ${who} accepted a wrong code, so it doesn't really check codes`);
    console.log(
      '\n3. Skipped: the oracle now holds the typo as the accepted code, so trying the real one shows nothing new',
    );
  } else {
    console.log(`   → ${MEANING[typoResult]}`);
    console.log(`\n3. Now the code itself (${code})`);
    console.log(`   → ${MEANING[await codes.check(account, phone, code)]}`);
  }

  console.log(`\n4. The same code once more, straight to ${who}`);
  if (codeId) {
    const again = await provider.validate(codeId, phone, code);
    const spent = again === 'right' ? `${who} accepted it twice` : 'a code only validates once';
    console.log(`   → ${again}: ${spent}. The oracle's second confirm uses its own keyed hash instead.`);
  }
} catch (err) {
  const Who = who[0].toUpperCase() + who.slice(1);
  if (err instanceof CodeRefused) console.log(`\n${Who} won't text this number: ${err.code}. ${err.message}`);
  else if (err instanceof CarrierError)
    console.log(`\n${Who} couldn't help: ${err.code} (${err.status}). ${err.message}`);
  else throw err;
  process.exitCode = 1;
} finally {
  await stopMock();
}
