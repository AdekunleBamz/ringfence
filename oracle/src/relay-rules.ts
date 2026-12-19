/**
 * What the fee relay will pay for. It follows the checks in Smart Account
 * Kit's own relayer proxy (stellar/smart-account-kit, relayer-proxy): only
 * deploys of the smart-account WASM with one passkey signer, and calls to a
 * deployed wallet's own execute and admin functions, signed by that wallet.
 *
 * The XDR objects come from @stellar/stellar-sdk 17, which reads fields as
 * properties (`func.type`, `invoke.functionName`). They are typed here by
 * shape only, so these rules can be tested without the SDK.
 */
import { createHash } from 'node:crypto';

/** An error the relay answers with: HTTP status, a stable code, and a message for the app. */
export class RelayError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Wallet functions the relay pays for. `upgrade` is left out on purpose. */
export const WALLET_FUNCTIONS = new Set([
  'execute',
  'add_policy',
  'remove_policy',
  'add_signer',
  'remove_signer',
  'batch_add_signer',
  'add_context_rule',
  'remove_context_rule',
  'update_context_rule_name',
  'update_context_rule_valid_until',
]);

export const MAX_AUTH_ENTRIES = 8;

type Bytes = { toBytes(): Uint8Array };
type XdrValue = { toXdr(): Uint8Array };
export type ScAddressView = { type: string };
export type ScValView = {
  type: string;
  vec?: ScValView[] | null;
  map?: Array<{ key: ScValView; val: ScValView }> | null;
  sym?: { toString(): string };
  address?: ScAddressView;
  bytes?: Bytes;
};
export type InvokeView = XdrValue & {
  contractAddress: ScAddressView;
  functionName: { toString(): string };
  args: ScValView[];
};
export type CreateV2View = XdrValue & {
  executable: { type: string; wasmHash?: Bytes };
  contractIdPreimage: { type: string; fromAddress?: { address: ScAddressView; salt: Bytes } };
  constructorArgs: ScValView[];
};
export type HostFunctionView = { type: string; invokeContract?: InvokeView; createContractV2?: CreateV2View };
export type AuthEntryView = {
  credentials: {
    type: string;
    address?: { address: ScAddressView };
    addressV2?: { address: ScAddressView };
  };
  rootInvocation: {
    function: { type: string; contractFn?: XdrValue; createContractV2HostFn?: XdrValue };
    subInvocations: unknown[];
  };
};

export type RuleDeps = {
  /** The G… or C… strkey of an address. */
  addressOf(address: ScAddressView): string;
  /** Whether a contract runs the smart-account WASM. */
  isWallet(contractId: string): Promise<boolean>;
  /** Hex hash of the smart-account WASM the app deploys. */
  accountWasmHash: string;
};

/** The JSON body Smart Account Kit sends to a relayer: `{ func, auth }`, both base64 XDR. */
export function parseSubmission(body: Record<string, unknown>): { func: string; auth: string[] } {
  if ('xdr' in body) {
    throw new RelayError(400, 'INVALID_PARAMS', 'This relay takes func and auth, not a signed transaction');
  }
  if (Object.keys(body).some((key) => key !== 'func' && key !== 'auth')) {
    throw new RelayError(400, 'INVALID_PARAMS', 'Send only func and auth');
  }
  const { func, auth } = body;
  if (typeof func !== 'string' || func.length === 0) {
    throw new RelayError(400, 'INVALID_PARAMS', 'func must be a base64 HostFunction');
  }
  if (!Array.isArray(auth) || auth.length === 0 || !auth.every((a) => typeof a === 'string' && a.length > 0)) {
    throw new RelayError(400, 'INVALID_PARAMS', 'auth must be a list of base64 auth entries');
  }
  if (auth.length > MAX_AUTH_ENTRIES) {
    throw new RelayError(400, 'INVALID_PARAMS', `At most ${MAX_AUTH_ENTRIES} auth entries`);
  }
  return { func, auth: auth as string[] };
}

/** Throws unless the fee payer may pay for this call. Says which kind it is. */
export async function checkSubmission(
  func: HostFunctionView,
  auth: AuthEntryView[],
  deps: RuleDeps,
): Promise<'deploy' | 'wallet'> {
  if (func.type === 'hostFunctionTypeCreateContractV2' && func.createContractV2) {
    checkDeploy(func.createContractV2, auth, deps);
    return 'deploy';
  }
  if (func.type === 'hostFunctionTypeInvokeContract' && func.invokeContract) {
    await checkWalletCall(func.invokeContract, auth, deps);
    return 'wallet';
  }
  throw refused('The relay only pays for wallet deploys and wallet calls');
}

function checkDeploy(deploy: CreateV2View, auth: AuthEntryView[], deps: RuleDeps): void {
  const { executable, contractIdPreimage: preimage } = deploy;
  if (
    executable.type !== 'contractExecutableWasm' ||
    !executable.wasmHash ||
    toHex(executable.wasmHash.toBytes()) !== deps.accountWasmHash.toLowerCase()
  ) {
    throw refused('Only the smart-account WASM can be deployed');
  }
  if (preimage.type !== 'contractIdPreimageFromAddress' || !preimage.fromAddress) {
    throw refused('Deploy must use an address preimage');
  }
  const deployer = accountOrContractId(preimage.fromAddress.address, deps);
  checkConstructor(deploy.constructorArgs, preimage.fromAddress.salt.toBytes(), deps);

  if (auth.length !== 1) throw refused('Deploy must carry exactly one auth entry');
  const [entry] = auth;
  const credentials = entry.credentials;
  if (credentials.type !== 'sorobanCredentialsAddress' || !credentials.address) {
    throw refused('Deploy needs address credentials');
  }
  const root = entry.rootInvocation;
  if (
    accountOrContractId(credentials.address.address, deps) !== deployer ||
    root.subInvocations.length !== 0 ||
    root.function.type !== 'sorobanAuthorizedFunctionTypeCreateContractV2HostFn' ||
    !root.function.createContractV2HostFn ||
    !bytesEqual(root.function.createContractV2HostFn.toXdr(), deploy.toXdr())
  ) {
    throw refused('Deploy auth does not match the deploy');
  }
}

