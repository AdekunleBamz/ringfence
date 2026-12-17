//! Ringfence decision logic.
//!
//! The mobile network knows when a phone number moved to a new SIM card or a
//! new device. Ringfence turns that knowledge into an authorization rule for a
//! Stellar smart account: small payments flow freely, but anything that could
//! empty or take over the account needs a fresh carrier check that shows no
//! recent swap.
//!
//! This crate has no dependencies and no Soroban types, so the rules can be
//! read and tested on their own. The `ringfence-policy` contract maps Soroban
//! authorization contexts onto [`Op`] and calls [`guard`] or [`recovery`].

#![cfg_attr(not(test), no_std)]

/// Seconds in a UTC day. Daily allowances reset at each UTC midnight.
pub const DAY_SECS: u64 = 86_400;

/// How far ahead of the ledger clock a carrier check may be stamped before we
/// treat it as bogus. Covers ordinary clock drift between the oracle and the
/// network.
pub const MAX_CLOCK_SKEW_SECS: u64 = 300;

/// What the carrier oracle last reported for an account.
///
/// Times are Unix seconds. A swap time of 0 means the carrier reported no
/// change inside the window it is willing to vouch for.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CarrierStatus {
    /// Latest SIM change the carrier reported, or 0 if none in its window.
    pub sim_swap_at: u64,
    /// How far back the carrier vouches for "no SIM change" when
    /// `sim_swap_at` is 0 (CAMARA `monitoredPeriod`, in seconds). 0 means the
    /// carrier gave no date and no window, so it cannot vouch for anything.
    pub sim_window_secs: u64,
    /// Latest device change the carrier reported, or 0 if none known.
    /// Device swap support varies by operator, so this signal can only block,
    /// never vouch.
    pub device_swap_at: u64,
    /// When the oracle asked the carrier.
    pub checked_at: u64,
}

/// Timing rules installed with the policy.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// How long a SIM change keeps protected actions locked.
    pub sim_cooldown_secs: u64,
    /// How long a device change keeps protected actions locked. 0 disables it.
    pub device_cooldown_secs: u64,
    /// How old a carrier check may be and still count as fresh.
    pub max_status_age_secs: u64,
}

/// Why an action was refused. Each maps to one contract error code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Block {
    /// The account has no carrier check on record.
    NoCarrierStatus,
    /// The carrier check is stamped too far in the future.
    StatusFromFuture,
    /// The carrier check is older than `max_status_age_secs`.
    StaleCarrierStatus,
    /// The SIM changed inside the cooldown.
    RecentSimSwap,
    /// The device changed inside the cooldown.
    RecentDeviceSwap,
    /// The carrier did not vouch for a long enough SIM history.
    CarrierCannotVouch,
    /// A transfer or approve with a negative amount.
    NegativeAmount,
    /// A recovery signer tried something other than rotating signers.
    NotAllowedInRecovery,
}

/// What the smart account is being asked to authorize.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Op {
    /// A token `transfer` or `approve` that lets `amount` leave the account.
    Outflow { amount: i128 },
    /// Linking the account to a phone in the carrier registry.
    LinkPhone { already_linked: bool },
    /// Adding or removing a signer on the account itself.
    SignerRotation,
    /// Anything else: admin changes, DeFi calls, contract deployments.
    Other,
}

/// How much of a token already left the account today.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Allowance {
    /// What may leave per UTC day without a fresh carrier check.
    pub daily_limit: i128,
    /// What already left today.
    pub spent_today: i128,
}

/// The policy's answer.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// Allowed, nothing to record.
    Allow,
    /// Allowed outflow; store this as the new total for today.
    AllowOutflow { spent_today: i128 },
    /// Refused.
    Deny(Block),
}

/// The UTC day number for a timestamp, used to reset daily allowances.
pub fn day_index(now: u64) -> u64 {
    now / DAY_SECS
}

/// True when `swap_at` is a real swap time and less than `cooldown_secs` have
/// passed since it. A swap stamped in the future counts as just happened.
/// Comparing elapsed time (instead of adding the cooldown to the swap time)
/// keeps this correct right up to the end of the u64 range.
fn within_cooldown(now: u64, swap_at: u64, cooldown_secs: u64) -> bool {
    swap_at > 0 && now.saturating_sub(swap_at) < cooldown_secs
}

