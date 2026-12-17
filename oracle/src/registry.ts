import type { CarrierSignals } from './signals.ts';

/** The carrier registry contract, as the oracle uses it. */
export interface Registry {
  /** The oracle's own Stellar address (the only key allowed to report). */
  readonly oracleAddress: string;
  readonly contractId: string;
  /** Record a carrier answer on chain. Resolves to the transaction hash. */
  report(account: string, signals: CarrierSignals): Promise<string>;
  status(account: string): Promise<CarrierSignals | null>;
  /** The phone hash (64 hex chars) the account linked on chain, if any. */
  phoneOf(account: string): Promise<string | null>;
}

/**
 * In-memory registry with the contract's rules (link clears status, reports
 * need a link, checks only move forward, swap times never go back). Used by
 * the tests and by DRY_RUN=1, which runs the oracle without a chain.
 */
export class MemoryRegistry implements Registry {
  readonly oracleAddress = 'GDRYRUNORACLE';
  readonly contractId = 'CDRYRUNREGISTRY';
  #phones = new Map<string, string>();
  #status = new Map<string, CarrierSignals>();
  #tx = 0;

  /** What `registry.link` does when the account's owner signs it. */
  link(account: string, phoneHash: string): void {
    this.#phones.set(account, phoneHash);
    this.#status.delete(account);
  }

  async report(account: string, s: CarrierSignals): Promise<string> {
    if (!this.#phones.has(account)) throw new Error('Error(Contract, #3920) NotLinked');
    const prev = this.#status.get(account);
    if (prev && s.checkedAt < prev.checkedAt) throw new Error('Error(Contract, #3922) CheckOutOfOrder');
    this.#status.set(account, {
      simSwapAt: Math.max(prev?.simSwapAt ?? 0, s.simSwapAt),
      simWindowSecs: s.simWindowSecs,
      deviceSwapAt: Math.max(prev?.deviceSwapAt ?? 0, s.deviceSwapAt),
      checkedAt: s.checkedAt,
    });
    this.#tx += 1;
    return `dryrun-${this.#tx.toString().padStart(4, '0')}`;
  }

  async status(account: string): Promise<CarrierSignals | null> {
    return this.#status.get(account) ?? null;
  }

  async phoneOf(account: string): Promise<string | null> {
    return this.#phones.get(account) ?? null;
  }
}
