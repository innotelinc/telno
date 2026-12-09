/**
 * A forward is a fallback, not a diversion.
 *
 * Ringing the target instead of the line meant a caller never reached the phone
 * on the desk, and a target extension's own voicemail answered calls meant for
 * somebody else. The generated dialplan has to ring the line first, carry the
 * line's mailbox into the forward leg, and use that mailbox when an outside
 * number cannot be reached either.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-forward-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { normalizeForwardTarget } = await import('../src/lib/extensions.js');

db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail, forward_to) VALUES (?, ?, ?, 1, 1, ?)',
  [newId('ext_'), '501', 'Darnel Hunter', '103']
);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
  [newId('ext_'), '103', 'Cordless']
);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail, forward_to) VALUES (?, ?, ?, 1, 1, ?)',
  [newId('ext_'), '502', 'Sales', '14135550199']
);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 0)',
  [newId('ext_'), '104', 'No box']
);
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

/** The generated lines for one extension inside [internal]. */
function lineBlock(extension) {
  const lines = context('internal').split('\n');
  const start = lines.findIndex((line) => line.startsWith(`exten => ${extension},1,`));
  assert.ok(start >= 0, `extension ${extension} is in [internal]`);
  return lines.slice(start, start + 8).join('\n');
}

test('the forwarded line rings itself before the target is tried', () => {
  const block = lineBlock('501');
  const dial = block.indexOf('Dial(${IF($["${PJSIP_DIAL_CONTACTS(501)}"');
  const forward = block.indexOf('Goto(internal,103,1)');
  assert.ok(dial >= 0, `501 rings its own devices:\n${block}`);
  assert.ok(forward > dial, `the forward comes after the ring:\n${block}`);
  assert.ok(block.includes(',18,'), 'the line gets its own ring time, not the target\'s');
});

test('a failed forward lands on the forwarding line\'s voicemail', () => {
  assert.ok(
    lineBlock('501').includes(
      'ExecIf($["${DIALSTATUS}" != "ANSWER" & "${TELNO_VMBOX}" = ""]?Set(__TELNO_VMBOX=501))'
    ),
    lineBlock('501')
  );
  // The target keeps the box it inherited instead of substituting its own.
  assert.ok(
    lineBlock('103').includes('VoiceMail(${IF($["${TELNO_VMBOX}" != ""]?${TELNO_VMBOX}:103)}@${IF($["${TELNO_VMCTX}" != ""]?${TELNO_VMCTX}:default)},us)'),
    lineBlock('103')
  );
});

test('a forward target with no mailbox still hands the call to the forwarding line', () => {
  // 104 keeps no voicemail. Reached on a forward leg it must not hang up on the
  // caller: the box of the line that forwarded it answers instead.
  const block = lineBlock('104');
  assert.ok(
    block.includes('ExecIf($["${TELNO_VMBOX}" != ""]?VoiceMail(${TELNO_VMBOX}@default,us))'),
    block
  );
});

test('an outside forward keeps its digits and falls back to the line\'s voicemail', () => {
  assert.ok(lineBlock('502').includes('Goto(internal,14135550199,1)'), lineBlock('502'));
  const outbound = context('outbound');
  assert.ok(outbound.includes('VoiceMail(${TELNO_VMBOX}@default,us)'), outbound);
  assert.ok(outbound.includes('same => n(failed),Congestion()'), outbound);
  // An ordinary outbound call has no mailbox on the channel and still congests.
  assert.ok(outbound.includes('GotoIf($["${TELNO_VMBOX}"=""]?failed)'), outbound);
});

test('a line cannot be made to forward to itself', () => {
  assert.throws(() => normalizeForwardTarget('501', '501'), /cannot forward to itself/);
  assert.equal(normalizeForwardTarget('103', '501'), '103');
  assert.equal(normalizeForwardTarget('+1 413 555 0199', '501'), '14135550199');
});