/// A swap the carrier reported inside the cooldown, whether or not the check
/// is still fresh. A known recent swap is reason enough to stop money moving.
pub fn known_recent_swap(now: u64, status: Option<CarrierStatus>, limits: &Limits) -> Option<Block> {
    let s = status?;
    if within_cooldown(now, s.sim_swap_at, limits.sim_cooldown_secs) {
        return Some(Block::RecentSimSwap);
    }
    if within_cooldown(now, s.device_swap_at, limits.device_cooldown_secs) {
        return Some(Block::RecentDeviceSwap);
    }
    None
}

/// Whether the carrier vouches, right now, that the number is safe to trust:
/// a fresh check, no swap inside the cooldowns, and enough SIM history.
pub fn carrier_clear(now: u64, status: Option<CarrierStatus>, limits: &Limits) -> Result<(), Block> {
    let s = status.ok_or(Block::NoCarrierStatus)?;
    if s.checked_at > now.saturating_add(MAX_CLOCK_SKEW_SECS) {
        return Err(Block::StatusFromFuture);
    }
    if now.saturating_sub(s.checked_at) > limits.max_status_age_secs {
        return Err(Block::StaleCarrierStatus);
    }
    if let Some(block) = known_recent_swap(now, status, limits) {
        return Err(block);
    }
    if s.sim_swap_at == 0 && s.sim_window_secs < limits.sim_cooldown_secs {
        return Err(Block::CarrierCannotVouch);
    }
    Ok(())
}

fn clear_or_deny(now: u64, status: Option<CarrierStatus>, limits: &Limits, allowed: Decision) -> Decision {
    match carrier_clear(now, status, limits) {
        Ok(()) => allowed,
        Err(block) => Decision::Deny(block),
    }
}

/// Rules for the owner's everyday rule.
///
/// * Outflows within the daily allowance pass, unless the carrier has
///   reported a recent swap (then the account locks down).
/// * Larger outflows, signer changes, re-linking the phone and any other call
///   need [`carrier_clear`].
/// * The first phone link passes, so a new account can be set up.
pub fn guard(now: u64, op: Op, allowance: Allowance, status: Option<CarrierStatus>, limits: &Limits) -> Decision {
    match op {
        Op::Outflow { amount } => {
            if amount < 0 {
                return Decision::Deny(Block::NegativeAmount);
            }
            if amount == 0 {
                return Decision::Allow;
            }
            let spent_today = allowance.spent_today.saturating_add(amount);
            if spent_today <= allowance.daily_limit {
                return match known_recent_swap(now, status, limits) {
                    Some(block) => Decision::Deny(block),
                    None => Decision::AllowOutflow { spent_today },
                };
            }
            clear_or_deny(now, status, limits, Decision::AllowOutflow { spent_today })
        }
        Op::LinkPhone { already_linked: false } => Decision::Allow,
        // Moving the account to a new number is how an attacker would dodge
        // the alarm on the old one, so it needs the old number to be clear.
        Op::LinkPhone { already_linked: true } => clear_or_deny(now, status, limits, Decision::Allow),
        Op::SignerRotation | Op::Other => clear_or_deny(now, status, limits, Decision::Allow),
    }
}

