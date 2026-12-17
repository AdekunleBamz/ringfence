//! Ringfence policy for OpenZeppelin smart accounts (stellar-accounts 0.8).
//!
//! Attach it to a context rule and every action authorized under that rule is
//! checked against what the mobile network last said about the owner's phone:
//!
//! * **Guard mode** (the owner's everyday rule): payments within a daily
//!   allowance go through; larger payments, approvals, signer changes and any
//!   other call need a fresh carrier check with no recent SIM or device swap.
//!   Once the carrier reports a swap, even small payments stop until the
//!   cooldown ends.
//! * **Recovery mode** (a phone-recovery rule): the recovery signer may only
//!   add or remove signers, and only while the carrier vouches for the number.
//!
//! The rules themselves live in `ringfence-core`; this contract maps Soroban
//! authorization contexts onto them and keeps per-account state.

#![no_std]

use ringfence_core::{self as rf, Allowance, Block, Decision, Limits, Op};
use ringfence_shared::RegistryClient;
use soroban_sdk::{
    auth::{Context, ContractContext},
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, symbol_short, Address, Env,
    Symbol, TryFromVal, Val, Vec,
};
use stellar_accounts::smart_account::{ContextRule, Signer};

/// Ledgers per day at ~5 s per ledger.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 60 * DAY_IN_LEDGERS;
/// Daily totals only matter until the next UTC day.
const SPENT_TTL: u32 = 2 * DAY_IN_LEDGERS;

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Mode {
    /// The owner's everyday rule.
    Guard,
    /// A phone-recovery rule that may only rotate signers.
    Recovery,
}

/// Install parameters, one set per (smart account, context rule).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RingfenceParams {
    /// The carrier registry to read.
    pub registry: Address,
    pub mode: Mode,
    /// What a token may move per UTC day without a carrier check, in the
    /// token's base units. Ignored in recovery mode.
    pub daily_allowance: i128,
    /// How long a SIM change locks protected actions.
    pub sim_cooldown_secs: u64,
    /// How long a device change locks protected actions. 0 turns it off.
    pub device_cooldown_secs: u64,
    /// How old a carrier check may be and still count as fresh.
    pub max_status_age_secs: u64,
}

impl RingfenceParams {
    fn limits(&self) -> Limits {
        Limits {
            sim_cooldown_secs: self.sim_cooldown_secs,
            device_cooldown_secs: self.device_cooldown_secs,
            max_status_age_secs: self.max_status_age_secs,
        }
    }

    fn is_valid(&self) -> bool {
        self.daily_allowance >= 0 && self.sim_cooldown_secs > 0 && self.max_status_age_secs > 0
    }
}

/// What a token already moved today under a rule.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DailySpend {
    pub day: u64,
    pub amount: i128,
}

/// State is keyed by smart account and context rule, as OpenZeppelin requires
/// for multi-tenant policies.
#[contracttype]
#[derive(Clone)]
enum StorageKey {
    Config(Address, u32),
    Spent(Address, u32, Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RingfenceError {
    NotInstalled = 3900,
    AlreadyInstalled = 3901,
    InvalidParams = 3902,
    /// No signer of the rule signed.
    NoSigner = 3903,
    NoCarrierStatus = 3904,
    StatusFromFuture = 3905,
    StaleCarrierStatus = 3906,
    RecentSimSwap = 3907,
    RecentDeviceSwap = 3908,
    CarrierCannotVouch = 3909,
    NegativeAmount = 3910,
    NotAllowedInRecovery = 3911,
}

impl From<Block> for RingfenceError {
    fn from(block: Block) -> Self {
        match block {
            Block::NoCarrierStatus => Self::NoCarrierStatus,
            Block::StatusFromFuture => Self::StatusFromFuture,
            Block::StaleCarrierStatus => Self::StaleCarrierStatus,
            Block::RecentSimSwap => Self::RecentSimSwap,
            Block::RecentDeviceSwap => Self::RecentDeviceSwap,
            Block::CarrierCannotVouch => Self::CarrierCannotVouch,
            Block::NegativeAmount => Self::NegativeAmount,
            Block::NotAllowedInRecovery => Self::NotAllowedInRecovery,
        }
    }
}

/// The policy was installed on a rule.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Installed {
    #[topic]
    pub smart_account: Address,
    pub context_rule_id: u32,
    pub mode: Mode,
}

/// A payment passed and was counted toward today's total. Kept small on
/// purpose: events that embed a whole authorization context can push a
/// transaction over the event size limit.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OutflowAllowed {
    #[topic]
    pub smart_account: Address,
    #[topic]
    pub token: Address,
    pub amount: i128,
    pub spent_today: i128,
}

