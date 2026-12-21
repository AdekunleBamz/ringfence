/**
 * Has the operator text a link code to one number, then checks it the way the
 * oracle does, and prints every request and answer. Nothing goes on chain and
 * nothing is stored. It uses the oracle's carrier settings (CARRIER_MODE and
 * CAMARA_* from oracle/.env or the shell). In mock mode it starts the bundled
 * operator and reads the code from it; otherwise it asks you for the code.
 *
 *   npm run code:check -- +99999991234
 *
 * It tries a wrong code first, then yours, then asks the operator about yours
 * once more, to show the three answers the oracle has to read.
 */
import { createInterface } from 'node:readline/promises';
import { CarrierError, operatorPost } from './carrier.ts';
import { loadConfig } from './config.ts';
import { CodeRefused, OperatorCodes, type CodeCheck } from './link-codes.ts';
import { startMockCamara } from './mock-camara.ts';
import { TokenSource } from './operator-auth.ts';
import { normalizePhone } from './phone.ts';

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

let authenticationId = '';
// Prints each request and answer. Headers stay out, since they hold the provider's credentials.
const loggingFetch: typeof fetch = async (input, init) => {
  console.log(`→ POST ${String(input)} ${typeof init?.body === 'string' ? init.body : ''}`);
  const res = await fetch(input, init);
  const text = await res.clone().text();
  console.log(`← ${res.status} ${text.slice(0, 600)}`);
  const id = /"authenticationId"\s*:\s*"([^"]+)"/.exec(text)?.[1];
  if (id && String(input).endsWith('/send-code')) authenticationId = id;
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
let codes: OperatorCodes;
let url: string;
let request: Parameters<typeof operatorPost>[2];
let peek: ((p: string) => string | null) | null = null;
if (cfg.carrier.mode === 'mock') {
  const mock = await startMockCamara({ port: 0 });
  stopMock = () => mock.close();
  url = `${mock.url}/one-time-password-sms/v1`;
  peek = (p) => mock.lastCode(p);
  request = { headers: {}, timeoutMs: 5_000, fetch: loggingFetch };
  codes = new OperatorCodes({ url, version: 'v1', ...request });
  console.log('Operator: the bundled mock (set CARRIER_MODE=camara for a real one)');
} else {
  const c = cfg.carrier;
  // The token request isn't printed: it carries the client's credentials.
  const token = c.token ? new TokenSource(c.token) : null;
  url = `${c.baseUrl}${c.otpPath}`;
  request = { headers: c.headers, token, scope: c.scopes.otp, timeoutMs: 8_000, fetch: loggingFetch };
  codes = new OperatorCodes({ url, version: c.otpVersion, ...request });
  console.log(`Operator: One Time Password SMS ${c.otpVersion} at ${url}${token ? ` (tokens from ${token.url})` : ''}`);
}

try {
  console.log('\n1. Ask the operator to text a code');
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
  // A real operator says INVALID_OTP here. Some sandboxes answer every code with 204.
  const takesAnything = typoResult === 'right';
  if (takesAnything) {
    console.log(
      "   → the operator accepted a wrong code, so it doesn't really check codes (a real one says INVALID_OTP)",
    );
    console.log(
      '\n3. Skipped: the oracle now holds the typo as the accepted code, so trying the real one shows nothing new',
    );
  } else {
    console.log(`   → ${MEANING[typoResult]}`);
    console.log(`\n3. Now the code itself (${code})`);
    console.log(`   → ${MEANING[await codes.check(account, phone, code)]}`);
  }

  console.log('\n4. The same code once more, straight to the operator');
  if (authenticationId) {
    const again = await operatorPost(`${url}/validate-code`, { authenticationId, code }, request);
    const answer = `${again.status}${again.code ? ` ${again.code}` : ''}`;
    const spent = again.ok ? 'the operator accepted it twice' : 'an operator code only validates once';
    console.log(`   → ${answer}: ${spent}. The oracle's second confirm uses its own keyed hash instead.`);
  }
} catch (err) {
  if (err instanceof CodeRefused) console.log(`\nThe operator won't text this number: ${err.code}. ${err.message}`);
  else if (err instanceof CarrierError)
    console.log(`\nThe operator couldn't help: ${err.code} (${err.status}). ${err.message}`);
  else throw err;
  process.exitCode = 1;
} finally {
  await stopMock();
}
