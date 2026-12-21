import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_GUARD, describeCheck, explainError, explainRefusal, verdict, type CarrierStatus } from './verdict.ts';

const NOW = 1_800_000_000;
const clean: CarrierStatus = { simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt: NOW - 60 };

describe('verdict', () => {
  it('starts with no check', () => {
    assert.equal(verdict(NOW, null, DEFAULT_GUARD).state, 'none');
  });

  it('is clear after a fresh clean check', () => {
    assert.equal(verdict(NOW, clean, DEFAULT_GUARD).state, 'clear');
  });

  it("doesn't say no swap was reported when an old one was", () => {
    const old = { ...clean, simSwapAt: NOW - 5 * 86_400, simWindowSecs: 315_360_000 };
    assert.equal(verdict(NOW, old, DEFAULT_GUARD).detail, 'No swap inside the cooldowns. Everything goes through.');
    assert.equal(verdict(NOW, clean, DEFAULT_GUARD).detail, 'No SIM or device swap reported. Everything goes through.');
  });

  it('goes stale after the max age', () => {
    assert.equal(verdict(NOW, { ...clean, checkedAt: NOW - 11 * 60 }, DEFAULT_GUARD).state, 'stale');
  });

  it('locks after a SIM swap until the cooldown ends', () => {
    const v = verdict(NOW, { ...clean, simSwapAt: NOW - 3600 }, DEFAULT_GUARD);
    assert.equal(v.state, 'locked');
    assert.ok(v.state === 'locked' && v.cause === 'sim' && v.until === NOW - 3600 + 72 * 3600);
    assert.equal(verdict(NOW, { ...clean, simSwapAt: NOW - 72 * 3600 }, DEFAULT_GUARD).state, 'clear');
  });

  it('locks after a device swap', () => {
    const v = verdict(NOW, { ...clean, deviceSwapAt: NOW - 60 }, DEFAULT_GUARD);
    assert.ok(v.state === 'locked' && v.cause === 'device');
  });

  it("flags a carrier that can't vouch", () => {
    assert.equal(verdict(NOW, { ...clean, simWindowSecs: 0 }, DEFAULT_GUARD).state, 'cannot-vouch');
  });
});