/// Rules for a phone-recovery rule: the recovery signer may only rotate
/// signers, and only while the carrier vouches for the number. Install it with
/// longer cooldowns than the guard rule.
pub fn recovery(now: u64, op: Op, status: Option<CarrierStatus>, limits: &Limits) -> Decision {
    match op {
        Op::SignerRotation => clear_or_deny(now, status, limits, Decision::Allow),
        _ => Decision::Deny(Block::NotAllowedInRecovery),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: u64 = 1_800_000_000;
    const HOUR: u64 = 3_600;
    const DAY: u64 = DAY_SECS;
    const XLM: i128 = 10_000_000;

    fn limits() -> Limits {
        Limits { sim_cooldown_secs: 72 * HOUR, device_cooldown_secs: 24 * HOUR, max_status_age_secs: 600 }
    }

    /// Checked a minute ago, no swaps, carrier vouches for 120 days.
    fn clean() -> Option<CarrierStatus> {
        Some(CarrierStatus { sim_swap_at: 0, sim_window_secs: 120 * DAY, device_swap_at: 0, checked_at: NOW - 60 })
    }

    fn with(f: impl FnOnce(&mut CarrierStatus)) -> Option<CarrierStatus> {
        let mut s = clean().unwrap();
        f(&mut s);
        Some(s)
    }

    fn room(spent: i128) -> Allowance {
        Allowance { daily_limit: 20 * XLM, spent_today: spent }
    }

    #[test]
    fn clean_fresh_status_is_clear() {
        assert_eq!(carrier_clear(NOW, clean(), &limits()), Ok(()));
    }

    #[test]
    fn missing_status_is_not_clear() {
        assert_eq!(carrier_clear(NOW, None, &limits()), Err(Block::NoCarrierStatus));
    }

    #[test]
    fn stale_status_is_not_clear() {
        let s = with(|s| s.checked_at = NOW - 601);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::StaleCarrierStatus));
        let s = with(|s| s.checked_at = NOW - 600);
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
    }

    #[test]
    fn status_from_the_future_is_rejected_beyond_skew() {
        let s = with(|s| s.checked_at = NOW + MAX_CLOCK_SKEW_SECS);
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
        let s = with(|s| s.checked_at = NOW + MAX_CLOCK_SKEW_SECS + 1);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::StatusFromFuture));
    }

    #[test]
    fn sim_swap_inside_cooldown_blocks_until_it_ends() {
        let s = with(|s| s.sim_swap_at = NOW - 2 * HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::RecentSimSwap));
        let s = with(|s| s.sim_swap_at = NOW - 72 * HOUR + 1);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::RecentSimSwap));
        let s = with(|s| s.sim_swap_at = NOW - 72 * HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
    }

    #[test]
    fn old_sim_swap_with_a_date_needs_no_window() {
        let s = with(|s| {
            s.sim_swap_at = NOW - 400 * DAY;
            s.sim_window_secs = 0;
        });
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
    }

    #[test]
    fn swap_date_in_the_future_counts_as_recent() {
        let s = with(|s| s.sim_swap_at = NOW + HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::RecentSimSwap));
    }

    #[test]
    fn device_swap_blocks_and_can_be_disabled() {
        let s = with(|s| s.device_swap_at = NOW - HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::RecentDeviceSwap));
        let no_device = Limits { device_cooldown_secs: 0, ..limits() };
        assert_eq!(carrier_clear(NOW, s, &no_device), Ok(()));
        let s = with(|s| s.device_swap_at = NOW - 25 * HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
    }

    #[test]
    fn carrier_must_vouch_for_at_least_the_cooldown() {
        let s = with(|s| s.sim_window_secs = 0);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::CarrierCannotVouch));
        let s = with(|s| s.sim_window_secs = 72 * HOUR - 1);
        assert_eq!(carrier_clear(NOW, s, &limits()), Err(Block::CarrierCannotVouch));
        let s = with(|s| s.sim_window_secs = 72 * HOUR);
        assert_eq!(carrier_clear(NOW, s, &limits()), Ok(()));
    }

    #[test]
    fn huge_timestamps_do_not_overflow() {
        let s = with(|s| {
            s.sim_swap_at = u64::MAX;
            s.checked_at = u64::MAX;
        });
        assert_eq!(carrier_clear(u64::MAX, s, &limits()), Err(Block::RecentSimSwap));
        assert_eq!(known_recent_swap(0, s, &limits()), Some(Block::RecentSimSwap));
    }

    #[test]
    fn small_outflow_passes_without_any_status() {
        let d = guard(NOW, Op::Outflow { amount: 5 * XLM }, room(0), None, &limits());
        assert_eq!(d, Decision::AllowOutflow { spent_today: 5 * XLM });
    }

    #[test]
    fn outflow_up_to_the_allowance_passes_even_with_stale_status() {
        let stale = with(|s| s.checked_at = NOW - 10 * DAY);
        let d = guard(NOW, Op::Outflow { amount: 15 * XLM }, room(5 * XLM), stale, &limits());
        assert_eq!(d, Decision::AllowOutflow { spent_today: 20 * XLM });
    }

    #[test]
    fn small_outflow_locks_down_after_a_reported_swap() {
        let swapped = with(|s| s.sim_swap_at = NOW - 60);
        let d = guard(NOW, Op::Outflow { amount: XLM }, room(0), swapped, &limits());
        assert_eq!(d, Decision::Deny(Block::RecentSimSwap));
        let device = with(|s| s.device_swap_at = NOW - 60);
        let d = guard(NOW, Op::Outflow { amount: XLM }, room(0), device, &limits());
        assert_eq!(d, Decision::Deny(Block::RecentDeviceSwap));
    }

    #[test]
    fn large_outflow_needs_a_clear_carrier() {
        let big = Op::Outflow { amount: 50 * XLM };
        assert_eq!(guard(NOW, big, room(0), clean(), &limits()), Decision::AllowOutflow { spent_today: 50 * XLM });
        assert_eq!(guard(NOW, big, room(0), None, &limits()), Decision::Deny(Block::NoCarrierStatus));
        let stale = with(|s| s.checked_at = NOW - 3_600);
        assert_eq!(guard(NOW, big, room(0), stale, &limits()), Decision::Deny(Block::StaleCarrierStatus));
        let swapped = with(|s| s.sim_swap_at = NOW - HOUR);
        assert_eq!(guard(NOW, big, room(0), swapped, &limits()), Decision::Deny(Block::RecentSimSwap));
    }

    #[test]
    fn many_small_outflows_add_up_to_a_large_one() {
        let d = guard(NOW, Op::Outflow { amount: 6 * XLM }, room(15 * XLM), None, &limits());
        assert_eq!(d, Decision::Deny(Block::NoCarrierStatus));
    }

    #[test]
    fn zero_and_negative_outflows() {
        assert_eq!(guard(NOW, Op::Outflow { amount: 0 }, room(0), None, &limits()), Decision::Allow);
        assert_eq!(
            guard(NOW, Op::Outflow { amount: -1 }, room(0), clean(), &limits()),
            Decision::Deny(Block::NegativeAmount)
        );
    }

    #[test]
    fn spent_total_saturates_instead_of_wrapping() {
        let d = guard(NOW, Op::Outflow { amount: i128::MAX }, room(i128::MAX), clean(), &limits());
        assert_eq!(d, Decision::AllowOutflow { spent_today: i128::MAX });
    }

    #[test]
    fn first_phone_link_is_free_but_relinking_needs_a_clear_old_number() {
        let first = Op::LinkPhone { already_linked: false };
        assert_eq!(guard(NOW, first, room(0), None, &limits()), Decision::Allow);
        let relink = Op::LinkPhone { already_linked: true };
        assert_eq!(guard(NOW, relink, room(0), clean(), &limits()), Decision::Allow);
        let swapped = with(|s| s.sim_swap_at = NOW - HOUR);
        assert_eq!(guard(NOW, relink, room(0), swapped, &limits()), Decision::Deny(Block::RecentSimSwap));
    }

    #[test]
    fn signer_changes_and_other_calls_need_a_clear_carrier() {
        for op in [Op::SignerRotation, Op::Other] {
            assert_eq!(guard(NOW, op, room(0), clean(), &limits()), Decision::Allow);
            assert_eq!(guard(NOW, op, room(0), None, &limits()), Decision::Deny(Block::NoCarrierStatus));
        }
    }

    #[test]
    fn recovery_only_rotates_signers_and_only_when_clear() {
        let week = Limits { sim_cooldown_secs: 7 * DAY, device_cooldown_secs: 3 * DAY, max_status_age_secs: 600 };
        assert_eq!(recovery(NOW, Op::SignerRotation, clean(), &week), Decision::Allow);
        let swapped = with(|s| s.sim_swap_at = NOW - 5 * DAY);
        assert_eq!(recovery(NOW, Op::SignerRotation, swapped, &week), Decision::Deny(Block::RecentSimSwap));
        assert_eq!(recovery(NOW, Op::SignerRotation, None, &week), Decision::Deny(Block::NoCarrierStatus));
        for op in [Op::Outflow { amount: XLM }, Op::Other, Op::LinkPhone { already_linked: true }] {
            assert_eq!(recovery(NOW, op, clean(), &week), Decision::Deny(Block::NotAllowedInRecovery));
        }
    }

    #[test]
    fn day_index_rolls_at_utc_midnight() {
        assert_eq!(day_index(DAY - 1), 0);
        assert_eq!(day_index(DAY), 1);
    }
}
