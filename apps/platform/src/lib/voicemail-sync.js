/**
 * The switch's mailbox is the source of truth for voicemail.
 *
 * A message left on a line lands in `/var/spool/asterisk/voicemail/<context>/
 * <mailbox>/INBOX/msgNNNN.{txt,wav}` and nothing in the platform ever read that
 * directory, so the Voicemail tab only ever showed demo rows while a real
 * mailbox filled up. The sweep below turns those files into rows: the text file
 * carries the caller, the length and the time, the wav is copied into the
 * recordings volume so the console can play it and the row is keyed by the
 * switch's own message id so a second sweep cannot add it twice.
 *
 * `origtime` is a real epoch; `origdate` says "UTC" while holding the switch's
 * local clock, so the epoch is what gets stored.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { extname, join } from 'node:path';
import { db_ } from '../db/index.js';
import { config } from '../config.js';
import { normalizeNumber } from './e164.js';
import { MEDIA_TYPES, mediaPath, saveMedia } from './media.js';
import { aiKey, transcribe } from './ai.js';

// Asterisk's folders, and whether a message in one has been heard.
const FOLDERS = { INBOX: 0, Urgent: 0, Old: 1 };

const field = (text, key) => {
  const match = new RegExp(`^${key}=(.*)$`, 'm').exec(text);
  return match ? match[1].trim() : '';
};

const callerNumber = (value) => {
  const inside = /<([^>]*)>/.exec(value);
  const raw = (inside ? inside[1] : value).replace(/[^\d+]/g, '');
  if (!raw) return '';
  const parsed = normalizeNumber(raw.startsWith('+') ? raw : `+${raw.replace(/^1?/, '1')}`);
  return parsed.ok ? parsed.e164 : raw.startsWith('+') ? raw : `+${raw}`;
};

/**
 * Transcription on arrival.
 *
 * A transcript behind a button is a transcript nobody reads: the point of a
 * voicemail is that the words are there when the tab is opened. Each message the
 * sweep imports is queued here and read once, in the background, so a slow
 * speech server never holds up the AMI event that found it. A message that was
 * already tried is not retried on every sweep — the console still offers the
 * button for anything that failed or held no words.
 */
const queue = [];
const attempted = new Set();
let running = null;

const transcriptionConfigured = () =>
  config.ai.enabled && !!(config.ai.transcribeUrl || aiKey());

async function readOne(id) {
  const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [id]);
  if (!row || !row.recording || row.transcript) return;
  let buffer;
  try {
    buffer = readFileSync(mediaPath(row.recording));
  } catch {
    return;
  }
  const result = await transcribe({
    buffer,
    filename: row.recording,
    mime: MEDIA_TYPES[extname(row.recording).toLowerCase()] || 'audio/wav',
  });
  if (!result.ok) {
    // Room tone is not a fault worth a warning on every message; anything else
    // is, because it means the speech server needs attention.
    if (result.error !== 'ai_empty_response') {
      console.warn(`[voicemail] could not transcribe ${id}: ${result.error}`);
    }
    return;
  }
  db_.run('UPDATE voicemails SET transcript = ? WHERE id = ?', [result.text, id]);
  console.log(`[voicemail] transcribed ${id}`);
}

async function run() {
  try {
    while (queue.length) await readOne(queue.shift());
  } finally {
    running = null;
    // A message queued as the loop was ending would otherwise sit untranscribed
    // until the next arrival, so the drain picks it up again.
    if (queue.length) void drain();
  }
}

function drain() {
  if (!running) running = run();
  return running;
}

/** Queue a message for reading; resolves when the queued reads are done. */
export function transcribeQueued() {
  return drain();
}

function enqueue(id) {
  if (attempted.has(id) || !transcriptionConfigured()) return;
  attempted.add(id);
  queue.push(id);
  // Deliberately not awaited: the sweep is called from the AMI event loop.
  void drain();
}

