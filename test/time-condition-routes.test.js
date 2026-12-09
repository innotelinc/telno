/**
 * Time conditions over HTTP: the rows an operator can now make.
 *
 * The two tables shipped with no way in but SQL, so business hours were an edit
 * made by hand on the box that runs the switch. These cases drive the routes a
 * screen will call — a group with ranges and a zone, a condition dialled by its
 * own number — and then read the dialplan that landed on disk, because a save
 * here is meant to be a live change rather than a row waiting for an Apply
 * button. The reload is the one part a machine without a switch cannot do, so
 * the file write is asserted and the AMI call is switched off.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-tc-routes-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';

// A certificate that already exists, so the apply does not stop to mint one:
// the softphone material is not what these tests are about.
mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const { db_ } = await import('../src/db/index.js');
const Fastify = (await import('fastify')).default;
const { errorHandler, forbidden } = await import('../src/lib/errors.js');
const telephonyRoutes = (await import('../src/routes/telephony.js')).default;

/** The signed-in operator, and the one thing these tests turn. */
let role = 'owner';
const account = { id: 'acc_operator', email: 'operator@example.test', role: 'owner' };

const app = Fastify();
// The console's own seam, stubbed: the routes ask for `authenticateAny` and
// `requireRole`, and the role is what decides whether a write is allowed.
app.decorate('authenticateAny', async (request) => {
  request.account = { ...account, role };
});
app.decorate('requireRole', (...roles) => async (request) => {
  if (!roles.includes(role)) throw forbidden(`Requires one of: ${roles.join(', ')}`);
  request.account = { ...account, role };
});
app.setErrorHandler(errorHandler);
await app.register(telephonyRoutes);

after(() => app.close());

const createGroup = (payload) => app.inject({ method: 'POST', url: '/time-groups', payload });
const createCondition = (payload) => app.inject({ method: 'POST', url: '/time-conditions', payload });
const readDialplan = () => readFileSync(join(configDir, 'extensions.conf'), 'utf8');
const items = async (url) => JSON.parse((await app.inject({ method: 'GET', url })).payload).items;

/** One context's body, its `[...]` heading excluded. */
function context(dialplan, name) {
  const lines = dialplan.split('\n');
  const start = lines.indexOf(`[${name}]`);
  assert.ok(start >= 0, `[${name}] exists`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith('['));
  return end === -1 ? rest : rest.slice(0, end);
}

test('a group and its condition saved over HTTP reach the dialplan', async () => {
  const created = await createGroup({
    name: 'Business hours',
    timezone: 'America/New_York',
    ranges: [{ days: 'mon-fri', start: '09:00', end: '17:00' }],
  });
  assert.equal(created.statusCode, 201);
  const saved = JSON.parse(created.payload);
  assert.deepEqual(saved.timeGroup.ranges, [{ days: 'mon-fri', start: '09:00', end: '17:00' }]);
  assert.equal(saved.timeGroup.timezone, 'America/New_York');
  assert.equal(saved.applied.written, true, 'the save wrote the switch configuration');

  const condition = await createCondition({
    number: 8000,
    name: 'Office hours',
    timeGroupId: saved.timeGroup.id,
    trueTarget: '101',
    falseTarget: '103',
  });
  assert.equal(condition.statusCode, 201);
  assert.equal(JSON.parse(condition.payload).applied.written, true);
  assert.equal(JSON.parse(condition.payload).timeCondition.number, 8000);

  const dialplan = readDialplan();
  assert.ok(
    dialplan.includes('exten => 8000,1,Goto(timecondition-8000,s,1)'),
    '8000 is dialled from [internal] like an IVR'
  );
  const body = context(dialplan, 'timecondition-8000');
  assert.ok(
    body.some((line) => line.includes('GotoIfTime(09:00-17:00,mon-fri,*,*,America/New_York?tc-match)')),
    'the hours were written with the group zone'
  );
  assert.ok(body.includes(' same => n(tc-match),Goto(internal,101,1)'), 'inside the hours');
  assert.ok(body.includes(' same => n,Goto(internal,103,1)'), 'outside them');
});

test('a range the dialplan cannot read is refused instead of stored', async () => {
  const badTime = await createGroup({ name: 'Loose hours', ranges: [{ days: 'mon', start: '9:00', end: '17:00' }] });
  assert.equal(badTime.statusCode, 400);
  assert.match(JSON.parse(badTime.payload).error.message, /HH:MM/);
  assert.equal(db_.get('SELECT id FROM time_groups WHERE name = ?', ['Loose hours']), undefined, 'nothing was stored');

  const badDays = await createGroup({ name: 'Loose days', ranges: [{ days: 'mon-fri-sat', start: '09:00', end: '17:00' }] });
  assert.equal(badDays.statusCode, 400);
  assert.match(JSON.parse(badDays.payload).error.message, /weekday/);
});

