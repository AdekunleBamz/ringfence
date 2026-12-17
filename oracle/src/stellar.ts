import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  type xdr,
} from '@stellar/stellar-sdk';
import type { Registry } from './registry.ts';
import type { CarrierSignals } from './signals.ts';

export type StellarConfig = {
  rpcUrl: string;
  networkPassphrase: string;
  registryId: string;
  oracleSecret: string;
};

/** On-chain shape of `CarrierStatus` after `scValToNative`. */
type RawStatus = { sim_swap_at: bigint; sim_window_secs: bigint; device_swap_at: bigint; checked_at: bigint };

const POLL_INTERVAL_MS = 1_000;
const POLL_ATTEMPTS = 30;

/** The carrier registry contract on Stellar, written with the oracle's key. */
export class StellarRegistry implements Registry {
  readonly oracleAddress: string;
  readonly contractId: string;
  #server: rpc.Server;
  #keypair: Keypair;
  #contract: Contract;
  #passphrase: string;
  /** Reports go out one at a time, so the oracle's sequence number never collides. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(cfg: StellarConfig) {
    this.#server = new rpc.Server(cfg.rpcUrl, { allowHttp: cfg.rpcUrl.startsWith('http://') });
    this.#keypair = Keypair.fromSecret(cfg.oracleSecret);
    this.#contract = new Contract(cfg.registryId);
    this.#passphrase = cfg.networkPassphrase;
    this.oracleAddress = this.#keypair.publicKey();
    this.contractId = cfg.registryId;
  }

  report(account: string, s: CarrierSignals): Promise<string> {
    const run = () =>
      this.#submit('report', [
        new Address(account).toScVal(),
        u64(s.simSwapAt),
        u64(s.simWindowSecs),
        u64(s.deviceSwapAt),
        u64(s.checkedAt),
      ]);
    const next = this.#queue.then(run, run);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  async status(account: string): Promise<CarrierSignals | null> {
    const raw = (await this.#read('status', [new Address(account).toScVal()])) as RawStatus | null;
    if (!raw) return null;
    return {
      simSwapAt: Number(raw.sim_swap_at),
      simWindowSecs: Number(raw.sim_window_secs),
      deviceSwapAt: Number(raw.device_swap_at),
      checkedAt: Number(raw.checked_at),
    };
  }

  async phoneOf(account: string): Promise<string | null> {
    const raw = (await this.#read('phone_of', [new Address(account).toScVal()])) as Uint8Array | null;
    return raw ? Buffer.from(raw).toString('hex') : null;
  }

  async #tx(method: string, args: xdr.ScVal[], timeoutSecs: number) {
    const source = await this.#server.getAccount(this.oracleAddress);
    return new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: this.#passphrase })
      .addOperation(this.#contract.call(method, ...args))
      .setTimeout(timeoutSecs)
      .build();
  }

  /** Simulate a read-only call and decode its return value. */
  async #read(method: string, args: xdr.ScVal[]): Promise<unknown> {
    const sim = await this.#server.simulateTransaction(await this.#tx(method, args, 30));
    if (!rpc.Api.isSimulationSuccess(sim)) {
      throw new Error(`${method} simulation failed: ${'error' in sim ? sim.error : 'unknown error'}`);
    }
    const retval = sim.result?.retval;
    return retval ? scValToNative(retval) : null;
  }

  /** Prepare, sign, send and wait for a contract call. Resolves to the tx hash. */
  async #submit(method: string, args: xdr.ScVal[]): Promise<string> {
    const prepared = await this.#server.prepareTransaction(await this.#tx(method, args, 60));
    prepared.sign(this.#keypair);
    const sent = await this.#server.sendTransaction(prepared);
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      throw new Error(`${method} was not accepted (${sent.status})`);
    }
    for (let i = 0; i < POLL_ATTEMPTS; i++) {
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      const res = await this.#server.getTransaction(sent.hash);
      if (res.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
      if (res.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Error(`${method} failed on chain (tx ${sent.hash})`);
      }
    }
    throw new Error(`${method} not confirmed after ${POLL_ATTEMPTS}s (tx ${sent.hash})`);
  }
}

const u64 = (n: number) => nativeToScVal(BigInt(n), { type: 'u64' });
