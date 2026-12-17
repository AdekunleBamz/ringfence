//! Types and the cross-contract interface shared by the carrier registry and
//! the Ringfence policy. Keeping them in one place means the policy decodes
//! exactly what the registry stores.

#![no_std]

use soroban_sdk::{contractclient, contracttype, Address, BytesN, Env};

/// What the carrier oracle last reported for an account (Unix seconds).
/// See `ringfence_core::CarrierStatus` for what each field means.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CarrierStatus {
    pub sim_swap_at: u64,
    pub sim_window_secs: u64,
    pub device_swap_at: u64,
    pub checked_at: u64,
}

impl CarrierStatus {
    pub fn to_core(&self) -> ringfence_core::CarrierStatus {
        ringfence_core::CarrierStatus {
            sim_swap_at: self.sim_swap_at,
            sim_window_secs: self.sim_window_secs,
            device_swap_at: self.device_swap_at,
            checked_at: self.checked_at,
        }
    }
}

/// The read side of the carrier registry, as the policy calls it.
#[contractclient(name = "RegistryClient")]
pub trait RegistryInterface {
    /// The latest carrier status for `account`, if the oracle has reported one.
    fn status(e: Env, account: Address) -> Option<CarrierStatus>;

    /// The salted hash of the phone number `account` is linked to, if any.
    fn phone_of(e: Env, account: Address) -> Option<BytesN<32>>;
}