#[contract]
pub struct RingfencePolicy;

#[contractimpl]
impl RingfencePolicy {
    /// Called by the smart account when the policy is added to a rule.
    pub fn install(e: Env, install_params: RingfenceParams, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = StorageKey::Config(smart_account.clone(), context_rule.id);
        if e.storage().persistent().has(&key) {
            panic_with_error!(&e, RingfenceError::AlreadyInstalled);
        }
        if !install_params.is_valid() {
            panic_with_error!(&e, RingfenceError::InvalidParams);
        }
        e.storage().persistent().set(&key, &install_params);
        extend(&e, &key);
        Installed { smart_account, context_rule_id: context_rule.id, mode: install_params.mode }.publish(&e);
    }

    /// Called by the smart account when the policy is removed from a rule.
    /// Removing it is itself a protected action under the guard rule.
    pub fn uninstall(e: Env, context_rule: ContextRule, smart_account: Address) {
        smart_account.require_auth();
        let key = StorageKey::Config(smart_account, context_rule.id);
        if !e.storage().persistent().has(&key) {
            panic_with_error!(&e, RingfenceError::NotInstalled);
        }
        e.storage().persistent().remove(&key);
    }

    /// Called by the smart account for every authorization context matched to
    /// a rule carrying this policy. Panics to refuse.
    pub fn enforce(
        e: Env,
        context: Context,
        authenticated_signers: Vec<Signer>,
        context_rule: ContextRule,
        smart_account: Address,
    ) {
        smart_account.require_auth();

        // Once a rule has a policy, the policy owns the signer check
        // (OpenZeppelin/stellar-contracts#975). Ringfence never authorizes on
        // its own: at least one of the rule's signers must have signed.
        if authenticated_signers.is_empty() {
            panic_with_error!(&e, RingfenceError::NoSigner);
        }

        let config_key = StorageKey::Config(smart_account.clone(), context_rule.id);
        let params: RingfenceParams = e
            .storage()
            .persistent()
            .get(&config_key)
            .unwrap_or_else(|| panic_with_error!(&e, RingfenceError::NotInstalled));
        extend(&e, &config_key);

        let now = e.ledger().timestamp();
        let limits = params.limits();
        let status = RegistryClient::new(&e, &params.registry).status(&smart_account).map(|s| s.to_core());
        let ask = classify(&e, &context, &smart_account, &params.registry);

        match params.mode {
            Mode::Recovery => {
                let op = match ask {
                    Ask::Outflow { amount, .. } => Op::Outflow { amount },
                    Ask::Op(op) => op,
                };
                settle(&e, rf::recovery(now, op, status, &limits));
            }
            Mode::Guard => match ask {
                Ask::Outflow { token, amount } => {
                    let spend_key = StorageKey::Spent(smart_account.clone(), context_rule.id, token.clone());
                    let today = rf::day_index(now);
                    let allowance =
                        Allowance { daily_limit: params.daily_allowance, spent_today: spent_on(&e, &spend_key, today) };
                    match rf::guard(now, Op::Outflow { amount }, allowance, status, &limits) {
                        Decision::AllowOutflow { spent_today } => {
                            e.storage().persistent().set(&spend_key, &DailySpend { day: today, amount: spent_today });
                            e.storage().persistent().extend_ttl(&spend_key, SPENT_TTL, SPENT_TTL);
                            OutflowAllowed { smart_account, token, amount, spent_today }.publish(&e);
                        }
                        other => settle(&e, other),
                    }
                }
                Ask::Op(op) => {
                    let allowance = Allowance { daily_limit: params.daily_allowance, spent_today: 0 };
                    settle(&e, rf::guard(now, op, allowance, status, &limits));
                }
            },
        }
    }

    /// The parameters installed for a rule, if any.
    pub fn params(e: Env, smart_account: Address, context_rule_id: u32) -> Option<RingfenceParams> {
        e.storage().persistent().get(&StorageKey::Config(smart_account, context_rule_id))
    }

