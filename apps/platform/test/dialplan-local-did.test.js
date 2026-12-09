/**
 * Dialling one of this switch's own numbers from a handset rings the line that
 * answers it.
 *
 * Without a route in `[internal]` the call was offered to the carrier as an
 * ordinary outbound call to a DID the carrier routes back to this same account,
 * and it failed with "No route to destination" — measured 2026-12-05 for
 * (413) 295-1200 dialled from extension 101. The registry entry already knows
 * how to ring, forward and take a message for that number, so the internal
 * route hands the call to it.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-local-did-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

const owned = newId('num_');
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [owned, '+14132951200', 'active']);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail) VALUES (?, ?, ?, ?, 1, 1)',
  [newId('ext_'), '413295', 'Grandmas Place Inc', owned]
);
// A registry row nobody answers must not gain an internal route.
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [newId('num_'), '+14138808180', 'active']);
db_.run(
  'INSERT INTO trunks (id, name, provider, host, username, secret, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
  [newId('trk_'), 'voipms', 'voipms', 'newyork1.voip.ms', 'account', 'test-secret']
);

const dialplan = () => generateConfigs()['extensions.conf'];

/** One context's body, `[...]` headings excluded. */
function context(name) {
  const lines = dialplan().split('\n');
  const start = lines.indexOf(`[${name}]`);
  assert.ok(start >= 0, `[${name}] exists`);
  const out = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].startsWith('[')) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

test('a DID a handset dials is answered here, not sent back out on the trunk', () => {
  const internal = context('internal');
  assert.ok(
    internal.includes('exten => 14132951200,1,Goto(registry,14132951200,1)'),
    'the owned number reaches its registry entry instead of _X. -> carrier'
  );
  assert.ok(
    internal.includes('exten => _+14132951200,1,Goto(14132951200,1)'),
    'the E.164 form a handset sends reaches the same entry'
  );
});

test('a number no line answers is still offered to the carrier', () => {
  const internal = context('internal');
  assert.ok(!internal.includes('exten => 14138808180,1,Goto('), 'no route for an unowned number');
  assert.ok(internal.includes('exten => _X.,1,Goto(telno-outbound-number,${EXTEN},1)'));
});
