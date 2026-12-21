extern crate std;

use super::*;
use carrier_registry::{CarrierRegistry, CarrierRegistryClient};
use soroban_sdk::{
    testutils::{Address as _, AuthorizedFunction, AuthorizedInvocation, Ledger},
    vec, Address, BytesN, Env, IntoVal, String,
};
use stellar_accounts::smart_account::ContextRuleType;

const NOW: u64 = 1_800_000_000;
const HOUR: u64 = 3_600;
const XLM: i128 = 10_000_000;

struct Setup {
    env: Env,
    policy: RingfencePolicyClient<'static>,
    registry: CarrierRegistryClient<'static>,
    account: Address,
    token: Address,
    rule: ContextRule,
    signers: Vec<Signer>,
}

fn owner_rule(env: &Env, id: u32, policy: &Address, signer: &Signer) -> ContextRule {
    ContextRule {
        id,
        context_type: ContextRuleType::Default,
        name: String::from_str(env, "owner"),
        signers: vec![env, signer.clone()],
        signer_ids: vec![env, 0],
        policies: vec![env, policy.clone()],
        policy_ids: vec![env, 0],
        valid_until: None,
    }
}

fn params(registry: &Address, mode: Mode) -> RingfenceParams {
    RingfenceParams {
        registry: registry.clone(),
        mode,
        daily_allowance: 20 * XLM,
        sim_cooldown_secs: 72 * HOUR,
        device_cooldown_secs: 24 * HOUR,
        max_status_age_secs: 600,
    }
}

fn setup(mode: Mode) -> Setup {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);

    let admin = Address::generate(&env);
    let oracle = Address::generate(&env);
    let registry_id = env.register(CarrierRegistry, (&admin, &oracle));
    let policy_id = env.register(RingfencePolicy, ());
    let registry = CarrierRegistryClient::new(&env, &registry_id);
    let policy = RingfencePolicyClient::new(&env, &policy_id);

    let account = Address::generate(&env);
    let token = Address::generate(&env);
    let signer = Signer::Delegated(Address::generate(&env));
    let rule = owner_rule(&env, 0, &policy_id, &signer);
    policy.install(&params(&registry_id, mode), &rule, &account);

    let signers = vec![&env, signer];
    Setup { env, policy, registry, account, token, rule, signers }
}

fn transfer(s: &Setup, amount: i128) -> Context {
    let to = Address::generate(&s.env);
    Context::Contract(ContractContext {
        contract: s.token.clone(),
        fn_name: symbol_short!("transfer"),
        args: vec![&s.env, s.account.into_val(&s.env), to.into_val(&s.env), amount.into_val(&s.env)],
    })
}

fn self_call(s: &Setup, fn_name: &str, args: Vec<Val>) -> Context {
    Context::Contract(ContractContext { contract: s.account.clone(), fn_name: Symbol::new(&s.env, fn_name), args })
}

fn execute(s: &Setup, target: &Address, target_fn: &str, target_args: Vec<Val>) -> Context {
    let args: Vec<Val> = vec![
        &s.env,
        target.into_val(&s.env),
        Symbol::new(&s.env, target_fn).into_val(&s.env),
        target_args.into_val(&s.env),
    ];
    self_call(s, "execute", args)
}

fn link_phone(s: &Setup) {
    s.registry.link(&s.account, &BytesN::from_array(&s.env, &[7; 32]));
}

/// Carrier checked a minute ago: no swaps, vouches for 120 days.
fn report_clean(s: &Setup) {
    s.registry.report(&s.account, &0, &(120 * 86_400), &0, &(NOW - 60));
}

fn report_sim_swap(s: &Setup, swapped_at: u64) {
    s.registry.report(&s.account, &swapped_at, &0, &0, &NOW);
}

/// Runs the policy as the account would. A refusal comes back as the error the
/// policy panicked with, so each test pins down which rule fired.
fn enforce(s: &Setup, context: &Context) -> Result<(), soroban_sdk::Error> {
    enforce_signed_by(s, context, &s.signers)
}