    /// What `token` already moved today under a rule, in base units.
    pub fn spent_today(e: Env, smart_account: Address, context_rule_id: u32, token: Address) -> i128 {
        let today = rf::day_index(e.ledger().timestamp());
        spent_on(&e, &StorageKey::Spent(smart_account, context_rule_id, token), today)
    }
}

/// What an authorization context asks for, in Ringfence terms.
enum Ask {
    Outflow { token: Address, amount: i128 },
    Op(Op),
}

fn classify(e: &Env, context: &Context, smart_account: &Address, registry: &Address) -> Ask {
    let Context::Contract(ContractContext { contract, fn_name, args }) = context else {
        // Deploying a contract as the account.
        return Ask::Op(Op::Other);
    };
    if is_outflow_fn(fn_name) {
        return outflow(e, contract, args);
    }
    if contract == smart_account {
        if *fn_name == symbol_short!("execute") {
            return classify_execute(e, args, smart_account, registry);
        }
        if *fn_name == Symbol::new(e, "add_signer") || *fn_name == Symbol::new(e, "remove_signer") {
            return Ask::Op(Op::SignerRotation);
        }
        // add_policy, remove_policy, add_context_rule, ...
        return Ask::Op(Op::Other);
    }
    if contract == registry && *fn_name == symbol_short!("link") {
        return link(e, args, smart_account, registry);
    }
    Ask::Op(Op::Other)
}

/// `execute(target, target_fn, target_args)` makes the account call `target`
/// directly, so the inner call needs no auth of its own. Judge it by what it
/// calls. Anything unexpected falls back to "needs a carrier check".
fn classify_execute(e: &Env, args: &Vec<Val>, smart_account: &Address, registry: &Address) -> Ask {
    let target = args.get(0).and_then(|v| Address::try_from_val(e, &v).ok());
    let target_fn = args.get(1).and_then(|v| Symbol::try_from_val(e, &v).ok());
    let target_args = args.get(2).and_then(|v| Vec::<Val>::try_from_val(e, &v).ok());
    let (Some(target), Some(target_fn), Some(target_args)) = (target, target_fn, target_args) else {
        return Ask::Op(Op::Other);
    };
    if is_outflow_fn(&target_fn) {
        return outflow(e, &target, &target_args);
    }
    if target == *registry && target_fn == symbol_short!("link") {
        return link(e, &target_args, smart_account, registry);
    }
    Ask::Op(Op::Other)
}

fn is_outflow_fn(f: &Symbol) -> bool {
    *f == symbol_short!("transfer") || *f == symbol_short!("approve")
}

/// SEP-41 `transfer(from, to, amount)` and `approve(from, spender, amount,
/// live_until_ledger)` both carry the amount third.
fn outflow(e: &Env, token: &Address, args: &Vec<Val>) -> Ask {
    match args.get(2).and_then(|v| i128::try_from_val(e, &v).ok()) {
        Some(amount) => Ask::Outflow { token: token.clone(), amount },
        None => Ask::Op(Op::Other),
    }
}

/// `link(account, phone_hash)` on the registry. Only a link for this account
/// counts as a phone link.
///
/// With the policy installed, re-link through the account's `execute`: a
/// direct `link` call would have the registry on the call stack when this
/// policy reads it, and Soroban refuses that re-entry.
fn link(e: &Env, args: &Vec<Val>, smart_account: &Address, registry: &Address) -> Ask {
    let for_this_account =
        args.get(0).and_then(|v| Address::try_from_val(e, &v).ok()).is_some_and(|a| a == *smart_account);
    if !for_this_account {
        return Ask::Op(Op::Other);
    }
    let already_linked = RegistryClient::new(e, registry).phone_of(smart_account).is_some();
    Ask::Op(Op::LinkPhone { already_linked })
}

fn spent_on(e: &Env, key: &StorageKey, today: u64) -> i128 {
    e.storage().persistent().get::<StorageKey, DailySpend>(key).filter(|d| d.day == today).map_or(0, |d| d.amount)
}

fn settle(e: &Env, decision: Decision) {
    if let Decision::Deny(block) = decision {
        panic_with_error!(e, RingfenceError::from(block));
    }
}

fn extend(e: &Env, key: &StorageKey) {
    e.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
