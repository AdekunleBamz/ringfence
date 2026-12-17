//! Carrier registry.
//!
//! Records, per smart account, which phone number it is linked to (as a salted
//! hash, never the number) and what the carrier last reported about SIM and
//! device swaps on that number. Only the oracle can write reports; anyone can
//! read them. The Ringfence policy reads this contract on every protected
//! action.

#![no_std]

use ringfence_shared::CarrierStatus;
use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, Address, BytesN, Env,
};

/// Ledgers per day at ~5 s per ledger.
const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 60 * DAY_IN_LEDGERS;

/// How far ahead of the ledger clock a report may be stamped.
const MAX_CLOCK_SKEW_SECS: u64 = 300;

#[contracttype]
#[derive(Clone)]
enum DataKey {
    Admin,
    Oracle,
    Phone(Address),
    Status(Address),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum RegistryError {
    /// The account has not linked a phone yet.
    NotLinked = 3920,
    /// The report is stamped too far in the future.
    CheckFromFuture = 3921,
    /// The report is older than the one already stored.
    CheckOutOfOrder = 3922,
}

/// An account linked (or re-linked) a phone number.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PhoneLinked {
    #[topic]
    pub account: Address,
    pub phone_hash: BytesN<32>,
}

/// The oracle reported the carrier's answer for an account. Carries the
/// merged status that is now stored.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CarrierReported {
    #[topic]
    pub account: Address,
    pub sim_swap_at: u64,
    pub sim_window_secs: u64,
    pub device_swap_at: u64,
    pub checked_at: u64,
}

/// The admin replaced the oracle.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OracleChanged {
    pub oracle: Address,
}

#[contract]
pub struct CarrierRegistry;

#[contractimpl]
impl CarrierRegistry {
    pub fn __constructor(e: Env, admin: Address, oracle: Address) {
        e.storage().instance().set(&DataKey::Admin, &admin);
        e.storage().instance().set(&DataKey::Oracle, &oracle);
        bump_instance(&e);
    }

    /// Link `account` to a phone number, given as a salted hash. The account
    /// must authorize. A new link clears any stored status, so the new number
    /// has to be checked by the oracle before protected actions work again.
    ///
    /// The registry itself allows re-linking. The Ringfence policy decides when
    /// an account may do it: only while the current number is clear.
    pub fn link(e: Env, account: Address, phone_hash: BytesN<32>) {
        account.require_auth();
        let phone_key = DataKey::Phone(account.clone());
        e.storage().persistent().set(&phone_key, &phone_hash);
        extend(&e, &phone_key);
        e.storage().persistent().remove(&DataKey::Status(account.clone()));
        bump_instance(&e);
        PhoneLinked { account, phone_hash }.publish(&e);
    }

    /// Store what the carrier reported for `account`. Oracle only.
    ///
    /// Swap times only ever move forward: a later report cannot erase a swap
    /// an earlier one recorded, so an alarm stays raised until its cooldown
    /// runs out.
    pub fn report(
        e: Env,
        account: Address,
        sim_swap_at: u64,
        sim_window_secs: u64,
        device_swap_at: u64,
        checked_at: u64,
    ) {
        oracle(&e).require_auth();

        if !e.storage().persistent().has(&DataKey::Phone(account.clone())) {
            panic_with_error!(&e, RegistryError::NotLinked);
        }
        if checked_at > e.ledger().timestamp().saturating_add(MAX_CLOCK_SKEW_SECS) {
            panic_with_error!(&e, RegistryError::CheckFromFuture);
        }

        let key = DataKey::Status(account.clone());
        let status = match e.storage().persistent().get::<DataKey, CarrierStatus>(&key) {
            Some(prev) => {
                if checked_at < prev.checked_at {
                    panic_with_error!(&e, RegistryError::CheckOutOfOrder);
                }
                CarrierStatus {
                    sim_swap_at: prev.sim_swap_at.max(sim_swap_at),
                    sim_window_secs,
                    device_swap_at: prev.device_swap_at.max(device_swap_at),
                    checked_at,
                }
            }
            None => CarrierStatus { sim_swap_at, sim_window_secs, device_swap_at, checked_at },
        };

        e.storage().persistent().set(&key, &status);
        extend(&e, &key);
        bump_instance(&e);
        CarrierReported {
            account,
            sim_swap_at: status.sim_swap_at,
            sim_window_secs: status.sim_window_secs,
            device_swap_at: status.device_swap_at,
            checked_at: status.checked_at,
        }
        .publish(&e);
    }

    /// Replace the oracle. Admin only.
    pub fn set_oracle(e: Env, new_oracle: Address) {
        admin(&e).require_auth();
        e.storage().instance().set(&DataKey::Oracle, &new_oracle);
        bump_instance(&e);
        OracleChanged { oracle: new_oracle }.publish(&e);
    }

    pub fn status(e: Env, account: Address) -> Option<CarrierStatus> {
        e.storage().persistent().get(&DataKey::Status(account))
    }

    pub fn phone_of(e: Env, account: Address) -> Option<BytesN<32>> {
        e.storage().persistent().get(&DataKey::Phone(account))
    }

    pub fn oracle(e: Env) -> Address {
        oracle(&e)
    }

    pub fn admin(e: Env) -> Address {
        admin(&e)
    }
}

fn oracle(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Oracle).unwrap()
}

fn admin(e: &Env) -> Address {
    e.storage().instance().get(&DataKey::Admin).unwrap()
}

fn extend(e: &Env, key: &DataKey) {
    e.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn bump_instance(e: &Env) {
    e.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}

#[cfg(test)]
mod test;
