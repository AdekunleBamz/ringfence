import type { xdr } from '@stellar/stellar-sdk';
import { IndexedDBStorage, SmartAccountKit } from 'smart-account-kit';
import { config } from '../config.ts';

/** Result shape of the kit's submission methods. */
export type TxResult =
  | { success: true; hash: string; ledger?: number }
  | { success: false; hash?: string; error: { code?: string; message: string } };

/**
 * The parts of Smart Account Kit this app relies on, in one place. If a kit
 * upgrade changes a signature, this is the only file to update.
 */
interface Kit {
  createWallet(
    appName: string,
    userName: string,
    options?: { autoSubmit?: boolean; autoFund?: boolean },
  ): Promise<{ contractId: string; credentialId: string }>;
  connectWallet(options?: { contractId?: string; prompt?: boolean }): Promise<unknown>;
  policies: { add(contextRuleId: number, policy: string, installParams: xdr.ScVal): Promise<unknown> };
  signAndSubmitAdmin(tx: unknown): Promise<TxResult>;
  executeAndSubmit(target: string, targetFn: string, targetArgs: xdr.ScVal[]): Promise<TxResult>;
  fundWallet(nativeTokenContract: string): Promise<TxResult>;
}

const STORAGE_KEY = 'ringfence.account';

let kit: Kit | null = null;

function getKit(): Kit {
  kit ??= new SmartAccountKit({
    rpcUrl: config.rpcUrl,
    networkPassphrase: config.networkPassphrase,
    accountWasmHash: config.accountWasmHash,
    webauthnVerifierAddress: config.webauthnVerifier,
    relayerUrl: config.relayerUrl,
    rpName: 'Ringfence',
    storage: new IndexedDBStorage(),
  }) as unknown as Kit;
  return kit;
}

/** Thrown when a transaction is refused, with the kit's message (which carries contract error codes). */
export class TxFailed extends Error {
  readonly hash?: string;

  constructor(message: string, hash?: string) {
    super(message);
    this.hash = hash;
  }
}

function unwrap(result: TxResult): string {
  if (result.success) return result.hash;
  throw new TxFailed(`[${result.error.code ?? 'TX'}] ${result.error.message}`, result.hash);
}

export const savedAccount = () => localStorage.getItem(STORAGE_KEY);

export function forgetAccount() {
  localStorage.removeItem(STORAGE_KEY);
}

/** New passkey wallet, deployed and funded with testnet XLM. */
export async function createWallet(userName: string): Promise<string> {
  const { contractId } = await getKit().createWallet('Ringfence', userName, { autoSubmit: true, autoFund: true });
  localStorage.setItem(STORAGE_KEY, contractId);
  return contractId;
}

export async function reconnect(contractId: string): Promise<void> {
  await getKit().connectWallet({ contractId });
}

/** Top up with testnet XLM from Friendbot, if creation didn't fund the wallet. */
export async function fund(): Promise<string> {
  return unwrap(await getKit().fundWallet(config.nativeToken));
}

/** Attach a policy to the wallet's first rule (the passkey rule). */
export async function addPolicy(contextRuleId: number, policy: string, params: xdr.ScVal): Promise<string> {
  const k = getKit();
  const tx = await k.policies.add(contextRuleId, policy, params);
  return unwrap(await k.signAndSubmitAdmin(tx));
}

/**
 * Have the wallet call `target.fn(args)` itself, signed with the passkey.
 * Goes through the account's `execute`, which the Ringfence policy inspects.
 */
export async function execute(target: string, fn: string, args: xdr.ScVal[]): Promise<string> {
  return unwrap(await getKit().executeAndSubmit(target, fn, args));
}
