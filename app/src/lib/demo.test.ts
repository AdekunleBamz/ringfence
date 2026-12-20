import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { randomTestNumber } from './demo.ts';

describe('randomTestNumber', () => {
  it('makes an international number under +999 that the oracle accepts', () => {
    const n = randomTestNumber();
    assert.match(n, /^\+999 5\d{3} \d{5}$/);
    assert.match(n.replace(/\s/g, ''), /^\+[1-9]\d{6,14}$/);
  });

  it("stays clear of the mock operator's fixture numbers", () => {
    for (const r of [() => 0, () => 0.999999]) {
      assert.ok(!randomTestNumber(r).replace(/\s/g, '').startsWith('+9999999'));
    }
  });

  it('gives each wallet its own number', () => {
    const seen = new Set(Array.from({ length: 50 }, () => randomTestNumber()));
    assert.ok(seen.size >= 49);
  });
});
