/**
 * Emptying the system against a real database.
 *
 * The reset is deliberately narrow: it clears the record sets it is handed, it
 * cannot reach users, settings or the audit log, and its rebuild puts a carrier
 * back without needing the password retyped — the trunk record holds the only
 * copy, so it has to be read before the clear.
 *
 * The database is a temp file of this test's own; the console's /data database
 * must never be opened by a test run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'system-reset-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = join(dir, 'console.db');

// Imported after the path is set, because db.js reads it once, at load.
const { ensureSchema, getDb, getSetting, setSetting, audit } = await import('../server/db.js');
const { applyCarrierPlan, buildCarrierPlan, saveCarrierSettings } = await import('../server/carrier-setup.js');
const { resetSystem } = await import('../server/system-reset.js');

ensureSchema();
const db = getDb();

test.after(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const count = (table) => Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);

const carrierForm = {
  label: 'VoIP.ms',
  host: 'atlanta.voip.ms',
  port: '5060',
  username: '123456_sub',
  secret: 'trunk-password',
  numbers: '14132642700, 14135550101',
  destination: '101'
};

/** A switch with an extension, a carrier, a user, a setting and an audit row. */
function seed() {
  for (const table of ['inbound_routes', 'outbound_routes', 'dids', 'trunks', 'extensions', 'users', 'audit_log']) {
    db.exec(`DELETE FROM ${table}`);
  }
  db.exec("DELETE FROM settings WHERE key LIKE 'carrier_%'");

  db.prepare(
    "INSERT INTO users (username, name, email, role, enabled, password_hash) VALUES ('admin', 'Administrator', NULL, 'admin', 1, 'hash')"
  ).run();
  db.prepare(
    `INSERT INTO extensions (extension, name, secret, tech, voicemail, context, codecs, max_contacts, recording, ring_time, enabled)`
    + ` VALUES (101, 'Reception', 'ext-secret', 'pjsip', 0, 'from-internal', 'ulaw,alaw', 3, 'never', 20, 1)`
  ).run();
  setSetting('pbx_name', 'Kept PBX');
  audit({ actor: 'admin', action: 'seeded', entity: 'settings' });

  saveCarrierSettings(carrierForm);
  applyCarrierPlan(buildCarrierPlan(carrierForm).plan);
}

test('a reset clears the record sets it names and nothing else', () => {
  seed();

  const res = resetSystem({ clear: ['trunks', 'dids'] });

  assert.deepEqual(res.cleared, { trunks: 1, dids: 2 });
  assert.equal(res.clearedTotal, 3);
  assert.equal(res.rebuilt, null);
  assert.equal(count('trunks'), 0);
  assert.equal(count('dids'), 0);

  // Named nothing, so it stays: the operator clears routes when they mean to.
  assert.equal(count('inbound_routes'), 2);
  assert.equal(count('outbound_routes'), 1);
  assert.equal(count('extensions'), 1);

  // Unreachable from this path, whatever the body says.
  assert.equal(count('users'), 1);
  assert.equal(count('audit_log'), 1);
  assert.equal(getSetting('pbx_name'), 'Kept PBX');
});

test('a table name outside the list deletes nothing', () => {
  seed();

  const res = resetSystem({ clear: ['users', 'settings', 'audit_log', 'nonsense'] });

  assert.deepEqual(res.cleared, {});
  assert.equal(res.clearedTotal, 0);
  assert.equal(count('users'), 1);
  assert.equal(count('audit_log'), 1);
  assert.equal(getSetting('pbx_name'), 'Kept PBX');
  // The records the real table names would have touched are still there.
  assert.equal(count('trunks'), 1);
});

test('a rebuild after clearing the carrier records restores all four sets, password included', () => {
  seed();

  const res = resetSystem({
    clear: ['trunks', 'dids', 'inbound_routes', 'outbound_routes'],
    rebuild: true
  });

  assert.equal(res.rebuildError, null);
  assert.deepEqual(res.cleared, { trunks: 1, dids: 2, inbound_routes: 2, outbound_routes: 1 });
  assert.equal(res.rebuilt.trunk, 'created');

  assert.equal(count('trunks'), 1);
  assert.equal(count('dids'), 2);
  assert.equal(count('inbound_routes'), 2);
  assert.equal(count('outbound_routes'), 1);

  const trunk = db.prepare('SELECT * FROM trunks WHERE name = ?').get('voip_ms');
  assert.equal(trunk.host, 'atlanta.voip.ms');
  assert.equal(trunk.username, '123456_sub');
  // Read from the trunk record before it was deleted: the saved form has no
  // password, and a rebuild without one would leave a trunk that cannot register.
  assert.equal(trunk.secret, 'trunk-password');

  const inbound = db.prepare("SELECT destination FROM inbound_routes WHERE did = '14132642700'").get();
  assert.equal(inbound.destination, '101');
});

test('a rebuild that clears nothing updates its own records instead of duplicating them', () => {
  seed();

  const res = resetSystem({ clear: [], rebuild: true });

  assert.equal(res.rebuilt.trunk, 'updated');
  assert.equal(res.rebuilt.inbound.every((r) => r.state === 'kept'), true);
  assert.equal(count('trunks'), 1);
  assert.equal(count('dids'), 2);
  assert.equal(count('inbound_routes'), 2);
  assert.equal(db.prepare('SELECT secret FROM trunks WHERE name = ?').get('voip_ms').secret, 'trunk-password');
});

test('a rebuild with no saved carrier form says why and writes nothing', () => {
  seed();
  db.exec("DELETE FROM settings WHERE key LIKE 'carrier_%'");
  db.exec('DELETE FROM trunks');

  const res = resetSystem({ clear: ['trunks'], rebuild: true });

  assert.match(res.rebuildError, /host is required/);
  assert.equal(res.rebuilt, null);
  assert.equal(count('trunks'), 0);
  assert.equal(count('dids'), 2);
});
