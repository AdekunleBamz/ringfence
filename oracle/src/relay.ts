import { Address, BASE_FEE, Contract, Keypair, Operation, TransactionBuilder, rpc, xdr } from '@stellar/stellar-sdk';
import { RateLimiter } from './rate-limit.ts';
import {
  RelayError,
  checkSubmission,
  parseSubmission,
  type AuthEntryView,
  type HostFunctionView,
} from './relay-rules.ts';

export type RelayConfig = {
  rpcUrl: string;
  networkPassphrase: string;
  /** Testnet account that pays the fees. Lives only on the server. */
  feePayerSecret: string;
  /** Hex hash of the smart-account WASM the app deploys. */
  accountWasmHash: string;
  /** Most the relay pays for one transaction, in stroops. */
  maxFeeStroops: bigint;
};

export type RelayResult = { success: true; hash: string; transactionId: string; status: 'SUCCESS' | 'PENDING' };

const POLL_INTERVAL_MS = 1_000;
const POLL_ATTEMPTS = 30;

/**
 * Pays the fees for the web app's transactions, so the browser never holds a
 * key. Speaks Smart Account Kit's relayer protocol: POST `{ func, auth }`,
 * answer `{ success, hash }`. The kit has already simulated the call with the
 * passkey's signatures; this wraps it in a transaction from the fee payer,
 * prepares, signs and sends it.
 */
export class FeeRelay {
  readonly address: string;
  #server: rpc.Server;
  #keypair: Keypair;
  #passphrase: string;
  #accountWasmHash: string;
  #maxFee: bigint;
  #limiter = new RateLimiter(10, 100, 60_000);
  /** Contracts already confirmed as smart accounts. */
  #wallets = new Set<string>();
  /** One transaction at a time, so the fee payer's sequence number never collides. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(cfg: RelayConfig) {
    this.#keypair = feePayer(cfg.feePayerSecret);
    this.#server = new rpc.Server(cfg.rpcUrl, { allowHttp: cfg.rpcUrl.startsWith('http://') });
    this.#passphrase = cfg.networkPassphrase;
    this.#accountWasmHash = cfg.accountWasmHash.toLowerCase();
    this.#maxFee = cfg.maxFeeStroops;
    this.address = this.#keypair.publicKey();
  }

  async submit(body: Record<string, unknown>, client: string): Promise<RelayResult & { kind: string }> {
    if (!this.#limiter.take(client)) {
      throw new RelayError(429, 'RATE_LIMITED', 'Too many transactions for now. Wait a minute and try again.');
    }
    const { hostFunction, entries } = decode(parseSubmission(body));
    const kind = await checkSubmission(
      hostFunction as unknown as HostFunctionView,
      entries as unknown as AuthEntryView[],
      {
        addressOf: (address) => Address.fromScAddress(address as unknown as xdr.ScAddress).toString(),
        isWallet: (id) => this.#isWallet(id),
        accountWasmHash: this.#accountWasmHash,
      },
    );
    const run = () => this.#send(hostFunction, entries);
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return { ...(await next), kind };
  }

  async #send(func: xdr.HostFunction, auth: xdr.SorobanAuthorizationEntry[]): Promise<RelayResult> {
    const source = await this.#server.getAccount(this.address);
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(Operation.invokeHostFunction({ func, auth }))
      .setTimeout(60)
      .build();

    const prepared = await this.#server.prepareTransaction(tx).catch((err: unknown) => {
      throw new RelayError(400, 'SIMULATION_FAILED', `Simulation failed: ${firstLine(err)}`);
    });
    if (BigInt(prepared.fee) > this.#maxFee) {
      throw new RelayError(413, 'FEE_LIMIT_EXCEEDED', `This transaction costs ${prepared.fee} stroops, over the relay's limit`);
    }
    prepared.sign(this.#keypair);

    const sent = await this.#server.sendTransaction(prepared);
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      throw new RelayError(502, 'ONCHAIN_FAILED', `The network didn't accept the transaction (${sent.status})`);
    }
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const res = await this.#server.getTransaction(sent.hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return result(sent.hash, 'SUCCESS');
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new RelayError(502, 'ONCHAIN_FAILED', `Transaction failed on chain (tx ${sent.hash})`);
      }
    }
    // Still pending: the kit keeps polling by itself.
    return result(sent.hash, 'PENDING');
  }

  /** Reads the contract instance and checks it runs the smart-account WASM. */
  async #isWallet(contractId: string): Promise<boolean> {
    if (this.#wallets.has(contractId)) return true;
    let ok = false;
    try {
      const response = await this.#server.getLedgerEntries(new Contract(contractId).getFootprint());
      const entry = response.entries[0];
      if (entry && entry.val.type === 'contractData') {
        const val = entry.val.contractData.val;
        if (val.type === 'scvContractInstance') {
          const executable = val.instance.executable;
          ok =
            executable.type === 'contractExecutableWasm' &&
            Buffer.from(executable.wasmHash.toBytes()).toString('hex') === this.#accountWasmHash;
        }
      }
    } catch (err) {
      throw new RelayError(503, 'RPC_UNAVAILABLE', `Couldn't look up the wallet: ${firstLine(err)}`);
    }
    if (ok) this.#wallets.add(contractId);
    return ok;
  }
}

function feePayer(secret: string): Keypair {
  try {
    return Keypair.fromSecret(secret);
  } catch {
    throw new Error('FEE_PAYER_SECRET is not a valid Stellar secret key (S...)');
  }
}

/** The kit's base64 XDR, decoded with @stellar/stellar-sdk 17. */
function decode({ func, auth }: { func: string; auth: string[] }) {
  try {
    return {
      hostFunction: xdr.HostFunction.fromXdr(func, 'base64'),
      entries: auth.map((entry) => xdr.SorobanAuthorizationEntry.fromXdr(entry, 'base64')),
    };
  } catch {
    throw new RelayError(400, 'INVALID_XDR', 'func or auth is not valid XDR');
  }
}

const result = (hash: string, status: RelayResult['status']): RelayResult => ({
  success: true,
  hash,
  transactionId: hash,
  status,
});

const firstLine = (err: unknown) => String(err instanceof Error ? err.message : err).split('\n')[0].slice(0, 300);
