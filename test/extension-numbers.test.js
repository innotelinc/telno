/**
 * A line answers more than one number.
 *
 * Reception's primary DID is what the line presents on a call out; the numbers
 * in `extension_numbers` are the ones that also ring it. The switch has to know
 * both, or the second DID is a number the platform sold and Asterisk answers
 * with "no route".
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-multidid-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { secondaryNumbers, setSecondaryNumbers } = await import('../src/lib/extensions.js');

const accountId = newId('acc_');
db_.run('INSERT INTO accounts (id, email, name, password_hash) VALUES (?, ?, ?, ?)', [
  accountId,
  'multidid@example.com',
  'Multi DID',
  'x',
]);
const primaryId = newId('num_');
const secondaryId = newId('num_');
db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, '+14132642700', 'active', ?)", [
  primaryId,
  accountId,
]);
db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, '+17745057135', 'active', ?)", [
  secondaryId,
  accountId,
]);
const lineId = newId('ext_');
db_.run(
  `INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail, account_id)
   VALUES (?, '101', 'Reception', ?, 1, 1, ?)`,
  [lineId, primaryId, accountId]
);

setSecondaryNumbers(lineId, [secondaryId]);

const dialplan = () => generateConfigs()['extensions.conf'];

/** The registry block for one DID, `exten => <digits>,1,` and its `same` lines. */
function registryBlock(digits) {
  // The internal `[did]` alias comes first in the file and only jumps to the
  // registry, so the answer is the block inside `[registry]`.
  const registry = dialplan().split('\n[registry]\n')[1] || '';
  const lines = registry.split('\n');
  const at = lines.findIndex((line) => line.startsWith(`exten => ${digits},1,`));
  assert.ok(at >= 0, `the registry has a block for ${digits}`);
  const out = [];
  for (let i = at; i >= 0 && i < lines.length; i += 1) {
    if (i > at && !lines[i].startsWith(' same =>') && lines[i] !== '') break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

test('the extra number is stored against the line', () => {
  assert.deepEqual(
    secondaryNumbers(lineId).map((row) => row.e164),
    ['+17745057135']
  );
});

test('a call to the second number rings the same extension', () => {
  const block = registryBlock('17745057135');
  assert.match(block, /Goto\(internal,101/, block);
});

test('the primary number still rings it too', () => {
  // The ten-digit form the carrier sends is an alias of the national number.
  assert.match(registryBlock('4132642700'), /Goto\(14132642700,1\)/);
  assert.match(registryBlock('14132642700'), /Goto\(internal,101/);
});

test('dialling the second number from a handset stays on the switch', () => {
  assert.ok(dialplan().includes('exten => 17745057135,1,Goto(registry,17745057135,1)'), 'the DID is routed home');
});

test('one prompt then the recording: the switch instructions are skipped', () => {
  const text = dialplan();
  assert.match(text, /VoiceMail\(\$\{IF\(\$\[\"\$\{TELNO_VMBOX\}\" != \"\"\]\?\$\{TELNO_VMBOX\}:101\)\}@\$\{IF\(\$\["\$\{TELNO_VMCTX\}" != ""\]\?\$\{TELNO_VMCTX\}:default\)\},us\)/, text);
  assert.equal(/@default,u\)/.test(text), false, 'no mailbox plays the second prompt');
});
