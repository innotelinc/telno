/**
 * The number on an inbound call is the caller's, not the line that answers it.
 *
 * chan_pjsip applies an endpoint's `callerid` to calls arriving on it, which is
 * how a real cell call from 413-421-0134 reached extension 101 showing the
 * platform's own DID 413-264-2700: the trunk endpoint carried the DID as its
 * caller ID, so the carrier's From header was replaced before the dialplan ever
 * saw it. The handset and the call log both showed the wrong party.
 *
 * The endpoint now takes the identity the carrier sent (`trust_id_inbound`) and
 * carries no `callerid` of its own, and nothing on the inbound path rewrites
 * `CALLERID(num)`. Outbound is the other half: a line presents the DID assigned
 * to it, and a line with no number is refused rather than borrowing the trunk's.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-inbound-callerid-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { asteriskTime, mergeFields } = await import('../src/telephony/call-log.js');

const trunkId = newId('trk_');
db_.run(
  `INSERT INTO trunks (id, name, provider, host, username, secret, from_user, enabled)
   VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
  [trunkId, 'voipms', 'voipms', 'newyork1.voip.ms', '235662_telnolab', 'test-secret', '4132642700']
);

const receptionNumber = newId('num_');
db_.run(
  "INSERT INTO numbers (id, e164, status, fax_mode) VALUES (?, ?, 'active', 'voice')",
  [receptionNumber, '+14132642700']
);
db_.run(
  `INSERT INTO extensions (id, extension, display_name, enabled, number_id)
   VALUES (?, ?, ?, 1, ?)`,
  [newId('ext_'), '101', 'Reception', receptionNumber]
);

// A line that was created but never given a DID: it exists so somebody can be
// reached internally, and it has no number of its own to call out from.
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled) VALUES (?, ?, ?, 1)',
  [newId('ext_'), '104', 'No Number']
);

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
const contexts = (text) =>
  [...text.matchAll(/^\[([^\]]+)\]\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm)].map(([, name, body]) => ({
    name,
    body,
  }));

test('the trunk endpoint lets the carrier keep the caller ID', () => {
  const endpoint = body(pjsip(), 'trunk-voipms-endpoint');
  // An endpoint callerid is stamped onto inbound legs as well as outbound ones.
  assert.equal(/^callerid=/m.test(endpoint), false, 'the trunk must carry no callerid');
  assert.match(endpoint, /^trust_id_inbound=yes$/m, 'the carrier identity must be trusted');
});

test('nothing on the inbound path rewrites the caller number', () => {
  // The only place a call's own number is replaced is [outbound], where the
  // line presents its assigned DID. An assignment in [from-trunk], [registry],
  // [internal] or an IVR would overwrite the caller's number before the handset
  // is dialled — the bug this file is here to catch.
  for (const context of contexts(dialplan())) {
    // Outbound presents a number on purpose, and the click-to-call contexts are
    // outbound calls that start by ringing the operator's own line.
    if (context.name === 'outbound' || context.name.startsWith('marketing-')) continue;
    assert.equal(
      /CALLERID\(num\)\s*=/.test(context.body),
      false,
      `[${context.name}] assigns CALLERID(num)`
    );
  }
});

test('an inbound DID rings its line without touching the caller number', () => {
  const block = body(dialplan(), 'registry')
    .split('\nexten => ')
    .find((part) => part.startsWith('14132642700,'));
  assert.ok(block, 'the assigned DID has a registry entry');
  assert.match(block, /Goto\(internal,101,1\)/, 'it rings extension 101');
  assert.equal(/CALLERID\(num\)\s*=/.test(block), false, 'the caller keeps their number');
});

test('the handset endpoint is the line itself, never the platform DID', () => {
  const endpoint = body(pjsip(), '101');
  assert.match(endpoint, /^callerid="Reception" <101>$/m);
  assert.equal(/4132642700/.test(endpoint), false, 'the trunk DID is not the phone identity');
});

test('an outbound call presents the DID assigned to the line', () => {
  const outbound = body(dialplan(), 'outbound');
  assert.match(outbound, /TELNO_CID.*101.*Set\(CALLERID\(num\)=4132642700\)/);
});

test('click-to-call rings the operator before it dials the contact', () => {
  const block = body(dialplan(), 'marketing-101');
  // Dialing the line bridges the answered handset, so the contact is dialled
  // from the context that handset is handed to — not from this one.
  assert.match(block, /Dial\(.*,25,tTG\(marketing-contact\^s\^1\)\)/, 'the line rings first');
  assert.match(block, /Set\(__TELNO_CID=4132642700\)/, 'the DID travels with the handset');
  assert.equal(/TELNO_CONTACT}@/.test(block), false, 'this context never dials the contact');

  const contact = body(dialplan(), 'marketing-contact');
  assert.match(contact, /Set\(CALLERID\(num\)=\${TELNO_CID}\)/, 'the contact sees the line\'s DID');
  assert.match(contact, /Dial\(PJSIP\/\$\{TELNO_CONTACT\}@/, 'the contact is dialled once the line answers');
});

test('a line with no number is refused instead of borrowing the trunk DID', () => {
  const outbound = body(dialplan(), 'outbound');
  // The guard runs after the per-line caller IDs and before the trunk leg.
  const guard = outbound.indexOf('${LEN(${CALLERID(num)})}" >= "10"]?identified');
  const dial = outbound.indexOf('Dial(PJSIP/');
  assert.ok(guard >= 0, 'the outbound path checks for a number');
  assert.ok(dial > guard, 'the check happens before the call leaves the switch');
  assert.match(outbound, /Playback\(ss-noservice\)[\s\S]*Hangup\(\)/, 'the caller is told, not dialled');
  // And no trunk-DID fallback survives for a channel that arrived with nothing.
  assert.equal(
    /ExecIf\(\$\{\\"\\\$\{CALLERID\(num\)\}\\"=\\"\\"\\\}\?Set\(CALLERID\(num\)=4132642700\)\)/.test(outbound),
    false,
    'the trunk number is not a fallback caller ID'
  );
});

test('a CDR wall clock is read in the switch zone, not as UTC', () => {
  // The record says 22:19 for a call placed at 22:19 in New York; the console
  // must show it as such, not five hours earlier.
  assert.equal(
    asteriskTime('2026-12-06 22:19:36', 'America/New_York'),
    '2026-12-07T03:19:36.000Z'
  );
  // The offset follows the date: July is daylight time, December is standard.
  assert.equal(
    asteriskTime('2026-07-01 12:00:00', 'America/New_York'),
    '2026-07-01T16:00:00.000Z'
  );
  // A value that carries its own zone is already absolute.
  assert.equal(
    asteriskTime('2026-12-06T22:19:36Z', 'America/New_York'),
    '2026-12-06T22:19:36.000Z'
  );
  // No zone configured: the switch clock is taken at face value.
  assert.equal(asteriskTime('2026-12-06 22:19:36'), '2026-12-06T22:19:36.000Z');
  assert.equal(asteriskTime('(null)', 'America/New_York'), null);
});

test('an inbound call is logged with the caller number, not the trunk DID', () => {
  const row = mergeFields(
    {},
    { direction: 'inbound', from_number: '4134210134', to_number: '4132642700' }
  );
  assert.equal(row.from_number, '4134210134');
  assert.equal(row.to_number, '+14132642700', 'the dialled DID is kept in console form');

  // A later leg that only repeats the platform DID cannot replace the caller.
  const settled = mergeFields(row, { from_number: '4132642700' });
  assert.equal(settled.from_number, '4134210134');
});
