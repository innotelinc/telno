/**
 * A message left on a line has to reach the console.
 *
 * The switch writes `msgNNNN.txt` and `.wav` into its spool and nothing used to
 * read them, so the Voicemail tab stayed empty while the mailbox filled. The
 * sweep keys each row on the switch's own message id, so a second run adds
 * nothing, and the epoch in the file is the time the call happened — the
 * `origdate` beside it claims UTC while holding local time.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
const dataDir = mkdtempSync(join(tmpdir(), 'telno-voicemail-'));
const spool = mkdtempSync(join(tmpdir(), 'telno-spool-'));
process.env.DATA_DIR = dataDir;
process.env.ASTERISK_SPOOL_DIR = spool;
process.env.SESSION_SECRET = 'test-only-session-secret';

const { db_ } = await import('../src/db/index.js');
const { syncVoicemails, removeSpoolMessage } = await import('../src/lib/voicemail-sync.js');

const box = join(spool, 'voicemail', 'default', '501');
mkdirSync(join(box, 'INBOX'), { recursive: true });
mkdirSync(join(box, 'Old'), { recursive: true });

const message = (folder, stem, epoch, caller) => {
  const dir = join(box, folder);
  writeFileSync(
    join(dir, `${stem}.txt`),
    [
      '[message]',
      'origmailbox=501',
      `callerid="${caller}" <${caller}>`,
      // The switch labels this UTC while writing local time; the epoch is real.
      'origdate=Sun Dec  6 10:19:47 PM UTC 2026',
      `origtime=${epoch}`,
      'category=',
      'duration=12',
      '',
    ].join('\n')
  );
  writeFileSync(join(dir, `${stem}.wav`), Buffer.from('RIFF....WAVEfmt '));
};

// 03:19:47Z on 7 December is 10:19:47pm in New York on the 6th.
message('INBOX', 'msg0000', 1796613587, '4134210134');
message('Old', 'msg0001', 1796610000, '4132955890');

test('a message in the spool becomes a row with its caller and time', () => {
  const first = syncVoicemails();
  assert.equal(first.added, 2);

  const row = db_.get('SELECT * FROM voicemails WHERE id = ?', ['vm_501_msg0000']);
  assert.ok(row, 'the inbox message is stored');
  assert.equal(row.extension, '501');
  assert.equal(row.from_e164, '+14134210134');
  assert.equal(row.duration, 12);
  assert.equal(row.listened, 0);
  assert.equal(row.received_at, '2026-12-07T03:19:47.000Z');
  assert.ok(row.recording, 'the audio was copied into the recordings volume');
  assert.ok(existsSync(join(dataDir, 'recordings', row.recording)));
});

test('a message already imported is not added again', () => {
  const second = syncVoicemails();
  assert.equal(second.added, 0);
  assert.equal(db_.get('SELECT COUNT(*) AS n FROM voicemails').n, 2);
});

test('a message in Old is already heard', () => {
  const row = db_.get('SELECT * FROM voicemails WHERE id = ?', ['vm_501_msg0001']);
  assert.equal(row.listened, 1);
});

test('deleting a message removes the switch copy the sweep would re-add', () => {
  assert.ok(existsSync(join(box, 'INBOX', 'msg0000.txt')));
  removeSpoolMessage('vm_501_msg0000');
  assert.equal(existsSync(join(box, 'INBOX', 'msg0000.txt')), false);
  assert.equal(existsSync(join(box, 'INBOX', 'msg0000.wav')), false);
  assert.equal(syncVoicemails().added, 0, 'nothing comes back after the delete');
});
