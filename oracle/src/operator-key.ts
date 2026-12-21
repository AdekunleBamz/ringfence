/**
 * Makes the key pair the oracle signs in to operators with, and publishes its
 * public half. CAMARA's security profile has clients sign their token requests
 * (private_key_jwt), so the operator gets your public key and only you hold
 * the private one.
 *
 *   npm run setup:operator-key                  # a new key, or the one you have
 *   npm run setup:operator-key -- --alg RS256   # sign with RS256 instead of PS256
 *   npm run setup:operator-key -- --force       # a new key, which you register again
 *
 * The private key goes to .live/operator-key.pem, which git ignores. The public
 * key goes to oracle/operator-jwks.json, which is safe to publish: commit it and
 * give its URL to the operator (the GSMA sandbox calls it the app's JWK URL).
 * Run it again without --force and it keeps the key, rewrites the public file
 * for the algorithm you ask for, and prints the settings again.
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { clientKey, publicJwk, signingAlg } from './operator-auth.ts';

const root = join(import.meta.dirname, '..', '..');
const keyFile = join(root, '.live', 'operator-key.pem');
const jwksFile = join(root, 'oracle', 'operator-jwks.json');
const args = process.argv.slice(2);
const flag = args.indexOf('--alg');
// PS256 by default: it's what the GSMA sandbox's own examples sign with, and RS256 is one flag away.
const wanted = (flag >= 0 ? args[flag + 1] : args.find((a) => a.startsWith('--alg='))?.slice(6)) || 'PS256';

let key: KeyObject;
let made: boolean;
if (existsSync(keyFile) && !args.includes('--force')) {
  key = clientKey(readFileSync(keyFile, 'utf8'));
  made = false;
} else {
  key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, key.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  made = true;
}

let alg;
try {
  alg = signingAlg(key, wanted);
} catch (err) {
  console.error(`--alg ${wanted}: ${(err as Error).message}`);
  process.exit(1);
}
const jwk = publicJwk(key, alg);
writeFileSync(jwksFile, `${JSON.stringify({ keys: [jwk] }, null, 2)}\n`);

let url = 'its raw URL on GitHub';
try {
  const origin = execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: root, encoding: 'utf8' }).trim();
  const repo = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(origin);
  if (repo) url = `https://raw.githubusercontent.com/${repo[1]}/${repo[2]}/main/oracle/operator-jwks.json`;
} catch {
  // Not a git checkout: say where it goes in words.
}

const published = relative(root, jwksFile);
console.log(`${made ? 'New key' : 'Your existing key'} for signing in to operators, signing with ${alg}
  private key   ${keyFile}   (stays on this machine; git ignores .live/)
  public key    ${published}   (safe to publish)
  key ID        ${jwk.kid}
${made ? '' : '  (run with --force for a new key)\n'}
Next:
1. Commit and push ${published}. It will be online at
   ${url}
2. Give that URL to the operator. In the GSMA sandbox, edit your app and paste it as the JWK URL.
3. Add these to oracle/.env, with the client ID and token URL the operator gives you:
   CAMARA_CLIENT_KEY_FILE=${keyFile}
   CAMARA_CLIENT_KEY_ID=${jwk.kid}
   CAMARA_CLIENT_KEY_ALG=${alg}`);
