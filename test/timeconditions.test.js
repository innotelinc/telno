/**
 * Time conditions: business hours stated in the dialplan, zone and all.
 *
 * GotoIfTime takes five arguments when the zone is written into it — range,
 * weekdays, month days, months, zone — and the zone is the part that matters:
 * without it a range means whatever clock the switch happens to run, which is a
 * different question on an engine started with TZ=America/New_York while
 * /etc/localtime is Etc/UTC. These cases pin the resolution order (the group's
 * own zone, then `telephony.timezone`, then no argument and a warning), tie the
 * condition to the number it is dialled by, and hold the destinations to the
 * one thing the dialplan can jump to: a number in `internal`.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-timecond-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_ } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
  ['ext_reception', '101', 'Reception']
);

/** The platform-wide zone a group falls back to. */
const setDefaultZone = (zone) =>
  db_.run(
    "INSERT INTO settings (key, value) VALUES ('telephony.timezone', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [zone]
  );
const clearDefaultZone = () =>
  db_.run("DELETE FROM settings WHERE key = 'telephony.timezone'");

const addGroup = (id, name, ranges, timezone = '') =>
  db_.run('INSERT INTO time_groups (id, name, ranges, timezone) VALUES (?, ?, ?, ?)', [
    id,
    name,
    JSON.stringify(ranges),
    timezone,
  ]);

