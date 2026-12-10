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
const { syncVoicemails, removeSpoolMessage, applyListened } = await import('../src/lib/voicemail-sync.js');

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

// A message heard on the screen has to be heard on the handset too: the light
// comes from the switch's mailbox, where INBOX means new and Old means heard.
test('a message heard on the platform leaves the inbox for the handset', () => {
  message('INBOX', 'msg0002', 1796615000, '4135550123');
  assert.equal(syncVoicemails().added, 1);

  assert.equal(applyListened('vm_501_msg0002', true), true);
  assert.equal(existsSync(join(box, 'INBOX', 'msg0002.txt')), false);
  assert.equal(existsSync(join(box, 'INBOX', 'msg0002.wav')), false);
  assert.ok(existsSync(join(box, 'Old', 'msg0002.txt')));
  assert.ok(existsSync(join(box, 'Old', 'msg0002.wav')), 'the audio moves with the text file');
  assert.equal(db_.get('SELECT listened FROM voicemails WHERE id = ?', ['vm_501_msg0002']).listened, 1);
  assert.equal(syncVoicemails().added, 0, 'the sweep does not import it a second time');
});

test('marking a message new again puts it back in the inbox', () => {
  assert.equal(applyListened('vm_501_msg0002', false), true);
  assert.ok(existsSync(join(box, 'INBOX', 'msg0002.txt')));
  assert.equal(db_.get('SELECT listened FROM voicemails WHERE id = ?', ['vm_501_msg0002']).listened, 0);
});

test('a message already marked heard is put in step by the next sweep', () => {
  // Rows stored before this relay existed: the flag says heard, the file is
  // still in INBOX. The sweep moves it rather than importing a second row.
  db_.run('UPDATE voicemails SET listened = 1 WHERE id = ?', ['vm_501_msg0002']);
  const result = syncVoicemails();
  assert.equal(result.added, 0);
  assert.equal(result.moved, 1);
  assert.ok(existsSync(join(box, 'Old', 'msg0002.txt')));
});

test('a seeded row with no switch copy is left alone', () => {
  db_.run("INSERT INTO voicemails (id, extension, from_e164, duration, listened, received_at) VALUES ('seed_1', '501', '+14135550199', 5, 0, '2026-12-07T00:00:00.000Z')");
  assert.equal(applyListened('seed_1', true), false);
  assert.equal(db_.get('SELECT listened FROM voicemails WHERE id = ?', ['seed_1']).listened, 1);
});