test('a zone Asterisk cannot resolve is refused while it is being typed', async () => {
  const res = await createGroup({ name: 'Typo zone', timezone: 'America/Nowhere', ranges: [] });
  assert.equal(res.statusCode, 400);
  assert.match(JSON.parse(res.payload).error.message, /timezone/);
});

test('a code a phone already answers cannot be taken by a condition', async () => {
  db_.run('INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)', [
    'ext_front_desk',
    '102',
    'Front desk',
  ]);

  const clash = await createCondition({ number: 102, trueTarget: '101' });
  assert.equal(clash.statusCode, 409);
  assert.match(JSON.parse(clash.payload).error.message, /already a phone/);

  // The column is an INTEGER, and the generator would dial 800 for 0800.
  const leadingZero = await createCondition({ number: '0800' });
  assert.equal(leadingZero.statusCode, 400);
  assert.match(JSON.parse(leadingZero.payload).error.message, /digits/);

  const duplicate = await createCondition({ number: 8000 });
  assert.equal(duplicate.statusCode, 409);
  assert.match(JSON.parse(duplicate.payload).error.message, /already exists/);
});

test('a condition cannot name a group that does not exist', async () => {
  const res = await createCondition({ number: 8010, timeGroupId: 'tgr_missing' });
  assert.equal(res.statusCode, 404);
});

test('changing the hours rewrites the dialplan the switch reads', async () => {
  const group = db_.get('SELECT id FROM time_groups WHERE name = ?', ['Business hours']);
  const res = await app.inject({
    method: 'PATCH',
    url: `/time-groups/${group.id}`,
    payload: { ranges: [{ days: 'sat', start: '10:00', end: '14:00' }] },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.payload).applied.written, true);

  const body = context(readDialplan(), 'timecondition-8000');
  assert.ok(
    body.some((line) => line.includes('GotoIfTime(10:00-14:00,sat,*,*,America/New_York?tc-match)')),
    'the new hours are live'
  );
  assert.ok(!body.some((line) => line.includes('09:00-17:00')), 'the old hours are gone');
});

test('a viewer cannot write either table', async () => {
  role = 'viewer';
  try {
    const before = db_.get('SELECT COUNT(*) AS n FROM time_groups').n;
    const res = await createGroup({ name: 'Sneaky hours', ranges: [] });
    assert.equal(res.statusCode, 403);
    assert.equal(db_.get('SELECT COUNT(*) AS n FROM time_groups').n, before, 'nothing was written');
  } finally {
    role = 'owner';
  }
});

test('the lists show what the switch was built from', async () => {
  const groups = await items('/time-groups');
  const group = groups.find((row) => row.name === 'Business hours');
  assert.deepEqual(group.ranges, [{ days: 'sat', start: '10:00', end: '14:00' }], 'ranges come back parsed');

  const conditions = await items('/time-conditions');
  const condition = conditions.find((row) => row.number === 8000);
  assert.equal(condition.name, 'Office hours');
  assert.equal(condition.timeGroupId, group.id);
  assert.equal(condition.enabled, true);
});

test('deleting a group leaves its condition open, not broken', async () => {
  const group = db_.get('SELECT id FROM time_groups WHERE name = ?', ['Business hours']);
  const res = await app.inject({ method: 'DELETE', url: `/time-groups/${group.id}` });
  assert.equal(res.statusCode, 200);
  assert.equal(JSON.parse(res.payload).applied.written, true);

  const body = context(readDialplan(), 'timecondition-8000');
  assert.ok(!body.some((line) => line.includes('GotoIfTime')), 'there are no hours left to test');
  assert.ok(body.includes(' same => n,Goto(internal,101,1)'), 'the call still goes where a match went');

  const condition = (await items('/time-conditions')).find((row) => row.number === 8000);
  assert.equal(condition.timeGroupId, '', 'the condition says it has no group');
});

test('deleting a condition takes its entry point out of [internal]', async () => {
  const condition = db_.get('SELECT id FROM time_conditions WHERE number = ?', [8000]);
  const res = await app.inject({ method: 'DELETE', url: `/time-conditions/${condition.id}` });
  assert.equal(res.statusCode, 200);

  const dialplan = readDialplan();
  assert.ok(!dialplan.includes('timecondition-8000'), 'the context is gone');
  assert.ok(!dialplan.includes('exten => 8000,1'), 'and so is the code that dialled it');
});
