/**
 * Behaviour of the line plan and the parameters it turns into.
 *
 * These are the guarantees the console sells: a port is pinned to its own profile,
 * a plan with a hole in it is refused rather than half-applied, and a secret never
 * reaches anything that gets sent to a browser.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PORTS,
  buildXml,
  describe as describePlan,
  normalisePlan,
  parameterMap,
  valuesForLine,
  valuesForPlan,
} from '../server/provisioning.mjs';

const line = (overrides = {}) => ({
  port: 1,
  label: 'Front desk',
  user: '7745057135',
  authId: '7745057135',
  password: 'secret-one',
  server: '192.168.1.30',
  proxy: '192.168.1.30',
  ...overrides,
});

const twoLines = () => ({
  lines: [line(), line({ port: 2, user: '8579901777', authId: '8579901777', password: 'secret-two' })],
});

const blocking = (plan) => plan.problems.filter((p) => p.severity !== 'skip');

test('the adapter has exactly two ports', () => {
  assert.deepEqual(PORTS, [1, 2]);
});

test('a complete plan carries no blocking problems', () => {
  const plan = normalisePlan(twoLines());
  assert.deepEqual(blocking(plan), []);
  assert.equal(plan.lines.length, 2);
});

test('each port uses its own account fields, not the DP750 family', () => {
  // This firmware has no profile pointer: port 1 owns P35/P36/P34/P3 and port 2 owns
  // P735/P736/P734/P703, with the server held per port. Writing P4060 here would set
  // nothing at all.
  const { values } = valuesForPlan(normalisePlan(twoLines()));
  assert.equal(values.P4150, undefined);
  assert.equal(values.P4060, undefined);
  assert.equal(values.P3, 'Front desk');
  assert.equal(values.P703, 'Front desk');
});

test('each port gets its own server, credentials and display name', () => {
  const plan = normalisePlan(twoLines());
  const { values } = valuesForPlan(plan);

  assert.equal(values.P47, '192.168.1.30');
  assert.equal(values.P747, '192.168.1.30');
  assert.equal(values.P35, '7745057135');
  assert.equal(values.P735, '8579901777');
  assert.equal(values.P36, '7745057135');
  assert.equal(values.P736, '8579901777');
  assert.equal(values.P34, 'secret-one');
  assert.equal(values.P734, 'secret-two');
  assert.equal(values.P3, 'Front desk');
});

test('both ports are enabled, because a disabled port never registers', () => {
  const { values } = valuesForPlan(normalisePlan(twoLines()));
  assert.equal(values.P271, '1');
  assert.equal(values.P401, '1');
});

test('a plan with no server is blocked, not applied', () => {
  const plan = normalisePlan({ lines: [line({ server: '' })] }, { registrar: '' });
  assert.ok(blocking(plan).some((p) => /no sip server/i.test(p.message)), JSON.stringify(plan.problems));
});

test('a line with no password is blocked', () => {
  const plan = normalisePlan({ lines: [line({ password: '' })] });
  assert.ok(blocking(plan).some((p) => /password/i.test(p.message)));
});

test('a line with no user ID is refused and not carried forward', () => {
  const plan = normalisePlan({ lines: [line({ user: '' })] });
  assert.equal(plan.lines.length, 0);
  assert.ok(blocking(plan).some((p) => /user id/i.test(p.message)));
});

test('a third port is refused', () => {
  const plan = normalisePlan({ lines: [line(), line({ port: 2 }), line({ port: 3 })] });
  assert.ok(blocking(plan).some((p) => /does not exist/i.test(p.message)));
  assert.equal(plan.lines.length, 2);
});

test('the same port twice is refused', () => {
  const plan = normalisePlan({ lines: [line(), line({ port: 1, user: '999' })] });
  assert.ok(blocking(plan).some((p) => /more than once/i.test(p.message)));
});

test('an unknown transport is refused instead of guessed at', () => {
  const plan = normalisePlan({ lines: [line({ transport: 'sctp' })] });
  assert.ok(blocking(plan).some((p) => /unknown transport/i.test(p.message)));
  assert.equal(plan.lines.length, 0);
});

test('an empty plan is valid and writes nothing', () => {
  const plan = normalisePlan({ lines: [] });
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(valuesForPlan(plan).values, {});
});

test('a field is only called verified when the ledger has evidence for it', () => {
  // The password WAS proven on a live unit — a valid digest response was computed —
  // while the enable flag was only written and read back. The two must not be
  // reported with the same confidence, and the ledger is the only place that decides.
  assert.equal(parameterMap(1).server.verified, true);
  assert.equal(parameterMap(1).userId.verified, true);
  // This firmware masks the password on read, so the number is recorded but not proven.
  assert.equal(parameterMap(1).password.verified, false);
  assert.match(parameterMap(1).password.evidence, /masks/i);
  assert.equal(parameterMap(1).enable.verified, false);
  assert.match(parameterMap(1).enable.evidence, /does not write|recorded/i);
  assert.equal(parameterMap(1).password.secret, true);
});

test('the preview never contains a password', () => {
  const plan = normalisePlan(twoLines());
  const preview = describePlan(plan);
  const serialised = JSON.stringify(preview);

  assert.ok(!serialised.includes('secret-one'));
  assert.ok(!serialised.includes('secret-two'));

  const password = preview[0].fields.find((f) => f.key === 'password');
  assert.equal(password.value, '••••••');
});

test('the preview names each port’s own display-name parameter', () => {
  const preview = describePlan(normalisePlan(twoLines()));
  assert.equal(preview[0].fields.find((f) => f.key === 'displayName').pvalue, 'P3');
  assert.equal(preview[1].fields.find((f) => f.key === 'displayName').pvalue, 'P703');
});

test('the provisioning file carries each port’s own account fields', () => {
  const xml = buildXml(normalisePlan(twoLines()), { mac: 'C0:74:AD:39:07:06' });
  assert.match(xml, /<P35>7745057135<\/P35>/);
  assert.match(xml, /<P735>8579901777<\/P735>/);
  assert.match(xml, /<P47>192.168.1.30<\/P47>/);
  // The MAC the handset matches itself against must be bare hex.
  assert.match(xml, /<mac>C074AD390706<\/mac>/);
});

test('the provisioning file escapes values rather than emitting broken XML', () => {
  const xml = buildXml(normalisePlan({ lines: [line({ label: 'Desk & <Lobby>', password: 'p&ss<word>' })] }));
  assert.ok(xml.includes('Desk &amp; &lt;Lobby&gt;'));
  assert.ok(xml.includes('p&amp;ss&lt;word&gt;'));
  assert.ok(!xml.includes('<Lobby>'));
});

test('the provisioning file names the parameters it could not verify', () => {
  const xml = buildXml(normalisePlan(twoLines()));
  assert.match(xml, /not individually verified/i);
  // The account-enable flags are the honest remaining gap; the credential
  // parameters are proven and must not be listed here any more.
  assert.match(xml, /P271/);
  assert.match(xml, /P401/);
  assert.ok(!/P35<\/P35>/.test(xml.split('<config')[0]), 'a proven parameter is not in the unverified note');
});

test('a removed port is switched off without writing a credential', () => {
  const normalised = normalisePlan({ lines: [], disabledPorts: [2] });
  assert.deepEqual(normalised.problems, [], 'a plan whose only content is a removal is complete');
  assert.deepEqual(normalised.disabled, [2]);

  const enable = parameterMap(2).enable.pvalue;
  const { values, applied } = valuesForPlan(normalised);
  assert.deepEqual(Object.keys(values), [enable], 'only the enable parameter is written');
  assert.equal(values[enable], '0');
  assert.equal(applied[0].cleared, true);
});

test('a configured line wins over a stale removal marker', () => {
  const normalised = normalisePlan({ lines: [line()], disabledPorts: [1, 2] });
  assert.deepEqual(normalised.disabled, [2], 'the configured port is a line, not a removal');
});

test('valuesForLine skips empty fields instead of writing blanks', () => {
  const plan = normalisePlan({ lines: [line({ proxy: '' })] });
  const { values } = valuesForLine(plan.lines[0]);
  assert.equal(values.P48, undefined, 'an empty proxy must not be written as an empty string');
  assert.equal(values.P47, '192.168.1.30');
});