/** The inferred number a mailbox answers, if one is assigned to it. */
const numberOf = (extension) =>
  db_.get(
    `SELECT n.id AS number_id, n.e164
       FROM extensions e JOIN numbers n ON n.id = e.number_id
      WHERE e.extension = ?`,
    [extension]
  ) || null;

export function syncVoicemails() {
  // The spool is two levels deep: a voicemail context (`default`) and then the
  // mailbox (`501`), which is the number the console knows the line by.
  const root = join(config.voicemailSpool, 'voicemail');
  const mailboxes = [];
  try {
    for (const context of readdirSync(root, { withFileTypes: true })) {
      if (!context.isDirectory()) continue;
      const dir = join(root, context.name);
      try {
        for (const box of readdirSync(dir, { withFileTypes: true })) {
          if (box.isDirectory()) mailboxes.push({ name: box.name, dir: join(dir, box.name) });
        }
      } catch {
        /* a context without mailboxes is not an error */
      }
    }
  } catch {
    // No spool mounted (a laptop install, or a switch that has not recorded
    // anything): there is nothing to read and that is not an error.
    return { added: 0, checked: 0 };
  }

  let added = 0;
  let checked = 0;
  for (const box of mailboxes) {
    for (const [folder, listened] of Object.entries(FOLDERS)) {
      const dir = join(box.dir, folder);
      let files;
      try {
        files = readdirSync(dir);
      } catch {
        continue;
      }
      for (const file of files.filter((name) => /^msg\d+\.txt$/.test(name))) {
        checked += 1;
        const stem = file.slice(0, -4);
        const id = `vm_${box.name}_${stem}`;
        if (db_.get('SELECT 1 AS hit FROM voicemails WHERE id = ?', [id])) continue;

        const text = readFileSync(join(dir, file), 'utf8');
        const wav = join(dir, `${stem}.wav`);
        let recording = '';
        if (existsSync(wav)) {
          try {
            // The filename is generated from the mailbox and the switch's
            // message id, so it cannot be pointed anywhere else.
            recording = saveMedia(`voicemail_${box.name}_${stem}.wav`, readFileSync(wav));
          } catch {
            recording = '';
          }
        }
        const seconds = Number(field(text, 'duration')) || 0;
        const epoch = Number(field(text, 'origtime'));
        const number = numberOf(box.name);
        db_.run(
          `INSERT INTO voicemails (id, extension, number_id, from_e164, duration, transcript,
                                   recording, urgent, listened, received_at)
           VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?)`,
          [
            id,
            box.name,
            number?.number_id || null,
            callerNumber(field(text, 'callerid')),
            Number.isFinite(seconds) ? seconds : 0,
            recording,
            /urgent/i.test(field(text, 'category')) ? 1 : 0,
            listened,
            Number.isFinite(epoch) && epoch > 0
              ? new Date(epoch * 1000).toISOString()
              : new Date().toISOString(),
          ]
        );
        added += 1;
        if (recording) enqueue(id);
      }
    }
  }
  return { added, checked };
}

/**
 * Remove the switch's copy of a deleted message.
 *
 * Without this the next sweep would find the file still in the spool and put
 * the row back, so deleting a message in the console would look like it had
 * failed a few seconds later. The id names the mailbox and the message, and the
 * files removed are only ever the two this sweep created a row for.
 */
export function removeSpoolMessage(id) {
  const match = /^vm_([A-Za-z0-9]+)_(msg\d+)$/.exec(String(id || ''));
  if (!match) return false;
  const root = join(config.voicemailSpool, 'voicemail');
  let contexts;
  try {
    contexts = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return false;
  }
  let removed = false;
  for (const context of contexts) {
    for (const folder of Object.keys(FOLDERS)) {
      for (const extension of ['txt', 'wav', 'WAV', 'gsm']) {
        const file = join(root, context, match[1], folder, `${match[2]}.${extension}`);
        try {
          if (existsSync(file)) {
            rmSync(file, { force: true });
            removed = true;
          }
        } catch {
          /* a message row is still the record even if the file cannot be removed */
        }
      }
    }
  }
  return removed;
}
