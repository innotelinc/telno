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
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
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

/** A row's id names the mailbox and the switch's own message file. */
const MESSAGE_ID = /^vm_([A-Za-z0-9]+)_(msg\d+)$/;
const AUDIO_EXTENSIONS = ['wav', 'WAV', 'gsm', 'gsm.wav'];

/** Where a message with this id may live, or null for a row the sweep never made. */
function locate(id) {
  const match = MESSAGE_ID.exec(String(id || ''));
  if (!match) return null;
  const root = join(config.voicemailSpool, 'voicemail');
  try {
    const contexts = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
    return { root, contexts, mailbox: match[1], stem: match[2] };
  } catch {
    // No spool mounted: nothing to move, and the row already carries the flag.
    return null;
  }
}

/** Move one message's files into `target`; the text file and its audio travel together. */
function relocate(root, context, mailbox, stem, target) {
  const to = join(root, context, mailbox, target);
  try {
    mkdirSync(to, { recursive: true });
  } catch {
    return false;
  }
  let moved = false;
  for (const folder of Object.keys(FOLDERS)) {
    if (folder === target) continue;
    for (const extension of ['txt', ...AUDIO_EXTENSIONS]) {
      const from = join(root, context, mailbox, folder, `${stem}.${extension}`);
      if (!existsSync(from)) continue;
      try {
        renameSync(from, join(to, `${stem}.${extension}`));
        moved = true;
      } catch {
        /* the row is still the record even if the switch copy cannot move */
      }
    }
  }
  return moved;
}

/**
 * Ask the switch to re-read one mailbox.
 *
 * `pollmailboxes` is off (the Asterisk default, and this switch's setting), so
 * app_voicemail only announces a change it made itself. Files moved behind its
 * back therefore left the handset's light on. VoicemailRefresh is the AMI action
 * that makes it poll this one mailbox — the alternative, turning polling on for
 * the whole system, costs CPU on every switch.
 */
function refreshMailbox(context, mailbox) {
  if (config.telephony.simulate) return;
  void (async () => {
    try {
      const { ami } = await import('../telephony/ami.js');
      const answer = await ami().send('VoicemailRefresh', { Context: context, Mailbox: mailbox });
      if (answer && answer.Response === 'Error') {
        console.warn(`[voicemail] MWI refresh refused for ${mailbox}@${context}: ${answer.Message || 'error'}`);
      }
    } catch (err) {
      console.warn(`[voicemail] could not refresh MWI for ${mailbox}@${context}: ${err.message}`);
    }
  })();
}

/**
 * Record that a message was heard (or is new again) and tell the switch.
 *
 * The console could mark a row read and nothing else happened, so the handset
 * kept blinking until somebody dialled *97: its message light comes from the
 * switch's mailbox, where `INBOX` means new and `Old` means heard. Moving the
 * file is what hearing the message on the phone does; the refresh is what makes
 * the lights, and the portal's unread count, agree with the screen that was
 * just read.
 *
 * Returns whether the spool copy actually moved — a seeded demo row, or a file
 * already in the right folder, changes nothing.
 */
export function applyListened(id, listened) {
  const heard = listened ? 1 : 0;
  db_.run('UPDATE voicemails SET listened = ? WHERE id = ?', [heard, id]);
  const found = locate(id);
  if (!found) return false;
  let moved = false;
  for (const context of found.contexts) {
    if (relocate(found.root, context, found.mailbox, found.stem, heard ? 'Old' : 'INBOX')) {
      moved = true;
      refreshMailbox(context, found.mailbox);
    }
  }
  return moved;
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
          if (box.isDirectory()) mailboxes.push({ name: box.name, context: context.name, dir: join(dir, box.name) });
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
  let moved = 0;
  // Mailboxes whose files were put back in step with their rows; each is
  // refreshed once, after the walk, rather than once per message.
  const changed = new Map();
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
        const known = db_.get('SELECT listened FROM voicemails WHERE id = ?', [id]);
        if (known) {
          // Once a row exists the console's flag is the record: a message marked
          // heard there while its file stayed in INBOX kept the handset's light
          // on, and one put back to new would never light it again.
          if (known.listened !== listened) {
            if (relocate(root, box.context, box.name, stem, known.listened ? 'Old' : 'INBOX')) {
              moved += 1;
              changed.set(`${box.name}@${box.context}`, { mailbox: box.name, context: box.context });
            }
          }
          continue;
        }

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
  for (const box of changed.values()) refreshMailbox(box.context, box.mailbox);
  return { added, checked, moved };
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
