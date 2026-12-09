/**
 * A voicemail should be readable when it arrives, not after someone clicks.
 *
 * The sweep is what notices a new message, and the AMI event that triggers it
 * must not wait on a speech server, so the read is queued and worked off in the
 * background. This pins both halves: the row is written immediately, and the
 * transcript lands on it without anyone asking. A message that holds no words is
 * left blank rather than filled with an apology.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
const dataDir = mkdtempSync(join(tmpdir(), 'telno-auto-vm-'));
const spool = mkdtempSync(join(tmpdir(), 'telno-auto-spool-'));
process.env.DATA_DIR = dataDir;
process.env.ASTERISK_SPOOL_DIR = spool;
process.env.SESSION_SECRET = 'test-only-session-secret';

// A stand-in for the speech server, so the test proves the wiring rather than
// whether a LAN service happens to be up.
let reply = { text: 'Please call me back about the invoice.' };
const server = createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(reply));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
process.env.TRANSCRIBE_URL = `http://127.0.0.1:${port}/v1`;
process.env.TRANSCRIBE_MODEL = 'test-whisper';

const { db_ } = await import('../src/db/index.js');
const { syncVoicemails, transcribeQueued } = await import('../src/lib/voicemail-sync.js');

const box = join(spool, 'voicemail', 'default', '501');
mkdirSync(join(box, 'INBOX'), { recursive: true });
writeFileSync(
  join(box, 'INBOX', 'msg0000.txt'),
  [
    '[message]',
    'origmailbox=501',
    'callerid="4134210134" <4134210134>',
    'origtime=1796613587',
    'category=',
    'duration=9',
    '',
  ].join('\n')
);
writeFileSync(join(box, 'INBOX', 'msg0000.wav'), Buffer.from('RIFF....WAVEfmt '));

test('an arriving message is transcribed without the console asking', async () => {
  assert.equal(syncVoicemails().added, 1);
  // The row exists straight away, whatever the speech server is doing.
  assert.equal(db_.get('SELECT transcript FROM voicemails WHERE id = ?', ['vm_501_msg0000']).transcript, '');

  await transcribeQueued();
  const row = db_.get('SELECT * FROM voicemails WHERE id = ?', ['vm_501_msg0000']);
  assert.equal(row.transcript, 'Please call me back about the invoice.');
});

test('a message with no words is left blank, not filled with an apology', async () => {
  reply = { text: '' };
  writeFileSync(
    join(box, 'INBOX', 'msg0001.txt'),
    ['[message]', 'origmailbox=501', 'callerid="4134210134" <4134210134>', 'origtime=1796613588', 'duration=4', ''].join('\n')
  );
  writeFileSync(join(box, 'INBOX', 'msg0001.wav'), Buffer.from('RIFF....WAVEfmt '));

  assert.equal(syncVoicemails().added, 1);
  await transcribeQueued();
  const row = db_.get('SELECT transcript FROM voicemails WHERE id = ?', ['vm_501_msg0001']);
  assert.equal(row.transcript, '', 'room tone is not a transcript');
});

test.after(() => server.close());
