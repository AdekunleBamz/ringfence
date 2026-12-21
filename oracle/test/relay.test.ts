import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { CamaraCarrier } from '../src/carrier.ts';
import { OtpBook } from '../src/otp.ts';
import { RateLimiter } from '../src/rate-limit.ts';
import { MemoryRegistry } from '../src/registry.ts';
import {
  RelayError,
  checkSubmission,
  parseSubmission,
  type AuthEntryView,
  type HostFunctionView,
  type RuleDeps,
  type ScAddressView,
  type ScValView,
} from '../src/relay-rules.ts';
import { createOracleServer, type FeeRelayLike } from '../src/server.ts';
import { LinkStore } from '../src/store.ts';

// Stand-ins shaped like @stellar/stellar-sdk 17's XDR objects (fields as properties).
const WASM = 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
type Addr = ScAddressView & { id: string };
const contract = (id: string): Addr => ({ type: 'scAddressTypeContract', id });
const account = (id: string): Addr => ({ type: 'scAddressTypeAccount', id });
const bytes = (b: Uint8Array) => ({ toBytes: () => b });
const xdrOf = (value: unknown) => ({ toXdr: () => Buffer.from(JSON.stringify(value)) });

const WALLET = contract('CWALLET');
const deps = (wallets = ['CWALLET']): RuleDeps => ({
  addressOf: (a) => (a as Addr).id,
  isWallet: async (id) => wallets.includes(id),
  accountWasmHash: WASM,
});

function invoke(fn: string, target: Addr = WALLET) {
  return { contractAddress: target, functionName: fn, args: [], ...xdrOf({ target: target.id, fn }) };
}
function walletCall(fn: string, opts: { target?: Addr; signer?: Addr; root?: string; credentials?: string } = {}) {
  const call = invoke(fn, opts.target);
  const func: HostFunctionView = { type: 'hostFunctionTypeInvokeContract', invokeContract: call };
  const auth: AuthEntryView[] = [
    {
      credentials: { type: opts.credentials ?? 'sorobanCredentialsAddress', address: { address: opts.signer ?? WALLET } },
      rootInvocation: {
        function: { type: 'sorobanAuthorizedFunctionTypeContractFn', contractFn: opts.root ? invoke(opts.root) : call },
        subInvocations: [],
      },
    },
  ];
  return { func, auth };
}

function deploy(opts: { wasm?: string; signers?: number; salt?: Uint8Array; authCount?: number; authMatches?: boolean } = {}) {
  const credentialId = Buffer.from('passkey-credential-id');
  const keyData = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64, 7), credentialId]);
  const signer: ScValView = {
    type: 'scvVec',
    vec: [
      { type: 'scvSymbol', sym: 'External' },
      { type: 'scvAddress', address: contract('CVERIFIER') },
      { type: 'scvBytes', bytes: bytes(keyData) },
    ],
  };
  const deployer = account('GDEPLOYER');
  const args = {
    executable: { type: 'contractExecutableWasm', wasmHash: bytes(Buffer.from(opts.wasm ?? WASM, 'hex')) },
    contractIdPreimage: {
      type: 'contractIdPreimageFromAddress',
      fromAddress: { address: deployer, salt: bytes(opts.salt ?? createHash('sha256').update(credentialId).digest()) },
    },
    constructorArgs: [
      { type: 'scvVec', vec: Array.from({ length: opts.signers ?? 1 }, () => signer) },
      { type: 'scvMap', map: [] },
    ] as ScValView[],
    ...xdrOf({ deploy: opts.wasm ?? WASM }),
  };
  const entry: AuthEntryView = {
    credentials: { type: 'sorobanCredentialsAddress', address: { address: deployer } },
    rootInvocation: {
      function: {
        type: 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn',
        createContractV2HostFn: opts.authMatches === false ? xdrOf('something else') : args,
      },
      subInvocations: [],
    },
  };
  const func: HostFunctionView = { type: 'hostFunctionTypeCreateContractV2', createContractV2: args };
  return { func, auth: Array.from({ length: opts.authCount ?? 1 }, () => entry) };
}

async function refusedWith(promise: Promise<unknown>, pattern: RegExp) {
  await assert.rejects(promise, (err: unknown) => err instanceof RelayError && err.status === 403 && pattern.test(err.message));
}

