import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { CamaraCarrier, CarrierError } from '../src/carrier.ts';
import { CodeRefused, OperatorCodes, type OtpVersion } from '../src/link-codes.ts';
import { startMockCamara, type MockCamara } from '../src/mock-camara.ts';
import { clientKey, jwkThumbprint, publicJwk, signingAlg, TokenSource } from '../src/operator-auth.ts';
import { camara, scripted, type Reply } from './scripted-operator.ts';

const ACCOUNT = `C${'A'.repeat(55)}`;
const PHONE = '+447700900777';

const SENT = { status: 200, body: { authenticationId: 'a1b2c3d4-0000-4000-8000-000000000001' } };
const ACCEPTED = { status: 204 };
// What Telefónica's sandbox gateway answers for an API it doesn't offer: an error page, no CAMARA code.
const NO_SUCH_ROUTE = { status: 404, body: { statusCode: 404, error: 'Not Found', message: 'Not Found' } };

function codesFor(op: ReturnType<typeof scripted>, version: OtpVersion = 'v1', timeoutMs = 2_000) {
  return new OperatorCodes({
    url: 'https://operator.example/one-time-password-sms/v1',
    version,
    headers: {},
    timeoutMs,
    fetch: op.fetch,
  });
}

const isCarrierError = (status: number) => (err: unknown) => err instanceof CarrierError && err.status === status;

