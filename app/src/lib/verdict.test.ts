import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { DEFAULT_GUARD, explainError, verdict, type CarrierStatus } from './verdict.ts';

const NOW = 1_800_000_000;
const clean: CarrierStatus = { simSwapAt: 0, simWindowSecs: 120 * 86_400, deviceSwapAt: 0, checkedAt: NOW - 60 };

describe('verdict', () => {
  it('starts with no check', () => {
    assert.equal(verdict(NOW, null, DEFAULT_GUARD).state, 'none');
  });

  it('is clear after a fresh clean check', () => {
    assert.equal(verdict(NOW, clean, DEFAULT_GUARD).state, 'clear');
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

describe('explainError', () => {
  it('reads contract codes out of simulation messages', () => {
    const e = explainError(new Error('HostError: Error(Contract, #3907) ... diagnostic events'));
    assert.equal(e.code, 3907);
    assert.match(e.title, /SIM swapped/);
  });

  it('reads the kit’s decoded contractCode', () => {
    assert.equal(explainError({ contractCode: 3904, message: 'x' }).code, 3904);
  });

  it('falls back to the raw message', () => {
    const e = explainError(new Error('network down'));
    assert.equal(e.code, null);
    assert.equal(e.detail, 'network down');
  });
});