fn enforce_signed_by(s: &Setup, context: &Context, signers: &Vec<Signer>) -> Result<(), soroban_sdk::Error> {
    match s.policy.try_enforce(context, signers, &s.rule, &s.account) {
        Ok(_) => Ok(()),
        Err(Ok(err)) => Err(err),
        Err(Err(_)) => panic!("enforce could not be invoked"),
    }
}

/// The error a `try_` call returns when the policy panics with `err`.
fn host_error(err: RingfenceError) -> soroban_sdk::Error {
    err.into()
}

fn refused(err: RingfenceError) -> Result<(), soroban_sdk::Error> {
    Err(host_error(err))
}

#[test]
fn small_payment_passes_without_a_carrier_check_and_is_counted() {
    let s = setup(Mode::Guard);
    assert_eq!(enforce(&s, &transfer(&s, 5 * XLM)), Ok(()));
    assert_eq!(s.policy.spent_today(&s.account, &0, &s.token), 5 * XLM);
}

#[test]
fn large_payment_needs_a_carrier_check() {
    let s = setup(Mode::Guard);
    assert_eq!(enforce(&s, &transfer(&s, 50 * XLM)), refused(RingfenceError::NoCarrierStatus));
    link_phone(&s);
    report_clean(&s);
    assert_eq!(enforce(&s, &transfer(&s, 50 * XLM)), Ok(()));
}

#[test]
fn stale_check_blocks_large_payment() {
    let s = setup(Mode::Guard);
    link_phone(&s);
    report_clean(&s);
    s.env.ledger().set_timestamp(NOW + 3_600);
    assert_eq!(enforce(&s, &transfer(&s, 50 * XLM)), refused(RingfenceError::StaleCarrierStatus));
}

#[test]
fn reported_sim_swap_locks_even_small_payments() {
    let s = setup(Mode::Guard);
    link_phone(&s);
    report_sim_swap(&s, NOW - 120);
    assert_eq!(enforce(&s, &transfer(&s, XLM)), refused(RingfenceError::RecentSimSwap));
    s.env.ledger().set_timestamp(NOW - 120 + 72 * HOUR);
    assert_eq!(enforce(&s, &transfer(&s, XLM)), Ok(()));
}

#[test]
fn payments_add_up_across_the_day_and_reset_at_midnight() {
    let s = setup(Mode::Guard);
    assert_eq!(enforce(&s, &transfer(&s, 15 * XLM)), Ok(()));
    assert_eq!(enforce(&s, &transfer(&s, 6 * XLM)), refused(RingfenceError::NoCarrierStatus));
    s.env.ledger().set_timestamp((NOW / 86_400 + 1) * 86_400);
    assert_eq!(enforce(&s, &transfer(&s, 6 * XLM)), Ok(()));
}

#[test]
fn rule_with_no_signature_is_refused() {
    let s = setup(Mode::Guard);
    let none: Vec<Signer> = Vec::new(&s.env);
    assert_eq!(enforce_signed_by(&s, &transfer(&s, XLM), &none), refused(RingfenceError::NoSigner));
}

#[test]
fn payment_through_execute_is_metered_like_a_direct_one() {
    let s = setup(Mode::Guard);
    let to = Address::generate(&s.env);
    let inner: Vec<Val> = vec![&s.env, s.account.into_val(&s.env), to.into_val(&s.env), (50 * XLM).into_val(&s.env)];
    let ctx = execute(&s, &s.token, "transfer", inner);
    assert_eq!(enforce(&s, &ctx), refused(RingfenceError::NoCarrierStatus));
}

#[test]
fn signer_changes_and_policy_removal_need_a_clear_carrier() {
    let s = setup(Mode::Guard);
    let add = self_call(&s, "add_signer", Vec::new(&s.env));
    let remove_policy = self_call(&s, "remove_policy", Vec::new(&s.env));
    assert_eq!(enforce(&s, &add), refused(RingfenceError::NoCarrierStatus));
    assert_eq!(enforce(&s, &remove_policy), refused(RingfenceError::NoCarrierStatus));
    link_phone(&s);
    report_clean(&s);
    assert_eq!(enforce(&s, &add), Ok(()));
    assert_eq!(enforce(&s, &remove_policy), Ok(()));
}

