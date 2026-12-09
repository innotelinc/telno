/**
 * `*97` has to exist, has to open the caller's own box, and has to survive the
 * generator: the mailboxes are generated from the same rows, so a code that
 * asks for a mailbox the platform never writes is a dead key on every phone.
 *
 * The desks dialed `*97` and Asterisk answered "extension not found in context
 * 'internal'" — the code had never been in the generator at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-vmcode-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
  [newId('ext_'), '101', 'Voicemail code test line']
);

const dialplan = () => generateConfigs()['extensions.conf'];
const block = () => {
  const lines = dialplan().split('\n');
  const at = lines.findIndex((line) => line.startsWith('exten => *97,1,'));
  const out = [];
  for (let i = at; i >= 0 && i < lines.length; i += 1) {
    if (i > at && (!lines[i].startsWith(' same =>') && lines[i] !== '')) break;
    out.push(lines[i]);
  }
  return out;
};

test('the dialplan defines *97 in the internal context', () => {
  assert.ok(dialplan().includes('exten => *97,1,'), '*97 is defined');
  const internal = dialplan().split('[internal]')[1] || '';
  assert.ok(internal.includes('exten => *97,1,'), '*97 is inside [internal]');
});

test('*97 opens the caller\'s own mailbox in the default voicemail context', () => {
  const text = block().join('\n');
  assert.match(text, /VoiceMailMain\(\$\{CALLERID\(num\)\}@default\)/, text);
  assert.equal(
    dialplan().includes('VoiceMailMain(101@default)'),
    false,
    'the code resolves the caller at dial time, it is not baked to one extension'
  );
});

test('the mailbox the code opens is one the generator writes', () => {
  const voicemail = generateConfigs()['voicemail.conf'];
  assert.ok(voicemail.includes('[default]'), 'the default mailbox context exists');
  assert.match(voicemail, /^101 => /m, '101 has a mailbox');
});

test('the mailbox PIN is the extension number, so a keypad can open it', () => {
  const voicemail = generateConfigs()['voicemail.conf'];
  assert.match(voicemail, /^101 => 101,/m, '101 opens with PIN 101');
  assert.match(
    voicemail,
    /^101 => 101,Voicemail code test line,voicemail@localhost$/m,
    'the numeric PIN comes first and the email is only the delivery address'
  );
});

test('a caller with no number is prompted instead of being sent to a box named ""', () => {
  const text = block().join('\n');
  assert.match(text, /GotoIf\(\$\["\$\{CALLERID\(num\)\}" = ""\]\?prompt\)/, text);
  assert.match(text, /n\(prompt\),VoiceMailMain\(\)/, text);
});
