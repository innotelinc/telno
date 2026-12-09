/**
 * The account plan a DP750 base is given.
 *
 * The point of these tests is the map, not the formatting: a wrong stride writes
 * a working line's credentials onto the wrong account, which registers nothing
 * and says nothing. So each field's parameter number is asserted individually,
 * for both accounts, and the XML is checked to carry the same numbers.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ACCOUNTS,
  FIELDS,
  buildXml,
  describe,
  normalisePlan,
  valuesForAccount,
  valuesForPlan,
} from '../server/provisioning.mjs';

const line = (overrides = {}) => ({
  account: 1,
  label: 'Front desk',
  user: '201',
  authId: '201',
  password: 'sip-secret',
  server: '192.168.1.30',
  proxy: '192.168.1.30',
  ...overrides,
});

const plan = (lines = [line()]) => ({ lines, problems: [], port: 5060 });

test('account 1 writes the parameter numbers observed on the base', () => {
  const { values } = valuesForAccount(line());
  assert.deepEqual(values, {
    P47: '192.168.1.30',
    P48: '192.168.1.30',
    P4150: '0',
    P4060: '201',
    P4090: '201',
    P4120: 'sip-secret',
    P4180: 'Front desk',
  });
});

test('account 2 shifts by 700 for server and proxy, by one for credentials', () => {
  const { values } = valuesForAccount(line({ account: 2, user: '202', authId: '202', label: 'Store room' }));
  assert.equal(values.P747, '192.168.1.30', 'the server family is a 700 stride');
  assert.equal(values.P748, '192.168.1.30', 'the proxy family follows it');
  assert.equal(values.P4151, '1', 'the profile pointer walks by one');
  assert.equal(values.P4061, '202', 'the credential family walks by one');
  assert.equal(values.P4091, '202');
  assert.equal(values.P4121, 'sip-secret');
  assert.equal(values.P4181, 'Store room');
  // A naive single stride would land here, on account 1's fields.
  assert.equal(values.P47, undefined);
  assert.equal(values.P4060, undefined);
});

test('every field carries the evidence that justified it', () => {
  for (const field of FIELDS) {
    assert.ok(field.evidence, `${field.key} must say how its parameter number was established`);
    assert.equal(field.verified, true, `${field.key} is written, so it must be verified`);
  }
});

test('only accounts 1 and 2 are written', () => {
  assert.deepEqual(ACCOUNTS, [1, 2]);
  const built = valuesForPlan(plan([line(), line({ account: 2, user: '202' })]));
  assert.ok(built.values.P4060 && built.values.P4061);
  assert.equal(built.applied.length, 2);
});

test('the plan is normalised from what is on disk, with the registrar as default', () => {
  const normalised = normalisePlan(
    { accounts: [{ account: 1, name: 'Reception', user: '201', password: 'x' }] },
    { registrar: '192.168.1.30', port: 5060 }
  );
  assert.equal(normalised.problems.length, 0);
  assert.deepEqual(normalised.lines[0], {
    account: 1,
    label: 'Reception',
    user: '201',
    authId: '201',
    password: 'x',
    server: '192.168.1.30',
    proxy: '192.168.1.30',
  });
  assert.equal(normalised.port, 5060);
});

test('a plan with no accounts is refused, not applied as "leave it alone"', () => {
  const normalised = normalisePlan(null, { registrar: '192.168.1.30' });
  assert.equal(normalised.lines.length, 0);
  assert.equal(normalised.problems[0].severity, 'block');
});

test('an account the firmware cannot address is a blocking problem, not a silent skip', () => {
  const normalised = normalisePlan(
    { accounts: [line(), line({ account: 2, user: '202' }), line({ account: 3, user: '203' })] },
    { registrar: '192.168.1.30' }
  );
  assert.equal(normalised.lines.length, 2, 'accounts 1 and 2 still build');
  const problem = normalised.problems.find((entry) => /beyond what this console can address/.test(entry.message));
  assert.ok(problem, 'account 3 must be reported');
  assert.equal(problem.severity, 'block');
});

test('a missing server blocks the plan; a missing password only blocks serving it', () => {
  const normalised = normalisePlan(
    { accounts: [line({ password: '' }), line({ account: 2, user: '202', server: '', proxy: '' })] },
    { registrar: '' }
  );

  const password = normalised.problems.find((entry) => /password/.test(entry.field));
  assert.equal(password.severity, 'provision', 'apply may leave the base’s own password alone; provisioning may not');

  const server = normalised.problems.find((entry) => /server/.test(entry.field));
  assert.equal(server.severity, 'block');

  // A plan with no password still builds everything else, so a name or caller ID can
  // be corrected on a base whose secret this console has never seen.
  const { values } = valuesForPlan(normalised);
  assert.equal(values.P4120, undefined, 'an absent password is not written as an empty one');
  assert.equal(values.P4180, 'Front desk');
});

test('a duplicated account is refused', () => {
  const normalised = normalisePlan({ accounts: [line(), line()] }, { registrar: '192.168.1.30' });
  assert.ok(normalised.problems.some((entry) => /more than once/.test(entry.message)));
});

test('the provisioning file carries the parameters, addressed by MAC', () => {
  const xml = buildXml(plan(), { mac: 'c0:74:ad:39:07:06', product: 'Telno DP7502026' });
  assert.match(xml, /<gs_provision version="1">/);
  assert.match(xml, /<mac>C074AD390706<\/mac>/);
  assert.match(xml, /<P47>192\.168\.1\.30<\/P47>/);
  assert.match(xml, /<P4060>201<\/P4060>/);
  assert.match(xml, /<P4150>0<\/P4150>/);
  assert.match(xml, /Generated by Telno DP7502026/);
});

test('values are XML-escaped, so a label cannot break the file', () => {
  const xml = buildXml(plan([line({ label: 'Desk & <Co>' })]), { mac: '00:0b:82:11:22:33' });
  assert.match(xml, /<P4180>Desk &amp; &lt;Co&gt;<\/P4180>/);
});

test('a removed account is cleared by the apply, not merely dropped from the plan', () => {
  const normalised = normalisePlan({ accounts: [], disabledAccounts: [2] }, { registrar: '192.168.1.30' });
  assert.deepEqual(normalised.problems, [], 'a plan whose only content is a removal is complete');
  assert.deepEqual(normalised.disabled, [2]);

  const { values, applied } = valuesForPlan(normalised);
  assert.equal(values.P4061, '', 'the caller ID is cleared');
  assert.equal(values.P4091, '', 'the authenticate ID is cleared');
  assert.equal(values.P4121, '', 'the password is cleared');
  assert.equal(values.P747, '', 'the server is cleared');
  assert.equal(applied[0].cleared, true);
});

test('a configured line wins over a stale removal marker', () => {
  const normalised = normalisePlan({ accounts: [line({ account: 2 })], disabledAccounts: [2, 3] }, { registrar: '192.168.1.30' });
  assert.deepEqual(normalised.disabled, [], 're-adding a slot needs no second write to forget the marker');
  const { values } = valuesForPlan(normalised);
  assert.equal(values.P4061, '201');
});

test('the preview masks the password and still names its parameter', () => {
  const described = describe(plan());
  const password = described[0].fields.find((field) => field.key === 'password');
  assert.equal(password.value, '••••••');
  assert.equal(password.pvalue, 'P4120');
  assert.ok(!JSON.stringify(described).includes('sip-secret'), 'the secret must not be in the preview');
});
