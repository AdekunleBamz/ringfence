extern crate std;

use super::*;
use soroban_sdk::{
    testutils::{Address as _, Ledger},
    Address, BytesN, Env,
};

const NOW: u64 = 1_800_000_000;

struct Setup {
    env: Env,
    client: CarrierRegistryClient<'static>,
    oracle: Address,
    account: Address,
}

fn setup() -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let oracle = Address::generate(&env);
    let id = env.register(CarrierRegistry, (&admin, &oracle));
    let client = CarrierRegistryClient::new(&env, &id);
    let account = Address::generate(&env);
    Setup { env, client, oracle, account }
}

fn phone(env: &Env, byte: u8) -> BytesN<32> {
    BytesN::from_array(env, &[byte; 32])
}

/// The error a `try_` call returns when the contract panics with `err`.
fn host_error(err: RegistryError) -> soroban_sdk::Error {
    err.into()
}

#[test]
fn link_then_report_stores_status() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    assert_eq!(s.client.phone_of(&s.account), Some(phone(&s.env, 1)));

    s.client.report(&s.account, &0, &(120 * 86_400), &0, &(NOW - 5));
    let status = s.client.status(&s.account).unwrap();
    assert_eq!(status.sim_window_secs, 120 * 86_400);
    assert_eq!(status.checked_at, NOW - 5);
}

#[test]
fn report_needs_the_oracle() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    s.client.report(&s.account, &0, &0, &0, &NOW);
    let auths = s.env.auths();
    assert_eq!(auths.last().unwrap().0, s.oracle);
}

#[test]
fn report_for_unlinked_account_fails() {
    let s = setup();
    let res = s.client.try_report(&s.account, &0, &0, &0, &NOW);
    assert_eq!(res, Err(Ok(host_error(RegistryError::NotLinked))));
}

#[test]
fn report_from_the_future_fails() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    let res = s.client.try_report(&s.account, &0, &0, &0, &(NOW + 301));
    assert_eq!(res, Err(Ok(host_error(RegistryError::CheckFromFuture))));
}

#[test]
fn older_report_cannot_replace_newer_one() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    s.client.report(&s.account, &0, &0, &0, &NOW);
    let res = s.client.try_report(&s.account, &0, &0, &0, &(NOW - 1));
    assert_eq!(res, Err(Ok(host_error(RegistryError::CheckOutOfOrder))));
}

#[test]
fn a_reported_swap_cannot_be_erased_by_a_later_report() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    s.client.report(&s.account, &(NOW - 60), &0, &(NOW - 30), &NOW);
    s.env.ledger().set_timestamp(NOW + 10);
    // The carrier now says "no swap" (e.g. its window rolled over).
    s.client.report(&s.account, &0, &(90 * 86_400), &0, &(NOW + 10));
    let status = s.client.status(&s.account).unwrap();
    assert_eq!(status.sim_swap_at, NOW - 60);
    assert_eq!(status.device_swap_at, NOW - 30);
    assert_eq!(status.sim_window_secs, 90 * 86_400);
    assert_eq!(status.checked_at, NOW + 10);
}

#[test]
fn relinking_clears_the_status() {
    let s = setup();
    s.client.link(&s.account, &phone(&s.env, 1));
    s.client.report(&s.account, &0, &0, &0, &NOW);
    s.client.link(&s.account, &phone(&s.env, 2));
    assert_eq!(s.client.status(&s.account), None);
    assert_eq!(s.client.phone_of(&s.account), Some(phone(&s.env, 2)));
}

#[test]
fn admin_can_replace_the_oracle() {
    let s = setup();
    let new_oracle = Address::generate(&s.env);
    s.client.set_oracle(&new_oracle);
    assert_eq!(s.client.oracle(), new_oracle);
}
