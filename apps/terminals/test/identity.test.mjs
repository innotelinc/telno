/**
 * The verdict that stops a console reporting — or writing to — the wrong hardware.
 *
 * The cases here are the ones that actually happened: an HT802 console pointed at a
 * DP750 base, and a console with nothing to compare against. The first must fail; the
 * second must say it could not confirm anything rather than pass quietly.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { identityVerdict, refuseUnlessIdentity } from '../shared/identity.mjs';

test('an HT802 console pointed at a DP750 is a mismatch', () => {
  const verdict = identityVerdict({
    product: 'Telno HT8022026',
    expectedModel: 'HT802',
    model: 'DP750',
    mac: 'C074AD390706',
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.model.state, 'mismatch');
  assert.match(verdict.note, /DP750/);
  assert.match(verdict.note, /HT802/);
});

test('the product it fronts is a match, in either model spelling', () => {
  for (const model of ['HT802', 'ht802', 'HT802 V2']) {
    const verdict = identityVerdict({ expectedModel: 'HT802', model, mac: 'C074AD3ED820' });
    assert.equal(verdict.ok, true, model);
    assert.equal(verdict.model.state, 'match');
  }
});

test('a base that reports the build it is made from is still this product', () => {
  // The DP750 is a DP750 underneath and says so; that is not a mismatch.
  const verdict = identityVerdict({ expectedModel: 'DP750', model: 'DP750' });
  assert.equal(verdict.ok, true);
});

test('a MAC the console owns and the device denies is a mismatch', () => {
  const verdict = identityVerdict({
    expectedModel: 'HT802',
    model: 'HT802',
    expectedMac: 'C0:74:AD:3E:D8:20',
    mac: '00:0b:82:12:34:56',
  });

  assert.equal(verdict.ok, false);
  assert.equal(verdict.mac.state, 'mismatch');
  assert.match(verdict.note, /MAC/);
});

test('a matching MAC is accepted, punctuation and case aside', () => {
  const verdict = identityVerdict({ expectedMac: 'c0-74-ad-3e-d8-20', mac: 'C074AD3ED820' });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.mac.state, 'match');
});

test('nothing to compare is reported as unconfirmed, not as a pass', () => {
  const verdict = identityVerdict({ product: 'Telno HT8022026', expectedModel: 'HT802', model: '' });

  assert.equal(verdict.ok, true, 'an unreported model is not evidence of a mismatch');
  assert.equal(verdict.model.state, 'unknown');
  assert.equal(verdict.checked, true);
  assert.match(verdict.note, /cannot confirm/i);
});

test('a write is refused, in the console\u2019s own error type, when the vendor differs', () => {
  class DeviceError extends Error {
    constructor(message, { code, status } = {}) {
      super(message);
      this.code = code;
      this.status = status;
    }
  }

  const verdict = identityVerdict({ product: 'Telno HT8022026', expectedModel: 'HT802', model: 'DP750' });
  assert.throws(
    () => refuseUnlessIdentity(verdict, DeviceError, 'Telno HT8022026'),
    (error) => error instanceof DeviceError && error.status === 409 && error.code === 'identity' && /Nothing was written/.test(error.message)
  );
});

test('a write passes when the unit matches', () => {
  const verdict = identityVerdict({ expectedModel: 'HT802', model: 'HT802' });
  assert.equal(refuseUnlessIdentity(verdict, Error), verdict);
});