const addCondition = (id, number, name, groupId, truth, falsey = '') =>
  db_.run(
    `INSERT INTO time_conditions (id, number, name, time_group_id, true_target, false_target)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, number, name, groupId, truth, falsey]
  );

const generate = () => {
  const warnings = [];
  const files = generateConfigs({ warnings });
  return { dialplan: files['extensions.conf'], warnings };
};

/** One context's body, its `[...]` heading excluded. */
function context(dialplan, name) {
  const lines = dialplan.split('\n');
  const start = lines.indexOf(`[${name}]`);
  assert.ok(start >= 0, `[${name}] exists`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith('['));
  return end === -1 ? rest : rest.slice(0, end);
}

test('a time group\'s own zone is written into GotoIfTime', () => {
  addGroup('grp_own', 'Business hours', [{ days: 'mon-fri', start: '09:00', end: '17:00' }], 'America/New_York');
  addCondition('tc_own', 8000, 'Office hours', 'grp_own', '101', '101');

  const { dialplan, warnings } = generate();
  assert.ok(
    context(dialplan, 'timecondition-8000').includes(
      ' same => n,GotoIfTime(09:00-17:00,mon-fri,*,*,America/New_York?tc-match)'
    ),
    'the range carries the group\'s zone'
  );
  assert.equal(warnings.length, 0, 'nothing was left out');
});

test('a group set to "system" inherits telephony.timezone', () => {
  setDefaultZone('America/Chicago');
  addGroup('grp_system', 'After hours', [{ days: 'sat', start: '10:00', end: '14:00' }], 'system');
  addCondition('tc_system', 8001, 'Saturday', 'grp_system', '101');

  const { dialplan } = generate();
  assert.ok(
    context(dialplan, 'timecondition-8001').join('\n').includes('GotoIfTime(10:00-14:00,sat,*,*,America/Chicago?tc-match)'),
    '"system" is not a zone, so the setting decides'
  );
});

test('a group with no zone at all still gets the setting', () => {
  setDefaultZone('America/Denver');
  addGroup('grp_bare', 'No zone', [{ days: 'mon', start: '08:00', end: '12:00' }], '');
  addCondition('tc_bare', 8002, 'Monday morning', 'grp_bare', '101');

  const { dialplan } = generate();
  assert.ok(
    context(dialplan, 'timecondition-8002').join('\n').includes('GotoIfTime(08:00-12:00,mon,*,*,America/Denver?tc-match)')
  );
});

test('two groups in different zones produce different lines', () => {
  setDefaultZone('America/Chicago');
  addGroup('grp_east', 'East', [{ days: 'mon-fri', start: '09:00', end: '17:00' }], 'America/New_York');
  addGroup('grp_west', 'West', [{ days: 'mon-fri', start: '09:00', end: '17:00' }], 'America/Los_Angeles');
  addCondition('tc_east', 8003, 'East hours', 'grp_east', '101');
  addCondition('tc_west', 8004, 'West hours', 'grp_west', '101');

  const { dialplan } = generate();
  const east = context(dialplan, 'timecondition-8003').join('\n');
  const west = context(dialplan, 'timecondition-8004').join('\n');
  assert.ok(east.includes('*,*,America/New_York?tc-match'));
  assert.ok(west.includes('*,*,America/Los_Angeles?tc-match'));
  assert.notEqual(east, west, 'the same hours in two zones are two conditions');
});

test('a zone Asterisk cannot resolve is dropped and reported, not written through', () => {
  clearDefaultZone();
  addGroup('grp_typo', 'Typo', [{ days: 'mon', start: '09:00', end: '17:00' }], 'America/Nowhere');
  addCondition('tc_typo', 8005, 'Typo hours', 'grp_typo', '101');

  const { dialplan, warnings } = generate();
  assert.ok(!dialplan.includes('America/Nowhere'), 'the unresolvable name never reaches a dialplan line');
  assert.ok(
    context(dialplan, 'timecondition-8005').join('\n').includes('GotoIfTime(09:00-17:00,mon,*,*?tc-match)'),
    'the range is still emitted, with no zone argument'
  );
  assert.ok(
    warnings.some((w) => w.includes('8005') && w.includes('timezone')),
    'the operator is told the switch clock decides'
  );
});

test('UTC is a real zone, so it is kept rather than treated as unset', () => {
  clearDefaultZone();
  addGroup('grp_utc', 'UTC', [{ days: 'mon-fri', start: '00:00', end: '23:59' }], 'UTC');
  addCondition('tc_utc', 8006, 'Around the clock', 'grp_utc', '101');

  const { dialplan, warnings } = generate();
  assert.ok(context(dialplan, 'timecondition-8006').join('\n').includes('*,*,UTC?tc-match'));
  assert.ok(!warnings.some((w) => w.includes('8006')), 'UTC is not a missing zone');
});

test('the condition is dialable and its context jumps to a number in [internal]', () => {
  addGroup('grp_hop', 'Hop', [{ days: 'mon-fri', start: '09:00', end: '17:00' }], 'UTC');
  addCondition('tc_hop', 8007, 'Reception by day', 'grp_hop', '101', '102');

  const { dialplan } = generate();
  assert.ok(
    context(dialplan, 'internal').includes('exten => 8007,1,Goto(timecondition-8007,s,1)'),
    'the code is an entry point in [internal], like an IVR'
  );
  const body = context(dialplan, 'timecondition-8007');
  assert.ok(body.some((line) => line.includes('NoOp(Time condition Reception by day)')));
  assert.ok(body.includes(' same => n,Goto(internal,102,1)'), 'outside the hours');
  assert.ok(body.includes(' same => n(tc-match),Goto(internal,101,1)'), 'inside the hours');
});

test('a missing destination hangs up instead of jumping nowhere', () => {
  addGroup('grp_empty', 'Empty', [{ days: 'mon', start: '09:00', end: '17:00' }], 'UTC');
  addCondition('tc_empty', 8008, 'No destinations', 'grp_empty', '');

  const body = context(generate().dialplan, 'timecondition-8008');
  assert.ok(!body.some((line) => line.includes('Goto(internal,,')), 'no empty Goto target');
  assert.equal(body.filter((line) => line.includes('Hangup()')).length, 2, 'both paths end the call');
});

test('a condition with no group is always open', () => {
  addCondition('tc_open', 8009, 'Always', null, '101', '102');

  const body = context(generate().dialplan, 'timecondition-8009');
  assert.ok(!body.some((line) => line.includes('GotoIfTime')), 'no hours, no test');
  assert.ok(body.includes(' same => n,Goto(internal,101,1)'), 'it goes where a match would have gone');
  assert.ok(!body.includes(' same => n,Goto(internal,102,1)'), 'the closed destination is unreachable');
});

test('a number that already answers is not written twice', () => {
  db_.run(
    'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
    ['ext_sales', '8010', 'Sales']
  );
  addGroup('grp_clash', 'Clash', [{ days: 'mon', start: '09:00', end: '17:00' }], 'UTC');
  addCondition('tc_clash', 8010, 'Same number', 'grp_clash', '101');

  const { dialplan, warnings } = generate();
  const entries = context(dialplan, 'internal').filter((line) => line.startsWith('exten => 8010,1'));
  assert.equal(entries.length, 1, 'exactly one entry answers 8010');
  assert.ok(entries[0].includes('NoOp(Call'), 'the line keeps its number');
  assert.ok(
    warnings.some((w) => w.includes('8010') && w.includes('reuses')),
    'the clash is reported'
  );
  assert.ok(!dialplan.includes('[timecondition-8010]'), 'no context is emitted for it');
});

test('a range that is not HH:MM is skipped and reported', () => {
  addGroup('grp_bad', 'Bad range', [{ days: 'mon', start: '9:00', end: '17:00' }], 'UTC');
  addCondition('tc_bad', 8011, 'Bad range', 'grp_bad', '101', '102');

  const { dialplan, warnings } = generate();
  const body = context(dialplan, 'timecondition-8011');
  assert.ok(!body.some((line) => line.includes('GotoIfTime')), 'nothing was written for it');
  assert.ok(body.includes(' same => n,Goto(internal,101,1)'), 'with no usable range the condition is open');
  assert.ok(warnings.some((w) => w.includes('8011') && w.includes('HH:MM')));
});

test('a disabled condition is not generated at all', () => {
  addGroup('grp_off', 'Off', [{ days: 'mon', start: '09:00', end: '17:00' }], 'UTC');
  db_.run(
    `INSERT INTO time_conditions (id, number, name, time_group_id, true_target, false_target, enabled)
     VALUES (?, ?, ?, ?, ?, ?, 0)`,
    ['tc_off', 8012, 'Switched off', 'grp_off', '101', '102']
  );

  const { dialplan } = generate();
  assert.ok(!dialplan.includes('timecondition-8012'));
  assert.ok(!context(dialplan, 'internal').some((line) => line.startsWith('exten => 8012,1')));
});