/**
 * The kit's one-passkey constructor: one External signer (verifier contract
 * plus WebAuthn key data), salt = sha256(credential id), policies keyed by
 * contract address. Spam defense, as in the kit's proxy, not an ownership proof.
 */
function checkConstructor(args: ScValView[], salt: Uint8Array, deps: RuleDeps): void {
  if (args.length !== 2 || args[0]?.type !== 'scvVec' || args[1]?.type !== 'scvMap') {
    throw refused('Deploy constructor has the wrong shape');
  }
  const signers = args[0].vec ?? [];
  const signer = signers[0]?.type === 'scvVec' ? (signers[0].vec ?? []) : [];
  if (
    signers.length !== 1 ||
    signer.length !== 3 ||
    signer[0]?.type !== 'scvSymbol' ||
    signer[0].sym?.toString() !== 'External' ||
    signer[1]?.type !== 'scvAddress' ||
    !signer[1].address ||
    signer[2]?.type !== 'scvBytes' ||
    !signer[2].bytes
  ) {
    throw refused('Deploy must have exactly one External signer');
  }
  contractId(signer[1].address, deps);
  const keyData = signer[2].bytes.toBytes();
  if (keyData.length <= 65 || keyData[0] !== 0x04) throw refused('Deploy signer has invalid WebAuthn key data');
  const credentialId = keyData.subarray(65);
  if (!bytesEqual(createHash('sha256').update(credentialId).digest(), salt)) {
    throw refused('Deploy salt does not match the passkey');
  }
  for (const entry of args[1].map ?? []) {
    if (entry.key.type !== 'scvAddress' || !entry.key.address) throw refused('Deploy policy keys must be contracts');
    contractId(entry.key.address, deps);
  }
}

async function checkWalletCall(invoke: InvokeView, auth: AuthEntryView[], deps: RuleDeps): Promise<void> {
  const wallet = contractId(invoke.contractAddress, deps);
  const fn = invoke.functionName.toString();
  if (!WALLET_FUNCTIONS.has(fn)) throw refused(`The relay doesn't pay for ${fn}`);
  for (const entry of auth) {
    const { credentials } = entry;
    const address =
      credentials.type === 'sorobanCredentialsAddress'
        ? credentials.address?.address
        : credentials.type === 'sorobanCredentialsAddressV2'
          ? credentials.addressV2?.address
          : undefined;
    if (!address) throw refused('Only address credentials are accepted');
    if (accountOrContractId(address, deps) !== wallet) throw refused('Auth is not from the wallet being called');
    const root = entry.rootInvocation.function;
    if (
      root.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
      !root.contractFn ||
      !bytesEqual(root.contractFn.toXdr(), invoke.toXdr())
    ) {
      throw refused('Auth does not match the call');
    }
  }
  // Last, because it costs an RPC lookup.
  if (!(await deps.isWallet(wallet))) throw refused('Not a smart account this relay pays for');
}

/**
 * Per-address and overall limits over a sliding window, like the kit's proxy
 * (10 a minute per address, 100 a minute overall).
 */
export class RateLimiter {
  readonly #perAddress: number;
  readonly #overall: number;
  readonly #windowMs: number;
  readonly #now: () => number;
  #byAddress = new Map<string, number[]>();
  #all: number[] = [];

  constructor(perAddress: number, overall: number, windowMs: number, now: () => number = Date.now) {
    this.#perAddress = perAddress;
    this.#overall = overall;
    this.#windowMs = windowMs;
    this.#now = now;
  }

  /** Counts one request. False when the address or the relay as a whole is over its limit. */
  take(address: string): boolean {
    const now = this.#now();
    const cutoff = now - this.#windowMs;
    this.#all = this.#all.filter((t) => t > cutoff);
    const mine = (this.#byAddress.get(address) ?? []).filter((t) => t > cutoff);
    if (this.#byAddress.size > 10_000) this.#byAddress.clear();
    if (mine.length >= this.#perAddress || this.#all.length >= this.#overall) {
      this.#byAddress.set(address, mine);
      return false;
    }
    mine.push(now);
    this.#all.push(now);
    this.#byAddress.set(address, mine);
    return true;
  }
}

function contractId(address: ScAddressView, deps: RuleDeps): string {
  if (address.type !== 'scAddressTypeContract') throw refused('Expected a contract address');
  return deps.addressOf(address);
}

function accountOrContractId(address: ScAddressView, deps: RuleDeps): string {
  if (address.type !== 'scAddressTypeAccount' && address.type !== 'scAddressTypeContract') {
    throw refused('Expected an account or contract address');
  }
  return deps.addressOf(address);
}

const refused = (message: string) => new RelayError(403, 'UNAUTHORIZED', message);

const toHex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}