describe('describeCheck', () => {
  // What the GSMA sandbox reported for +155500010: a SIM change five days back, with the date given.
  const oldSwap = { ...clean, simSwapAt: NOW - 5 * 86_400, simWindowSecs: 315_360_000 };

  it("calls an old swap old, and says it's past the cooldown", () => {
    assert.equal(
      describeCheck(NOW, oldSwap, DEFAULT_GUARD),
      'The last SIM swap was 5 days ago, past the 72-hour cooldown, so nothing is held.',
    );
    const both = describeCheck(NOW, { ...oldSwap, deviceSwapAt: NOW - 3 * 86_400 }, DEFAULT_GUARD);
    assert.equal(
      both,
      'The last SIM swap was 5 days ago and the last new device was 3 days ago, both past their cooldowns, so nothing is held.',
    );
  });

  it('says a recent swap locks large moves, and for how long', () => {
    assert.equal(
      describeCheck(NOW, { ...clean, simSwapAt: NOW - 2 * 3600 }, DEFAULT_GUARD),
      'The carrier reported a SIM swap 2 hours ago, so large moves stay locked for 72 hours after it.',
    );
    const device = describeCheck(NOW, { ...clean, deviceSwapAt: NOW - 600 }, DEFAULT_GUARD);
    assert.match(device, /new device 10 minutes ago.*24 hours/);
  });

  it("keeps the plain wording for a clean line, and names a carrier that won't vouch", () => {
    assert.equal(describeCheck(NOW, clean, DEFAULT_GUARD), 'No SIM or device swap reported.');
    assert.match(describeCheck(NOW, { ...clean, simWindowSecs: 0 }, DEFAULT_GUARD), /didn't vouch/);
  });
});

describe('explainError', () => {
  it('reads contract codes out of simulation messages', () => {
    const e = explainError(new Error('HostError: Error(Contract, #3907) ... diagnostic events'));
    assert.equal(e.code, 3907);
    assert.match(e.title, /SIM swapped/);
  });

  it('reads the kit’s decoded contractCode', () => {
    assert.equal(explainError({ contractCode: 3904, message: 'x' }).code, 3904);
  });

  it('explains a closed or timed-out passkey prompt', () => {
    const webauthn = new Error(
      'The operation either timed out or was not allowed. See: https://www.w3.org/TR/webauthn-2/#sctn-privacy-considerations-client.',
    );
    webauthn.name = 'NotAllowedError';
    assert.equal(explainError(webauthn).title, 'Passkey prompt closed or timed out');
  });

  it('explains a wrong link code', () => {
    assert.equal(explainError(new Error('That code is wrong. Check it and try again.')).title, 'Wrong code');
    assert.equal(explainError(new Error('A code is 4 to 10 letters or digits')).title, 'Wrong code');
  });

  it('tells a wrong code from one that ran out, and an outage from both', () => {
    // How the app's oracle client throws: the message, plus the oracle's code.
    const oracleError = (code: string, message: string) => Object.assign(new Error(message), { code });
    const said = (code: string, message = 'from the oracle') => explainError(oracleError(code, message)).title;
    assert.equal(said('BAD_CODE'), 'Wrong code');
    assert.equal(said('CODE_EXPIRED'), 'Code expired');
    assert.equal(said('CODE_USED_UP'), 'Too many wrong tries');
    const refused = explainError(oracleError('NUMBER_REFUSED', 'A Twilio trial account only texts numbers verified on that account.'));
    assert.deepEqual([refused.title, refused.detail], ["This number can't get a code", 'A Twilio trial account only texts numbers verified on that account.']);
    assert.equal(said('NUMBER_UNKNOWN'), "The operator doesn't know this number");
    assert.equal(said('OPERATOR_BUSY'), 'Operator busy');
    assert.equal(said('CARRIER_UNAVAILABLE'), "The operator didn't answer");
    assert.equal(said('CODE_STORE_UNAVAILABLE'), 'Codes are paused');
    // The oracle says how long to wait, so that message is shown as it is.
    const wait = explainError(oracleError('TOO_MANY_CODES', 'Too many codes for this number or wallet. Try again in 30 seconds.'));
    assert.deepEqual([wait.title, wait.detail], ['Too many codes', 'Too many codes for this number or wallet. Try again in 30 seconds.']);
  });

  it("explains the oracle's rate limit", () => {
    const e = explainError(new Error('Too many requests to the oracle. Wait a minute and try again.'));
    assert.equal(e.title, 'Too many requests');
    assert.match(e.detail, /Wait a minute/);
  });

  it('explains a lost wallet connection', () => {
    const e = new Error('Wallet not connected');
    e.name = 'WalletNotConnectedError';
    assert.equal(explainError(e).title, 'Wallet not connected');
    assert.match(explainError(new Error('[WALLET_NOT_CONNECTED] Wallet must be connected to sign a transaction')).detail, /reconnect/);
  });

  it('keeps contract codes ahead of everything else', () => {
    assert.equal(explainError(new Error('Wallet not connected Error(Contract, #3907)')).code, 3907);
  });

  it("explains a relay with no fee payer, even inside the kit's deploy error", () => {
    const e = explainError(new Error('Wallet deployment failed: This oracle has no fee payer yet. Run npm run setup:fee-payer, then restart it.'));
    assert.equal(e.title, "Fees can't be paid yet");
  });

  it('explains the relay rate limit', () => {
    assert.equal(explainError(new Error('[5002] Too many transactions for now. Wait a minute and try again.')).title, 'Too many transactions');
  });

  it('falls back to the raw message', () => {
    const e = explainError(new Error('network down'));
    assert.equal(e.code, null);
    assert.equal(e.detail, 'network down');
  });
});

describe('explainRefusal', () => {
  // What Smart Account Kit 0.11 throws when the policy refuses inside __check_auth.
  const authFailed = new Error('[5001] Re-simulation failed: HostError: Error(Auth, InvalidAction)');

  it('names a SIM swap lock as #3907', () => {
    const e = explainRefusal(authFailed, NOW, { ...clean, simSwapAt: NOW - 120 }, DEFAULT_GUARD, 5);
    assert.equal(e.code, 3907);
    assert.match(e.title, /SIM swapped/);
  });

  it('names a device swap lock as #3908', () => {
    assert.equal(explainRefusal(authFailed, NOW, { ...clean, deviceSwapAt: NOW - 60 }, DEFAULT_GUARD, 5).code, 3908);
  });

  it("names a carrier that can't vouch only for payments over the allowance", () => {
    const weak = { ...clean, simWindowSecs: 0 };
    assert.equal(explainRefusal(authFailed, NOW, weak, DEFAULT_GUARD, 50).code, 3909);
    assert.equal(explainRefusal(authFailed, NOW, weak, DEFAULT_GUARD, 5).code, null);
  });

  it("falls back to a plain refusal when the status doesn't explain it", () => {
    const e = explainRefusal(authFailed, NOW, clean, DEFAULT_GUARD, 5);
    assert.equal(e.code, null);
    assert.equal(e.title, "Refused by the wallet's rules");
  });

  it('keeps a decoded contract code over the status', () => {
    const e = explainRefusal(new Error('HostError: Error(Contract, #3906)'), NOW, { ...clean, simSwapAt: NOW - 60 }, DEFAULT_GUARD, 50);
    assert.equal(e.code, 3906);
  });

  it('leaves other errors to explainError', () => {
    const webauthn = new Error('The operation either timed out or was not allowed.');
    webauthn.name = 'NotAllowedError';
    const locked = { ...clean, simSwapAt: NOW - 60 };
    assert.equal(explainRefusal(webauthn, NOW, locked, DEFAULT_GUARD, 5).title, 'Passkey prompt closed or timed out');
  });
});