describe('relay: request body', () => {
  it('takes func and auth', () => {
    assert.deepEqual(parseSubmission({ func: 'AAAA', auth: ['BBBB'] }), { func: 'AAAA', auth: ['BBBB'] });
  });
  it('refuses signed transactions, extra fields and empty or oversized auth', () => {
    assert.throws(() => parseSubmission({ xdr: 'AAAA' }), /not a signed transaction/);
    assert.throws(() => parseSubmission({ func: 'AAAA', auth: ['B'], fee: 1 }), /only func and auth/);
    assert.throws(() => parseSubmission({ func: 'AAAA', auth: [] }), /auth must be/);
    assert.throws(() => parseSubmission({ func: '', auth: ['B'] }), /func must be/);
    assert.throws(() => parseSubmission({ func: 'A', auth: Array(9).fill('B') }), /At most 8/);
  });
});

describe('relay: what the fee payer pays for', () => {
  it('pays for execute and admin calls signed by the wallet itself', async () => {
    for (const fn of ['execute', 'add_policy', 'remove_signer']) {
      const { func, auth } = walletCall(fn);
      assert.equal(await checkSubmission(func, auth, deps()), 'wallet');
    }
  });

  it('refuses functions outside the list, like upgrade or a direct transfer', async () => {
    const up = walletCall('upgrade');
    await refusedWith(checkSubmission(up.func, up.auth, deps()), /doesn't pay for upgrade/);
    const transfer = walletCall('transfer', { target: contract('CTOKEN') });
    await refusedWith(checkSubmission(transfer.func, transfer.auth, deps()), /doesn't pay for transfer/);
  });

  it('refuses contracts that are not smart accounts', async () => {
    const { func, auth } = walletCall('execute', { target: contract('COTHER'), signer: contract('COTHER') });
    await refusedWith(checkSubmission(func, auth, deps()), /Not a smart account/);
  });

  it('refuses auth from someone else, a mismatched root, or source-account credentials', async () => {
    const other = walletCall('execute', { signer: contract('CMALLORY') });
    await refusedWith(checkSubmission(other.func, other.auth, deps()), /not from the wallet/);
    const mismatch = walletCall('execute', { root: 'add_signer' });
    await refusedWith(checkSubmission(mismatch.func, mismatch.auth, deps()), /does not match the call/);
    const source = walletCall('execute', { credentials: 'sorobanCredentialsSourceAccount' });
    await refusedWith(checkSubmission(source.func, source.auth, deps()), /address credentials/);
  });

  it('refuses a call aimed at an account address', async () => {
    const { func, auth } = walletCall('execute', { target: account('GACCOUNT') });
    await refusedWith(checkSubmission(func, auth, deps()), /contract address/);
  });

  it("pays for deploying the smart account with the kit's one-passkey constructor", async () => {
    const { func, auth } = deploy();
    assert.equal(await checkSubmission(func, auth, deps()), 'deploy');
  });

  it('refuses other WASM, a wrong salt, two signers, or auth that does not match', async () => {
    const cases: Array<[ReturnType<typeof deploy>, RegExp]> = [
      [deploy({ wasm: 'ab'.repeat(32) }), /smart-account WASM/],
      [deploy({ salt: Buffer.alloc(32) }), /salt does not match/],
      [deploy({ signers: 2 }), /exactly one External signer/],
      [deploy({ authCount: 2 }), /exactly one auth entry/],
      [deploy({ authMatches: false }), /auth does not match the deploy/],
    ];
    for (const [{ func, auth }, pattern] of cases) await refusedWith(checkSubmission(func, auth, deps()), pattern);
  });

  it('refuses any other host function', async () => {
    await refusedWith(checkSubmission({ type: 'hostFunctionTypeUploadContractWasm' }, [], deps()), /only pays for/);
  });
});

describe('relay: rate limits', () => {
  it('limits each address and the relay overall, over a sliding window', () => {
    let now = 0;
    const limiter = new RateLimiter(2, 3, 60_000, () => now);
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), true);
    assert.equal(limiter.take('a'), false, 'third from the same address in a minute');
    assert.equal(limiter.take('b'), true);
    assert.equal(limiter.take('c'), false, 'overall limit reached');
    now = 61_000;
    assert.equal(limiter.take('a'), true, 'window has passed');
  });
});

