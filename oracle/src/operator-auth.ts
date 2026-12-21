import {
  constants,
  createHash,
  createPrivateKey,
  createPublicKey,
  randomUUID,
  sign,
  type KeyObject,
} from 'node:crypto';
import { CarrierError, unreachable } from './carrier.ts';

/** What the oracle signs its client assertions with. */
export type SigningAlg = 'RS256' | 'PS256' | 'ES256';

/** How the oracle proves who it is to the operator's token endpoint. */
export type ClientAuth =
  | { method: 'private_key_jwt'; key: KeyObject; keyId: string | null; alg?: SigningAlg }
  | { method: 'client_secret_basic' | 'client_secret_post'; secret: string };

export type TokenSettings = { url: string; clientId: string; auth: ClientAuth };

const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';

/**
 * Two-legged access tokens (the OAuth 2.0 client credentials grant). One Time
 * Password SMS v2 only takes this kind, and sandboxes hand them out for SIM
 * Swap too. CAMARA's security profile has clients authenticate with
 * private_key_jwt; the client-secret methods are there for sandboxes that use
 * them. Tokens are kept per scope and fetched again shortly before they
 * expire, or when an API answers 401 (see `drop`).
 */
export class TokenSource {
  readonly #s: TokenSettings;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  readonly #timeoutMs: number;
  #cache = new Map<string, { token: string; renewAt: number }>();
  #inFlight = new Map<string, Promise<string>>();

  constructor(settings: TokenSettings, opts: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.#s = settings;
    this.#fetch = opts.fetch ?? fetch;
    this.#now = opts.now ?? (() => Math.floor(Date.now() / 1000));
    this.#timeoutMs = opts.timeoutMs ?? 8_000;
  }

  get url(): string {
    return this.#s.url;
  }

  get method(): ClientAuth['method'] {
    return this.#s.auth.method;
  }

  /** A bearer token for this scope. Calls that arrive together share one request. */
  async get(scope: string): Promise<string> {
    const hit = this.#cache.get(scope);
    if (hit && hit.renewAt > this.#now()) return hit.token;
    let request = this.#inFlight.get(scope);
    if (!request) {
      request = this.#request(scope).finally(() => this.#inFlight.delete(scope));
      this.#inFlight.set(scope, request);
    }
    return request;
  }

  /** Forgets the token for this scope, e.g. after an API refused it with 401. */
  drop(scope: string): void {
    this.#cache.delete(scope);
  }

  async #request(scope: string): Promise<string> {
    const now = this.#now();
    const { clientId, auth, url } = this.#s;
    // CAMARA makes scope required for the client credentials grant.
    const form = new URLSearchParams({ grant_type: 'client_credentials', scope });
    const headers: Record<string, string> = {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    };
    if (auth.method === 'private_key_jwt') {
      form.set('client_assertion_type', JWT_BEARER);
      form.set(
        'client_assertion',
        clientAssertion(clientId, url, auth.key, auth.keyId, signingAlg(auth.key, auth.alg), now),
      );
    } else if (auth.method === 'client_secret_basic') {
      const pair = `${encodeURIComponent(clientId)}:${encodeURIComponent(auth.secret)}`;
      headers.authorization = `Basic ${Buffer.from(pair).toString('base64')}`;
    } else {
      form.set('client_id', clientId);
      form.set('client_secret', auth.secret);
    }

    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: 'POST',
        headers,
        body: form.toString(),
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      throw new CarrierError(
        503,
        'UNAVAILABLE',
        `Token endpoint ${url} unreachable: ${unreachable(err, this.#timeoutMs)}`,
      );
    }
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      // OAuth errors look like {"error":"invalid_client"}. Never echo what was sent: it holds the credentials.
      const why = typeof json.error === 'string' ? ` ${json.error}` : '';
      throw new CarrierError(
        res.status,
        'TOKEN_REFUSED',
        `Token endpoint ${url} answered ${res.status}${why} for scope "${scope}" (${auth.method})`,
      );
    }
    const token = typeof json.access_token === 'string' ? json.access_token : '';
    const type = typeof json.token_type === 'string' ? json.token_type.toLowerCase() : 'bearer';
    if (!token || type !== 'bearer') {
      throw new CarrierError(502, 'BAD_RESPONSE', `Token endpoint ${url} sent no bearer token`);
    }
    const given = Number(json.expires_in);
    const ttl = Number.isFinite(given) && given > 0 ? given : 300;
    // Renew a little early, so a token never runs out between fetching and using it.
    this.#cache.set(scope, { token, renewAt: now + Math.max(ttl - 30, Math.ceil(ttl / 2)) });
    return token;
  }
}

