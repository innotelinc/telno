/**
 * The campaign's Call button has to dial the contact.
 *
 * `Dial()` bridges the caller the moment the handset answers, so the dialplan
 * never resumes on that leg — a `GotoIf($["${DIALSTATUS}"="ANSWER"])` written
 * after it is unreachable, and the contact was never dialled at all: the switch
 * rang the operator's own line and then hung up. `G` moves the answered handset
 * into a second context, which is where the contact dial belongs.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-marketing-call-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

const numberId = newId('num_');
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [numberId, '+14132642700', 'active']);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, number_id, enabled) VALUES (?, ?, ?, ?, 1)',
  [newId('ext_'), '101', 'Test line', numberId]
);
db_.run(
  'INSERT INTO trunks (id, name, provider, host, username, secret, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
  [newId('trk_'), 'voipms', 'voipms', 'newyork1.voip.ms', 'account', 'test-secret']
);

const dialplan = () => generateConfigs()['extensions.conf'];
const body = (text, context) => {
  const lines = text.split('\n');
  const start = lines.findIndex((line) => line.trim() === `[${context}]`);
  if (start === -1) return '';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\[/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
};

test('the answering line is handed to the contact dial', () => {
  const text = dialplan();
  const line = body(text, 'marketing-101');
  assert.ok(line, 'the line has its own click-to-call context');
  // The handoff, not a GotoIf that can never run.
  assert.match(line, /Dial\(.*,25,tTG\(marketing-contact\^s\^1\)\)/);
  assert.doesNotMatch(line, /DIALSTATUS/);
  // The caller ID travels with the handset, not with the Local channel.
  assert.match(line, /Set\(__TELNO_CID=4132642700\)/);
});

test('the contact is dialled with the line DID and never the operator extension', () => {
  const text = dialplan();
  const contact = body(text, 'marketing-contact');
  assert.ok(contact, 'the shared contact context exists');
  assert.match(contact, /Dial\(PJSIP\/\$\{TELNO_CONTACT\}@trunk-voipms-endpoint,60,tT\)/);
  assert.match(contact, /Set\(CALLERID\(num\)=\$\{TELNO_CID\}\)/);
  // A broken originate must not leave a silent line open.
  assert.match(contact, /GotoIf\(\$\["\$\{TELNO_CONTACT\}"=""\]\?nocontact\)/);
  assert.match(contact, /nocontact,1,Playback\(ss-noservice\)/);
  // The context is written once, however many lines the campaign can ring from.
  const headings = text.split('\n').filter((line) => line.trim() === '[marketing-contact]');
  assert.equal(headings.length, 1);
});

const { outcomeFromTranscript } = await import('../src/lib/marketing.js');

test('a decline is not a callback just because the agent named a day', () => {
  const transcript = [
    'Contact: You called me.',
    'Agent: Would you be open to that sometime this week—maybe Wednesday or Thursday?',
    'Contact: No.',
    'Agent: I completely understand. Thank you for your time today, Dale.',
  ].join('\n');
  assert.equal(outcomeFromTranscript(transcript), 'not-interested');
});

test('a callback the customer asked for is still a callback', () => {
  const transcript = [
    'Agent: Would a 20-minute review this week be useful?',
    'Contact: Not now, call me back next Tuesday.',
  ].join('\n');
  assert.equal(outcomeFromTranscript(transcript), 'callback');
});
