/**
 * The From header is two facts, not one.
 *
 * A carrier authenticates the From *user* — VoIP.ms wants its sub-account there
 * and answers 403 to a DID — while the callee sees the *caller ID*, which has to
 * be a number the account owns or the call is refused with 503. Writing the DID
 * into both is what made every outbound call and every fax fail, and the failure
 * looked like a carrier outage rather than a header.
 *
 * A fax DID with no handset of its own is not a modem either: if the estate has
 * a fax line, that machine should ring first.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-trunk-callerid-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

const trunkId = newId('trk_');
db_.run(
  `INSERT INTO trunks (id, name, provider, host, username, secret, from_user, enabled)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  [trunkId, 'voipms', 'voipms', 'newyork1.voip.ms', '235662_telnolab', 'test-secret', '4132642700']
);
db_.run('INSERT INTO extensions (id, extension, display_name, enabled) VALUES (?, ?, ?, 1)', [
  newId('ext_'),
  '102',
  'Fax (HT802)',
]);
db_.run(
  "INSERT INTO extensions (id, extension, display_name, enabled, scif, caller_id_mode, caller_id_number) VALUES (?, ?, ?, 1, 0, 'custom', '+14134210134')",
  [newId('ext_'), '501', 'Darnel Hunter']
);
const faxNumber = newId('num_');
db_.run("INSERT INTO numbers (id, e164, fax_mode) VALUES (?, ?, 'auto')", [faxNumber, '+17745057135']);
db_.run('UPDATE extensions SET number_id = ? WHERE extension = ?', [faxNumber, '102']);
const faxOnly = newId('num_');
db_.run("INSERT INTO numbers (id, e164, fax_mode) VALUES (?, ?, 'fax')", [faxOnly, '+17745057136']);

const pjsip = () => generateConfigs()['pjsip.conf'];
const dialplan = () => generateConfigs()['extensions.conf'];
const body = (text, name) => {
  const lines = text.split('\n');
  const start = lines.indexOf(`[${name}]`);
  assert.ok(start >= 0, `[${name}] exists`);
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('[')) break;
    out.push(lines[i]);
  }
  return out.join('\n');
};

test('a DID trunk leaves from_user unset so the name survives', () => {
  const endpoint = body(pjsip(), 'trunk-voipms-endpoint');
  assert.equal(/^from_user=/m.test(endpoint), false);
});

test('the trunk endpoint does not overwrite the incoming caller ID', () => {
  const endpoint = body(pjsip(), 'trunk-voipms-endpoint');
  assert.equal(/^callerid=/m.test(endpoint), false);
  assert.match(endpoint, /^trust_id_inbound=yes$/m);
});

test('outbound presents the line custom caller ID', () => {
  const outbound = body(dialplan(), 'outbound');
  assert.match(outbound, /Set\(CALLERID\(name\)=Telno\)/);
  assert.match(outbound, /TELNO_CID.*501.*Set\(CALLERID\(num\)=4134210134\)/);
});

test('a line without a custom caller ID uses its assigned DID', () => {
  const outbound = body(dialplan(), 'outbound');
  assert.match(outbound, /TELNO_CID.*102.*Set\(CALLERID\(num\)=7745057135\)/);
});

test('a fax-only DID rings the fax handset before it receives', () => {
  const registry = body(dialplan(), 'registry');
  const block = registry.split('\nexten => ').find((part) => part.startsWith('17745057136,'));
  assert.ok(block, 'the fax-only DID has its own entry');
  assert.match(block, /Dial\(.*PJSIP\/102/, 'it rings extension 102');
  assert.match(block, /Goto\(telno-fax-in,s,1\)/, 'and falls back to receiving');
});