/**
 * The private_key_jwt client assertion (RFC 7523). CAMARA lets it live up to
 * 300 seconds and wants the token endpoint's full URL as its audience. Here it
 * lives 60 seconds, since some sign-in servers, Keycloak among them, turn away
 * assertions that don't arrive soon after they were made.
 */
function clientAssertion(
  clientId: string,
  audience: string,
  key: KeyObject,
  keyId: string | null,
  alg: SigningAlg,
  now: number,
): string {
  const header = keyId ? { alg, typ: 'JWT', kid: keyId } : { alg, typ: 'JWT' };
  const claims = { iss: clientId, sub: clientId, aud: audience, jti: randomUUID(), iat: now, exp: now + 60 };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(claims))}`;
  const signature = sign('sha256', Buffer.from(input), signer(key, alg));
  return `${input}.${b64url(signature)}`;
}

/** How Node signs (or checks) each JWS algorithm. PS256 is RSA-PSS with SHA-256 and a 32-byte salt. */
export function signer(key: KeyObject, alg: SigningAlg) {
  if (alg === 'ES256') return { key, dsaEncoding: 'ieee-p1363' as const };
  if (alg === 'PS256')
    return { key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST };
  return key;
}

/**
 * The algorithm to sign with: ES256 for an EC key, and for an RSA key RS256
 * unless PS256 is asked for. Some operators only take one of the two, as the
 * GSMA sandbox's own examples sign with PS256.
 */
export function signingAlg(key: KeyObject, wanted?: string | null): SigningAlg {
  const ec = key.asymmetricKeyType === 'ec';
  const alg = wanted || (ec ? 'ES256' : 'RS256');
  if (ec ? alg === 'ES256' : alg === 'RS256' || alg === 'PS256') return alg as SigningAlg;
  throw new Error(`${alg} doesn't work with ${ec ? 'an EC key: use ES256' : 'an RSA key: use RS256 or PS256'}`);
}

/** Reads the private key private_key_jwt signs with: RSA of 2048 bits or more (RS256), or EC on P-256 (ES256). */
export function clientKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('CAMARA_CLIENT_KEY is not a PEM private key');
  }
  const details = key.asymmetricKeyDetails;
  if (key.asymmetricKeyType === 'rsa' && (details?.modulusLength ?? 0) >= 2048) return key;
  if (key.asymmetricKeyType === 'ec' && details?.namedCurve === 'prime256v1') return key;
  throw new Error('CAMARA_CLIENT_KEY must be an RSA key of 2048 bits or more, or an EC key on P-256');
}

/**
 * The public half of the client's key, as one entry of the JSON Web Key Set an
 * operator fetches from your JWK URL to check the oracle's assertions.
 */
export function publicJwk(key: KeyObject, alg?: SigningAlg): Record<string, string> {
  const exported = (key.type === 'private' ? createPublicKey(key) : key).export({ format: 'jwk' });
  const members = keyMembers(Object.fromEntries(Object.entries(exported).map(([k, v]) => [k, String(v)])));
  // The kid only depends on the key, so switching algorithm keeps it.
  return { ...members, kid: jwkThumbprint(members), use: 'sig', alg: signingAlg(key, alg) };
}

/** RFC 7638 thumbprint: a key ID anyone can work out from the public key itself. */
export function jwkThumbprint(jwk: Record<string, string>): string {
  return createHash('sha256')
    .update(JSON.stringify(keyMembers(jwk)))
    .digest('base64url');
}

/** The members that define a key, in the order RFC 7638 hashes them. */
function keyMembers(jwk: Record<string, string>): Record<string, string> {
  return jwk.kty === 'EC' ? { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y } : { e: jwk.e, kty: jwk.kty, n: jwk.n };
}

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
