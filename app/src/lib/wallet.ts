import type { xdr } from '@stellar/stellar-sdk';
import { IndexedDBStorage, SmartAccountKit } from 'smart-account-kit';
import { config } from '../config.ts';

/** Result shape of the kit's submission methods (they return failures instead of throwing). */
export type TxResult =
  | { success: true; hash: string; ledger?: number }
  | { success: false; hash?: string; error: { code?: string; message: string } };

/**
 * The parts of Smart Account Kit (0.11) this app relies on, in one place. If a
 * kit upgrade changes a signature, this is the only file to update.
 */
interface Kit {
  /** True once a wallet is deployed and connected in this page. */
  readonly isConnected: boolean;
  readonly contractId: string | undefined;
  createWallet(
    appName: string,
    userName: string,
    options?: { autoSubmit?: boolean; autoFund?: boolean; nativeTokenContract?: string },
  ): Promise<{ contractId: string; credentialId: string; submitResult?: TxResult; fundResult?: TxResult }>;
  /**
   * No options: restore the saved session silently, or null.
   * `{ prompt: true }`: fall back to asking for the passkey.
   */
  connectWallet(options?: { prompt?: boolean }): Promise<{ contractId: string; credentialId: string } | null>;
  disconnect(): Promise<void>;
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
    deployerSecret: config.deployerSecret || undefined,
    relayerUrl: config.relayerUrl || undefined,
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

/** Whether the kit currently holds a live connection in this page. */
export const isConnected = () => getKit().isConnected;

export type NewWallet = { contractId: string; funded: boolean; fundError?: string };

/**
 * New passkey wallet. Resolves only once the wallet is deployed, which is
 * also when the kit connects to it. Funding is best-effort: if Friendbot
 * fails, the wallet still exists and can be topped up with `fund()`.
 */
export async function createWallet(userName: string): Promise<NewWallet> {
  const res = await getKit().createWallet('Ringfence', userName, {
    autoSubmit: true,
    autoFund: true,
    nativeTokenContract: config.nativeToken,
  });
  if (!res.submitResult?.success) {
    const why = res.submitResult && !res.submitResult.success ? res.submitResult.error.message : 'it was not submitted';
    throw new TxFailed(`Wallet deployment failed: ${why}`, res.submitResult?.hash);
  }
  localStorage.setItem(STORAGE_KEY, res.contractId);
  const fund = res.fundResult;
  return {
    contractId: res.contractId,
    funded: Boolean(fund?.success),
    fundError: fund && !fund.success ? fund.error.message : undefined,
  };
}

/** Page load: reconnect from the saved session without any passkey prompt. Null if there is none. */
export async function restore(): Promise<string | null> {
  const res = await getKit().connectWallet();
  return res?.contractId ?? null;
}

/** Reconnect by asking for the passkey, e.g. after the saved session expired. */
export async function connect(): Promise<string> {
  const res = await getKit().connectWallet({ prompt: true });
  if (!res) throw new Error('No Ringfence wallet found for that passkey');
  localStorage.setItem(STORAGE_KEY, res.contractId);
  return res.contractId;
}

/** Make sure the kit is connected before signing: silently if possible, else with the passkey. */
async function ensureConnected(): Promise<Kit> {
  const k = getKit();
  if (!k.isConnected && !(await k.connectWallet())) {
    await k.connectWallet({ prompt: true });
  }
  return k;
}

/** Forget this wallet in this browser (the passkey and the on-chain wallet are untouched). */
export async function forgetAccount(): Promise<void> {
  localStorage.removeItem(STORAGE_KEY);
  await getKit().disconnect();
}

/** Top up with testnet XLM from Friendbot. */
export async function fund(): Promise<string> {
  return unwrap(await (await ensureConnected()).fundWallet(config.nativeToken));
}

/** Attach a policy to one of the wallet's rules (0 is the passkey rule). */
export async function addPolicy(contextRuleId: number, policy: string, params: xdr.ScVal): Promise<string> {
  const k = await ensureConnected();
  const tx = await k.policies.add(contextRuleId, policy, params);
  return unwrap(await k.signAndSubmitAdmin(tx));
}

/**
 * Have the wallet call `target.fn(args)` itself, signed with the passkey.
 * Goes through the account's `execute`, which the Ringfence policy inspects.
 */
export async function execute(target: string, fn: string, args: xdr.ScVal[]): Promise<string> {
  return unwrap(await (await ensureConnected()).executeAndSubmit(target, fn, args));
}