describe('link codes: what each operator answer means', () => {
  it('sends only what the spec declares, with an x-correlator, and keeps the right code for the second confirm', async () => {
    const op = scripted(SENT, camara(400, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP'), ACCEPTED);
    const codes = codesFor(op);
    assert.deepEqual(await codes.send(ACCOUNT, PHONE), {});
    assert.deepEqual(Object.keys(op.asked[0].body).sort(), ['message', 'phoneNumber']);
    assert.match(String(op.asked[0].body.message), /\{\{code\}\}/);
    assert.ok(String(op.asked[0].body.message).length <= 160);
    assert.match(op.asked[0].headers['x-correlator'], /^[0-9a-f-]{36}$/);

    assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'wrong');
    assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'wrong', 'the second confirm still checks the code');
    assert.equal(op.asked.length, 3, 'the second confirm never asks the operator');
  });

  it('drops a code the operator says expired, burned, or no longer knows', async () => {
    const answers = [
      [camara(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_EXPIRED'), 'expired'],
      [camara(400, 'ONE_TIME_PASSWORD_SMS.VERIFICATION_FAILED'), 'used-up'],
      [camara(404, 'NOT_FOUND'), 'expired'],
    ] as const;
    for (const [answer, meaning] of answers) {
      const op = scripted(SENT, answer);
      const codes = codesFor(op);
      await codes.send(ACCOUNT, PHONE);
      assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), meaning, answer.body.code);
      assert.equal(await codes.check(ACCOUNT, PHONE, '123456'), 'expired', 'nothing left to check');
      assert.equal(op.asked.length, 2);
    }
  });

  it('reads a code the operator calls malformed or out of range as a wrong code, which can be typed again', async () => {
    for (const answer of [camara(400, 'INVALID_ARGUMENT'), camara(400, 'OUT_OF_RANGE')]) {
      const op = scripted(SENT, answer, ACCEPTED);
      const codes = codesFor(op);
      await codes.send(ACCOUNT, PHONE);
      assert.equal(await codes.check(ACCOUNT, PHONE, 'ABCD'), 'wrong', answer.body.code);
      assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right');
    }
  });

  it('never calls an outage a wrong code, and keeps the code so the same one works after', async () => {
    const outages: Array<[Reply, number]> = [
      [camara(401, 'UNAUTHENTICATED'), 401],
      [camara(403, 'PERMISSION_DENIED'), 403],
      [NO_SUCH_ROUTE, 404],
      [{ ...camara(429, 'TOO_MANY_REQUESTS'), headers: { 'retry-after': '30' } }, 429],
      [camara(500, 'INTERNAL'), 500],
      [{ status: 503, body: '<html>upstream down</html>' }, 503],
      ['hang', 503],
    ];
    for (const [answer, status] of outages) {
      const op = scripted(SENT, answer, ACCEPTED);
      const codes = codesFor(op, 'v1', 100);
      await codes.send(ACCOUNT, PHONE);
      await assert.rejects(codes.check(ACCOUNT, PHONE, '654321'), isCarrierError(status), String(status));
      assert.equal(await codes.check(ACCOUNT, PHONE, '654321'), 'right', `the code survives a ${status}`);
    }
    const busy = scripted(SENT, { ...camara(429, 'QUOTA_EXCEEDED'), headers: { 'retry-after': '30' } });
    const codes = codesFor(busy);
    await codes.send(ACCOUNT, PHONE);
    await assert.rejects(codes.check(ACCOUNT, PHONE, '1234'), (err: CarrierError) => err.retryAfterSecs === 30);
  });

  it("tells a number the operator won't text from an operator that is down", async () => {
    const refusals: Array<[Reply, OtpVersion, string]> = [
      [camara(403, 'ONE_TIME_PASSWORD_SMS.MAX_OTP_CODES_EXCEEDED'), 'v1', 'TOO_MANY_CODES'],
      [camara(403, 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_NOT_ALLOWED'), 'v1', 'NUMBER_REFUSED'],
      [camara(403, 'ONE_TIME_PASSWORD_SMS.PHONE_NUMBER_BLOCKED'), 'v2', 'NUMBER_REFUSED'],
      [camara(400, 'INVALID_ARGUMENT'), 'v2', 'NUMBER_REFUSED'],
      [camara(404, 'IDENTIFIER_NOT_FOUND'), 'v2', 'NUMBER_UNKNOWN'],
      // 1.1.x used the generic NOT_FOUND for an unknown number; 2.0.0 renamed it.
      [camara(404, 'NOT_FOUND'), 'v1', 'NUMBER_UNKNOWN'],
    ];
    for (const [answer, version, code] of refusals) {
      await assert.rejects(
        codesFor(scripted(answer), version).send(ACCOUNT, PHONE),
        (err: unknown) => err instanceof CodeRefused && err.code === code,
        code,
      );
    }
    const outages: Array<[Reply, OtpVersion, number]> = [
      [camara(404, 'NOT_FOUND'), 'v2', 404],
      [NO_SUCH_ROUTE, 'v1', 404],
      [camara(401, 'UNAUTHENTICATED'), 'v1', 401],
      [camara(403, 'PERMISSION_DENIED'), 'v1', 403],
      [camara(429, 'TOO_MANY_REQUESTS'), 'v1', 429],
      [camara(429, 'QUOTA_EXCEEDED'), 'v2', 429],
      [camara(500, 'INTERNAL'), 'v1', 500],
      ['hang', 'v1', 503],
    ];
    for (const [answer, version, status] of outages) {
      await assert.rejects(
        codesFor(scripted(answer), version, 100).send(ACCOUNT, PHONE),
        isCarrierError(status),
        `${version} ${status}`,
      );
    }
  });

  it('refuses an authenticationId the version says is malformed', async () => {
    const odd = (authenticationId: string) => ({ status: 200, body: { authenticationId } });
    await assert.rejects(codesFor(scripted(odd('has spaces')), 'v1').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(codesFor(scripted(odd('x'.repeat(37))), 'v1').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(codesFor(scripted(odd('abc_123')), 'v2').send(ACCOUNT, PHONE), isCarrierError(502));
    await assert.rejects(
      codesFor(scripted({ status: 200, body: 'not json' }), 'v1').send(ACCOUNT, PHONE),
      isCarrierError(502),
    );
    assert.deepEqual(await codesFor(scripted(odd('abc_123')), 'v1').send(ACCOUNT, PHONE), {});
  });

  it('drops a code after five wrong tries, even where the operator would allow more', async () => {
    const wrong = camara(400, 'ONE_TIME_PASSWORD_SMS.INVALID_OTP');
    const op = scripted(SENT, wrong, wrong, wrong, wrong, wrong);
    const codes = codesFor(op);
    await codes.send(ACCOUNT, PHONE);
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push(await codes.check(ACCOUNT, PHONE, '000000'));
    assert.deepEqual(seen, ['wrong', 'wrong', 'wrong', 'wrong', 'used-up']);
    assert.equal(await codes.check(ACCOUNT, PHONE, '000000'), 'expired');
    assert.equal(op.asked.length, 6);
  });
});

describe('operator tokens (OAuth 2.0 client credentials)', () => {
  const CLIENT = 'ringfence-test';
  const SECRET = 'not-a-real-secret';
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let clock = 1_900_000_000;
  const now = () => clock;
  let ecOperator: MockCamara;
  let rsaOperator: MockCamara;

  before(async () => {
    ecOperator = await startMockCamara({
      now,
      auth: { clientId: CLIENT, secret: SECRET, publicKey: ec.publicKey, tokenTtlSecs: 120 },
    });
    rsaOperator = await startMockCamara({ now, auth: { clientId: CLIENT, publicKey: rsa.publicKey } });
  });

  after(async () => {
    await ecOperator.close();
    await rsaOperator.close();
  });

  const codesWith = (operator: MockCamara, token: TokenSource, scope?: string) =>
    new OperatorCodes({
      url: `${operator.url}/one-time-password-sms/v1`,
      version: 'v1',
      headers: {},
      token,
      scope,
      timeoutMs: 2_000,
      peek: (p) => operator.lastCode(p),
    });

  it('signs in with private_key_jwt as CAMARA asks, reuses the token, and renews it before it runs out', async () => {
    const token = new TokenSource(
      {
        url: `${ecOperator.url}/oauth/token`,
        clientId: CLIENT,
        auth: { method: 'private_key_jwt', key: ec.privateKey, keyId: 'key-1' },
      },
      { now },
    );
    const codes = codesWith(ecOperator, token);
    const before = ecOperator.tokensIssued();
    const code = (await codes.send(ACCOUNT, PHONE)).devCode ?? '';
    assert.equal(await codes.check(ACCOUNT, PHONE, code), 'right');
    await codes.send(ACCOUNT, PHONE);
    assert.equal(ecOperator.tokensIssued() - before, 1, 'one token for all three calls');
    clock += 100; // The token lasts 120 seconds and is renewed 30 seconds early.
    await codes.send(ACCOUNT, PHONE);
    assert.equal(ecOperator.tokensIssued() - before, 2);

    const rsaToken = new TokenSource(
      {
        url: `${rsaOperator.url}/oauth/token`,
        clientId: CLIENT,
        auth: { method: 'private_key_jwt', key: rsa.privateKey, keyId: null },
      },
      { now },
    );
    assert.deepEqual(Object.keys(await codesWith(rsaOperator, rsaToken).send(ACCOUNT, PHONE)), ['devCode']);
  });

  it('makes assertions that last under 300 seconds and name the token endpoint as their audience', async () => {
    const forms: URLSearchParams[] = [];
    const url = 'https://operator.example/oauth/token';
    const token = new TokenSource(
      { url, clientId: CLIENT, auth: { method: 'private_key_jwt', key: ec.privateKey, keyId: 'key-1' } },
      {
        now,
        fetch: async (_input, init) => {
          forms.push(new URLSearchParams(String(init?.body)));
          return Response.json({ access_token: 't', token_type: 'Bearer', expires_in: 60 });
        },
      },
    );
    assert.equal(await token.get('one-time-password-sms:send-validate'), 't');
    const form = forms[0];
    assert.equal(form.get('grant_type'), 'client_credentials');
    assert.equal(form.get('scope'), 'one-time-password-sms:send-validate');
    assert.equal(form.get('client_assertion_type'), 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    assert.equal(form.get('client_secret'), null);
    const [header, claims] = (form.get('client_assertion') ?? '')
      .split('.')
      .slice(0, 2)
      .map((part) => JSON.parse(Buffer.from(part, 'base64url').toString()));
    assert.deepEqual(header, { alg: 'ES256', typ: 'JWT', kid: 'key-1' });
    assert.equal(claims.iss, CLIENT);
    assert.equal(claims.sub, CLIENT);
    assert.equal(claims.aud, url);
    assert.equal(claims.exp - claims.iat, 60, "well under CAMARA's 300 s cap, for servers that want fresh assertions");
    assert.match(claims.jti, /^[0-9a-f-]{36}$/);
  });

  it('signs in with a client secret too, in the Basic header or the form, for sandboxes that use one', async () => {
    for (const method of ['client_secret_basic', 'client_secret_post'] as const) {
      const token = new TokenSource(
        { url: `${ecOperator.url}/oauth/token`, clientId: CLIENT, auth: { method, secret: SECRET } },
        { now },
      );
      const carrier = new CamaraCarrier({
        baseUrl: ecOperator.url,
        simSwapPath: '/sim-swap/v1',
        deviceSwapPath: '/device-swap/v1',
        headers: {},
        token,
        scopes: { simSwap: 'sim-swap:retrieve-date', deviceSwap: 'device-swap:retrieve-date' },
        timeoutMs: 2_000,
      });
      const signals = await carrier.signals(PHONE);
      assert.equal(signals.simSwapAt, 0, method);
      assert.ok(signals.simWindowSecs > 0, method);
    }
  });

  it('gets a new token once when the operator turns the old one down', async () => {
    const token = new TokenSource(
      {
        url: `${ecOperator.url}/oauth/token`,
        clientId: CLIENT,
        auth: { method: 'client_secret_basic', secret: SECRET },
      },
      { now },
    );
    const codes = codesWith(ecOperator, token);
    const code = (await codes.send(ACCOUNT, PHONE)).devCode ?? '';
    const before = ecOperator.tokensIssued();
    ecOperator.revokeTokens();
    assert.equal(await codes.check(ACCOUNT, PHONE, code), 'right');
    assert.equal(ecOperator.tokensIssued() - before, 1);
  });

  it("treats a refused sign-in or a missing scope as the operator's trouble, and never echoes the secret", async () => {
    const wrongSecret = new TokenSource(
      {
        url: `${ecOperator.url}/oauth/token`,
        clientId: CLIENT,
        auth: { method: 'client_secret_post', secret: 'guess' },
      },
      { now },
    );
    await assert.rejects(codesWith(ecOperator, wrongSecret).send(ACCOUNT, PHONE), (err: CarrierError) => {
      assert.equal(err.code, 'TOKEN_REFUSED');
      assert.equal(err.status, 401);
      assert.doesNotMatch(err.message, /guess/);
      return true;
    });
    const right = new TokenSource(
      {
        url: `${ecOperator.url}/oauth/token`,
        clientId: CLIENT,
        auth: { method: 'client_secret_post', secret: SECRET },
      },
      { now },
    );
    await assert.rejects(
      codesWith(ecOperator, right, 'sim-swap:retrieve-date').send(ACCOUNT, PHONE),
      isCarrierError(403),
    );
  });

  it('publishes the public key in a form the operator can check sign-ins with', async () => {
    // RFC 7638's own example key, and the thumbprint the RFC gives for it.
    const n =
      '0vx7agoebGcQSuuPiLJXZptN9nndrQmbXEps2aiAFbWhM78LhWx4cbbfAAtVT86zwu1RK7aPFFxuhDR1L6tSoc_BJECPebWKRXjBZCiFV4n3oknjhMstn64tZ_2W-5JsGY4Hc5n9yBXArwl93lqt7_RN5w6Cf0h4QyQ5v-65YGjQR0_FDW2QvzqY368QQMicAtaSqzs8KJZgnYb9c7d0zgdAZHzu6qMQvRL5hajrn1n91CbOpbISD08qNLyrdkt-bFTWhAI4vMQFh6WeZu0fM4lFd2NcRwr3XPksINHaQ-G_xBniIqbw0Ls1jF44-csFCur-kEgU8awapJzKnqDKgw';
    assert.equal(
      jwkThumbprint({ kty: 'RSA', e: 'AQAB', n, alg: 'RS256' }),
      'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs',
    );

    const jwk = publicJwk(rsa.privateKey);
    assert.deepEqual(Object.keys(jwk).sort(), ['alg', 'e', 'kid', 'kty', 'n', 'use']);
    assert.deepEqual([jwk.alg, jwk.use, jwk.kid], ['RS256', 'sig', jwkThumbprint(jwk)]);
    assert.equal(publicJwk(ec.publicKey).alg, 'ES256');

    // An operator that only has the published entry can check the oracle's sign-in.
    const operator = await startMockCamara({
      now,
      auth: { clientId: CLIENT, publicKey: createPublicKey({ key: jwk, format: 'jwk' }) },
    });
    try {
      const token = new TokenSource(
        {
          url: `${operator.url}/oauth/token`,
          clientId: CLIENT,
          auth: { method: 'private_key_jwt', key: rsa.privateKey, keyId: jwk.kid },
        },
        { now },
      );
      assert.ok(await token.get('one-time-password-sms:send-validate'));
    } finally {
      await operator.close();
    }
  });

  it('signs with PS256 when asked, which an operator that only takes PS256 needs', async () => {
    const strict = await startMockCamara({ now, auth: { clientId: CLIENT, publicKey: rsa.publicKey, alg: 'PS256' } });
    const sign = (alg: 'RS256' | 'PS256') =>
      new TokenSource(
        {
          url: `${strict.url}/oauth/token`,
          clientId: CLIENT,
          auth: { method: 'private_key_jwt', key: rsa.privateKey, keyId: 'k', alg },
        },
        { now },
      ).get('sim-swap:retrieve-date');
    try {
      await assert.rejects(sign('RS256'), (err: CarrierError) => err.code === 'TOKEN_REFUSED' && err.status === 401);
      assert.ok(await sign('PS256'));
    } finally {
      await strict.close();
    }
    // Same key, same kid: only the algorithm the operator is told about changes.
    assert.equal(publicJwk(rsa.privateKey, 'PS256').alg, 'PS256');
    assert.equal(publicJwk(rsa.privateKey, 'PS256').kid, publicJwk(rsa.privateKey).kid);
  });

  it("picks an algorithm the key can sign with, and refuses one it can't", () => {
    assert.equal(signingAlg(rsa.privateKey), 'RS256');
    assert.equal(signingAlg(rsa.privateKey, 'PS256'), 'PS256');
    assert.equal(signingAlg(ec.privateKey), 'ES256');
    assert.throws(() => signingAlg(ec.privateKey, 'PS256'), /EC key: use ES256/);
    assert.throws(() => signingAlg(rsa.privateKey, 'ES256'), /RSA key: use RS256 or PS256/);
    assert.throws(() => signingAlg(rsa.privateKey, 'HS256'), /RS256 or PS256/);
  });

  it('only takes RSA keys of 2048 bits or more, or EC keys on P-256', () => {
    const pem = (key: KeyObject) => key.export({ type: 'pkcs8', format: 'pem' }).toString();
    assert.equal(clientKey(pem(ec.privateKey)).asymmetricKeyType, 'ec');
    assert.equal(clientKey(pem(rsa.privateKey)).asymmetricKeyType, 'rsa');
    assert.throws(() => clientKey(pem(generateKeyPairSync('ec', { namedCurve: 'P-384' }).privateKey)), /P-256/);
    assert.throws(() => clientKey(pem(generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey)), /2048/);
    assert.throws(() => clientKey('not a key'), /PEM/);
  });
});