#[test]
fn relinking_to_a_new_number_is_blocked_while_the_old_one_is_alarmed() {
    let s = setup(Mode::Guard);
    let registry = s.registry.address.clone();
    let link_args: Vec<Val> =
        vec![&s.env, s.account.into_val(&s.env), BytesN::from_array(&s.env, &[9; 32]).into_val(&s.env)];
    let relink = execute(&s, &registry, "link", link_args);

    // First link: always allowed, so new accounts can be set up.
    assert_eq!(enforce(&s, &relink), Ok(()));

    link_phone(&s);
    report_sim_swap(&s, NOW - 60);
    assert_eq!(enforce(&s, &relink), refused(RingfenceError::RecentSimSwap));
}

#[test]
fn recovery_rule_only_rotates_signers_when_clear() {
    let s = setup(Mode::Recovery);
    let add = self_call(&s, "add_signer", Vec::new(&s.env));
    assert_eq!(enforce(&s, &transfer(&s, XLM)), refused(RingfenceError::NotAllowedInRecovery));
    assert_eq!(enforce(&s, &add), refused(RingfenceError::NoCarrierStatus));
    link_phone(&s);
    report_sim_swap(&s, NOW - HOUR);
    assert_eq!(enforce(&s, &add), refused(RingfenceError::RecentSimSwap));
}

#[test]
fn install_validates_and_refuses_twice() {
    let s = setup(Mode::Guard);
    let registry = s.registry.address.clone();
    let res = s.policy.try_install(&params(&registry, Mode::Guard), &s.rule, &s.account);
    assert_eq!(res, Err(Ok(host_error(RingfenceError::AlreadyInstalled))));

    let other_rule = ContextRule { id: 1, ..s.rule.clone() };
    let bad = RingfenceParams { sim_cooldown_secs: 0, ..params(&registry, Mode::Guard) };
    let res = s.policy.try_install(&bad, &other_rule, &s.account);
    assert_eq!(res, Err(Ok(host_error(RingfenceError::InvalidParams))));
}

#[test]
fn uninstalled_rule_is_refused() {
    let s = setup(Mode::Guard);
    s.policy.uninstall(&s.rule, &s.account);
    assert_eq!(enforce(&s, &transfer(&s, XLM)), refused(RingfenceError::NotInstalled));
    assert_eq!(s.policy.params(&s.account, &0), None);
}

// The tests above approve every signature (mock_all_auths). These check what
// the policy actually asks for.

#[test]
fn the_policy_asks_for_the_accounts_own_authorization_and_nothing_else() {
    let s = setup(Mode::Guard);
    let ctx = transfer(&s, XLM);
    s.policy.enforce(&ctx, &s.signers, &s.rule, &s.account);
    let args: Vec<soroban_sdk::Val> =
        (ctx.clone(), s.signers.clone(), s.rule.clone(), s.account.clone()).into_val(&s.env);
    assert_eq!(
        s.env.auths(),
        std::vec![(
            s.account.clone(),
            AuthorizedInvocation {
                function: AuthorizedFunction::Contract((s.policy.address.clone(), symbol_short!("enforce"), args)),
                sub_invocations: std::vec![],
            }
        )]
    );
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn nobody_else_can_run_the_policy_for_an_account() {
    let s = setup(Mode::Guard);
    // Stop approving signatures: from here on the account hasn't signed anything.
    s.env.set_auths(&[]);
    s.policy.enforce(&transfer(&s, XLM), &s.signers, &s.rule, &s.account);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn nobody_else_can_install_ringfence_for_an_account() {
    let s = setup(Mode::Guard);
    let other_rule = ContextRule { id: 1, ..s.rule.clone() };
    s.env.set_auths(&[]);
    s.policy.install(&params(&s.registry.address, Mode::Guard), &other_rule, &s.account);
}

#[test]
#[should_panic(expected = "Error(Auth, InvalidAction)")]
fn nobody_else_can_remove_ringfence_from_an_account() {
    let s = setup(Mode::Guard);
    s.env.set_auths(&[]);
    s.policy.uninstall(&s.rule, &s.account);
}