describe('relay: HTTP route', () => {
  let server: Server;
  let base: string;
  let relay: (FeeRelayLike & { calls: Array<{ body: unknown; client: string }>; next: () => Promise<unknown> }) | null;

  const start = async () => {
    server = createOracleServer({
      registry: new MemoryRegistry(),
      carrier: new CamaraCarrier({ baseUrl: 'http://127.0.0.1:9', simSwapPath: '/s', deviceSwapPath: null, headers: {}, timeoutMs: 100 }, { name: 'none' }),
      store: new LinkStore(null),
      otp: new OtpBook(),
      pepper: 'test-pepper',
      mode: 'mock',
      relay,
      // How the live oracle runs on Render, behind Cloudflare.
      clientIp: { header: 'true-client-ip', trustedProxies: 2 },
      log: () => {},
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  const stop = () => new Promise<void>((resolve) => server.close(() => resolve()));
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}/relay`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-name': 'smart-account-kit', ...headers },
      body: JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json()) as Record<string, unknown> };
  };

  before(async () => {
    relay = {
      address: 'GFEEPAYER',
      calls: [],
      next: async () => ({ success: true, hash: 'ab'.repeat(32), transactionId: 'ab'.repeat(32), status: 'SUCCESS', kind: 'wallet' }),
      async submit(body, client) {
        this.calls.push({ body, client });
        return (await this.next()) as { hash: string };
      },
    };
    await start();
  });
  after(stop);

  it('answers in the format the kit reads, and counts the caller by the address the proxy vouches for', async () => {
    const { status, json } = await post(
      { func: 'AAAA', auth: ['BBBB'] },
      { 'x-forwarded-for': '1.2.3.4, 203.0.113.7, 104.22.17.40', 'true-client-ip': '203.0.113.7' },
    );
    assert.equal(status, 200);
    assert.equal(json.success, true);
    assert.equal(json.hash, 'ab'.repeat(32));
    assert.deepEqual(relay!.calls.at(-1), { body: { func: 'AAAA', auth: ['BBBB'] }, client: '203.0.113.7' });
  });

  it("turns the relay's refusals into { success: false, code, message }", async () => {
    relay!.next = async () => {
      throw new RelayError(403, 'UNAUTHORIZED', "The relay doesn't pay for upgrade");
    };
    const { status, json } = await post({ func: 'AAAA', auth: ['BBBB'] });
    assert.equal(status, 403);
    assert.deepEqual(json, { success: false, code: 'UNAUTHORIZED', message: "The relay doesn't pay for upgrade" });
  });

  it("lets the browser send the kit's client headers", async () => {
    const res = await fetch(`${base}/relay`, {
      method: 'OPTIONS',
      headers: { origin: 'https://ringfence-eta.vercel.app', 'access-control-request-headers': 'content-type,x-client-name,x-client-version' },
    });
    const allowed = res.headers.get('access-control-allow-headers') ?? '';
    assert.equal(res.status, 204);
    for (const h of ['content-type', 'x-client-name', 'x-client-version']) assert.ok(allowed.includes(h), h);
  });

  it('reports the fee payer in /health', async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(((await res.json()) as Record<string, unknown>).feeRelay, 'GFEEPAYER');
  });

  it('tells callers which address the rate limits count them as', async () => {
    const res = await fetch(`${base}/whoami`, { headers: { 'x-forwarded-for': '1.2.3.4', 'true-client-ip': '203.0.113.7' } });
    assert.deepEqual(await res.json(), { address: '203.0.113.7' });
  });

  it('says the relay is off when there is no fee payer', async () => {
    await stop();
    relay = null;
    await start();
    const { status, json } = await post({ func: 'AAAA', auth: ['BBBB'] });
    assert.equal(status, 503);
    assert.equal(json.success, false);
    assert.equal(json.code, 'RELAY_OFF');
    const health = (await (await fetch(`${base}/health`)).json()) as Record<string, unknown>;
    assert.equal(health.feeRelay, null);
  });
});
