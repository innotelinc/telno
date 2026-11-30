/**
 * Writing a carrier plan into a real database.
 *
 * `buildCarrierPlan` is pure and pinned in carrier-setup.test.js; what this file
 * covers is `applyCarrierPlan`, which is what makes a second run safe: the
 * records one carrier form describes must not be duplicated, and a corrected
 * password, host or username has to reach the trunk that already registers.
 *
 * The database is a temp file of this test's own: the console's /data database
 * must never be opened by a test run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'carrier-plan-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = join(dir, 'console.db');

// Imported after the path is set, because db.js reads it once, at load.
const { ensureSchema, getDb } = await import('../server/db.js');
const { applyCarrierPlan, buildCarrierPlan } = await import('../server/carrier-setup.js');

ensureSchema();
const db = getDb();

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
const trunkRow = (name = 'voip_ms') => db.prepare('SELECT * FROM trunks WHERE name = ?').get(name);

test.beforeEach(() => {
  for (const table of ['inbound_routes', 'outbound_routes', 'dids', 'trunks', 'extensions']) {
    db.exec(`DELETE FROM ${table}`);
  }
});

/** The same fields the wizard posts, with whatever the test wants changed. */
const form = {
  label: 'VoIP.ms',
  host: 'atlanta.voip.ms',
  port: '5060',
  username: '123456_sub',
  secret: 'first-secret',
  numbers: '+1 413 264 2700, 413-555-0101',
  destination: '101'
};

const apply = (overrides = {}) => applyCarrierPlan(buildCarrierPlan({ ...form, ...overrides }).plan);

/** An extension, with the fields the wizard creates one with. */
function addExtension(extension, name, enabled = 1) {
  db.prepare(
    `INSERT INTO extensions (extension, name, secret, tech, voicemail, context, codecs, max_contacts, recording, ring_time, enabled)`
    + ` VALUES (?, ?, 'ext-secret', 'pjsip', 0, 'from-internal', 'ulaw,alaw', 3, 'never', 20, ?)`
  ).run(extension, name, enabled);
}

test('one form becomes a trunk, an outbound route, a DID and an inbound route per number', () => {
  const done = apply();

  assert.equal(done.trunk, 'created');
  assert.equal(done.outbound, 'created');
  assert.equal(count('trunks'), 1);
  assert.equal(count('outbound_routes'), 1);
  assert.equal(count('dids'), 2);
  assert.equal(count('inbound_routes'), 2);

  const trunk = trunkRow();
  assert.equal(trunk.host, 'atlanta.voip.ms');
  assert.equal(trunk.username, '123456_sub');
  assert.equal(trunk.secret, 'first-secret');
  assert.equal(trunk.registration, 1);

  // Tag lists are stored the way the entity layer stores them, not as JS arrays:
  // node:sqlite cannot bind an array, so this is also a regression pin.
  const route = db.prepare("SELECT * FROM outbound_routes WHERE name = 'VoIP.ms outbound'").get();
  assert.equal(route.trunks, 'voip_ms');
  assert.equal(route.patterns, '_1NXXNXXXXXX,_NXXNXXXXXX');

  const did = db.prepare("SELECT * FROM dids WHERE number = '14132642700'").get();
  assert.equal(did.carrier, 'voip_ms');
  assert.equal(did.enabled, 1);

  assert.deepEqual(
    db.prepare('SELECT destination FROM inbound_routes ORDER BY did').all().map((r) => r.destination),
    ['101', '101']
  );
});

test('running the same form again duplicates nothing', () => {
  apply();
  const second = apply();

  assert.equal(second.trunk, 'updated');
  assert.equal(second.outbound, 'kept');
  assert.deepEqual(second.dids.map((d) => d.state), ['kept', 'kept']);
  assert.deepEqual(second.inbound.map((r) => r.state), ['kept', 'kept']);

  assert.equal(count('trunks'), 1);
  assert.equal(count('outbound_routes'), 1);
  assert.equal(count('dids'), 2);
  assert.equal(count('inbound_routes'), 2);
});

test('a re-run with a corrected password and host updates the trunk that registers', () => {
  apply();
  const before = trunkRow();

  const done = apply({ host: 'nyc.voip.ms', username: '123456_main', secret: 'second-secret' });

  assert.equal(done.trunk, 'updated');
  assert.equal(count('trunks'), 1);
  const trunk = trunkRow();
  // The same record, corrected — not a second trunk beside the one that registers.
  assert.equal(trunk.id, before.id);
  assert.equal(trunk.host, 'nyc.voip.ms');
  assert.equal(trunk.username, '123456_main');
  assert.equal(trunk.secret, 'second-secret');
});

test('a re-run without a password keeps the one the trunk already has', () => {
  apply();
  const done = apply({ host: 'nyc.voip.ms', secret: '' });

  assert.equal(done.trunk, 'updated');
  const trunk = trunkRow();
  assert.equal(trunk.host, 'nyc.voip.ms');
  assert.equal(trunk.secret, 'first-secret');
});

test('an empty destination lands the numbers on the first enabled extension', () => {
  addExtension(100, 'Old line', 1);
  addExtension(101, 'Reception', 1);
  addExtension(102, 'Retired', 0);

  const done = apply({ destination: '' });

  assert.equal(done.destination, '100');
  assert.equal(
    db.prepare("SELECT destination FROM inbound_routes WHERE did = '14132642700'").get().destination,
    '100'
  );
});

test('with no extension to land on, the inbound routes are skipped and counted', () => {
  const done = apply({ destination: '' });

  assert.equal(done.destination, '');
  assert.equal(done.inboundSkipped, 2);
  assert.equal(count('inbound_routes'), 0);
  // The numbers are still recorded: what is missing is where they ring.
  assert.equal(count('dids'), 2);
});
