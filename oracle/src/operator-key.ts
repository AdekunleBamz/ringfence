/**
 * Makes the key pair the oracle signs in to operators with. CAMARA's security
 * profile has clients sign their token requests (private_key_jwt), so the
 * operator gets your public key and only you hold the private one.
 *
 *   npm run setup:operator-key              # once
 *   npm run setup:operator-key -- --force   # a new key, which you register again
 *
 * The private key goes to .live/operator-key.pem, which git ignores. The public
 * key goes to oracle/operator-jwks.json, which is safe to publish: commit it and
 * give its URL to the operator (the GSMA sandbox calls it the app's JWK URL).
 */
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { publicJwk } from './operator-auth.ts';

const root = join(import.meta.dirname, '..', '..');
const keyFile = join(root, '.live', 'operator-key.pem');
const jwksFile = join(root, 'oracle', 'operator-jwks.json');

if (existsSync(keyFile) && !process.argv.includes('--force')) {
  console.error(`There's already a key at ${keyFile}, and an operator may have its public half.`);
  console.error('To replace it, run "npm run setup:operator-key -- --force", then register the new public key.');
  process.exit(1);
}

// RS256, since every OpenID provider has to support it.
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
mkdirSync(dirname(keyFile), { recursive: true });
writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
const jwk = publicJwk(publicKey);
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
console.log(`New RS256 key for signing in to operators
  private key   ${keyFile}   (stays on this machine; git ignores .live/)
  public key    ${published}   (safe to publish)
  key ID        ${jwk.kid}

Next:
1. Commit and push ${published}. It will be online at
   ${url}
2. Give that URL to the operator. In the GSMA sandbox, edit your app and paste it as the JWK URL.
3. Add these to oracle/.env, with the client ID and token URL the operator gives you:
   CAMARA_CLIENT_KEY_FILE=${keyFile}
   CAMARA_CLIENT_KEY_ID=${jwk.kid}`);
