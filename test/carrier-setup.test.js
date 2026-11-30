/**
 * The wizard writes a carrier as four record sets — trunk, outbound route, DID
 * rows and inbound routes — so the choice has to be turned into exactly those
 * rows, from one form, with the numbers cleaned up and the refusals named.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_PATTERNS, buildCarrierPlan, normaliseNumbers, trunkName
} from '../server/carrier-setup.js';

const form = {
  label: 'VoIP.ms',
  host: 'atlanta.voip.ms',
  port: '5060',
  username: '123456_sub',
  secret: 'not-a-real-secret',
  numbers: '+1 (413) 264-2700, 413-555-0101',
  destination: '101'
};

test('one carrier form becomes a trunk, a route, a DID and an inbound route per number', () => {
  const { plan, error } = buildCarrierPlan(form);
  assert.equal(error, undefined);

  assert.equal(plan.trunk.name, 'voip_ms');
  assert.equal(plan.trunk.host, 'atlanta.voip.ms');
  assert.equal(plan.trunk.username, '123456_sub');
  assert.equal(plan.trunk.registration, 1);

  assert.deepEqual(plan.outbound.trunks, ['voip_ms']);
  assert.deepEqual(plan.outbound.patterns, DEFAULT_PATTERNS);

  // Digits only: a number typed without a country code keeps the digits typed.
  assert.deepEqual(plan.dids.map((d) => d.number), ['14132642700', '4135550101']);
  assert.deepEqual(plan.dids.map((d) => d.carrier), ['voip_ms', 'voip_ms']);

  assert.deepEqual(plan.inbound.map((r) => r.did), ['14132642700', '4135550101']);
  assert.deepEqual(plan.inbound.map((r) => r.destination), ['101', '101']);
});

test('numbers lose their punctuation, repeat, and too-short entries', () => {
  // The same number written two ways is one DID; a number written with spaces
  // inside it stays whole; a short entry is dropped.
  assert.deepEqual(
    normaliseNumbers('+1 (413) 264-2700\n14132642700, (413) 555-0101\n12345'),
    ['14132642700', '4135550101']
  );
  // Two numbers on one line are two, not one long nonsense number.
  assert.deepEqual(
    normaliseNumbers('4132642700 4135550101'),
    ['4132642700', '4135550101']
  );
});

test('a carrier without a host, username or number is refused by name', () => {
  assert.match(buildCarrierPlan({ ...form, host: '' }).error, /host is required/);
  assert.match(buildCarrierPlan({ ...form, username: '  ' }).error, /username is required/);
  assert.match(buildCarrierPlan({ ...form, numbers: ',' }).error, /At least one number/);
});

test('the preset prefills the host, and the form may still override it', () => {
  const { plan } = buildCarrierPlan({ preset: 'voipms', username: 'u', numbers: '4132642700' });
  assert.equal(plan.trunk.host, 'atlanta.voip.ms');
  assert.equal(plan.trunk.port, 5060);

  const overridden = buildCarrierPlan({ preset: 'voipms', host: 'nyc.voip.ms', username: 'u', numbers: '4132642700' });
  assert.equal(overridden.plan.trunk.host, 'nyc.voip.ms');
});

test('trunk names stay valid and do not collide with one already taken', () => {
  assert.equal(trunkName('VoIP.ms'), 'voip_ms');
  assert.equal(trunkName('  Twilio SIP trunk!  '), 'twilio_sip_trunk');
  assert.equal(trunkName('voip.ms', ['voip_ms']), 'voip_ms_2');
  assert.equal(trunkName('voip.ms', ['voip_ms', 'voip_ms_2']), 'voip_ms_3');
});
