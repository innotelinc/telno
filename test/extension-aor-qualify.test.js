/**
 * A registered handset is not the same as a reachable one.
 *
 * Extension 101 kept a REGISTER long after the desk phone stopped answering:
 * AOR `101` showed `ContactsRegistered: 1` while every INVITE to it failed, so a
 * click-to-call dialled a dead address for the full 25s ring timeout and the
 * call log said "No route to destination" with no sign the line was simply off.
 * The AOR now qualifies its contact, which makes the switch observe
 * reachability — Reachable when the phone answers OPTIONS, Unreachable when it
 * does not — instead of trusting a registration that has not expired yet.
 *
 * The browser endpoint is left unqualified on purpose: a WebRTC stack that
 * ignores OPTIONS would be mislabelled unreachable while it is perfectly able
 * to take a call.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-aor-qualify-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled) VALUES (?, ?, ?, 1)',
  [newId('ext_'), '101', 'Reception']
);

/** Every block that starts with `[name]`, in file order (a name can repeat). */
const blocks = (text, name) => {
  const lines = text.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].trim() !== `[${name}]`) continue;
    const block = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (lines[j].trim().startsWith('[')) break;
      if (lines[j].trim()) block.push(lines[j].trim());
    }
    out.push(block);
  }
  return out;
};

test('the desk-phone AOR qualifies its contact so a dead handset is not trusted blindly', () => {
  const pjsip = generateConfigs()['pjsip.conf'];
  const aors = blocks(pjsip, '101').filter((block) => block.includes('type=aor'));

  assert.equal(aors.length, 1, 'extension 101 has exactly one AOR');
  assert.ok(aors[0].includes('qualify_frequency=30'), 'the AOR sends OPTIONS to the handset');
  assert.ok(aors[0].includes('qualify_timeout=3.0'), 'the qualify is bounded so it cannot hang a call');
  assert.ok(aors[0].includes('max_contacts=3'), 'the registration limits are untouched');
});

test('the browser AOR is not qualified', () => {
  const pjsip = generateConfigs()['pjsip.conf'];
  const aors = blocks(pjsip, 'webrtc-101').filter((block) => block.includes('type=aor'));

  assert.equal(aors.length, 1, 'webrtc-101 has exactly one AOR');
  assert.equal(aors[0].some((line) => line.startsWith('qualify_frequency=')), false, 'no OPTIONS is sent to a browser');
  assert.ok(aors[0].includes('max_contacts=2'), 'the browser registration limits are untouched');
});
