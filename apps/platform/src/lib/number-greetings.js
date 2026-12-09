/**
 * A greeting per number, inside the line's one mailbox.
 *
 * A line can answer several numbers, and the person a caller reached is not
 * always the same person: the number a customer ported in may want its own
 * words even though the messages belong with the rest of the line's mail. So
 * the greeting is stored against the number, while the mailbox stays the line's
 * own.
 *
 * The switch picks a greeting by mailbox folder, so a number with its own
 * greeting gets its own voicemail context (`num<digits>`): `unavail.wav` and
 * `busy.wav` live there, and the message folders (INBOX, Urgent, Old) are
 * symbolic links to the line's real ones. A message left on that number is
 * therefore written straight into the mailbox the console already reads, and a
 * number that has no greeting of its own simply rings the line's own context.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db_, now } from '../db/index.js';
import { config } from '../config.js';
import { formatNumber } from './e164.js';
import { normalize, synthesize } from './tts.js';

const FOLDERS = ['INBOX', 'Urgent', 'Old'];

const spoolDir = () => config.voicemailSpool || '/var/spool/asterisk';

/** Only digits reach a folder name: a number is never a path. */
export const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

export const contextFor = (digits) => `num${digitsOf(digits)}`;

const mailboxOf = (line) => String(line?.extension ?? '').trim().replace(/\D/g, '');

export const contextDir = (digits) => join(spoolDir(), 'voicemail', contextFor(digits));

const greetingPath = (digits, line, kind) =>
  join(contextDir(digits), mailboxOf(line), `${kind === 'busy' ? 'busy' : 'unavail'}.wav`);

const hasGreetingFile = (digits, line, kind) =>
  !!mailboxOf(line) && existsSync(greetingPath(digits, line, kind));

/**
 * Make the context's mailbox directory, and point its message folders at the
 * line's own. A message recorded here must appear in the line's mailbox, not in
 * a second inbox nobody opens.
 */
export function ensureContext(line, digits) {
  const digitsValue = digitsOf(digits);
  const mailbox = mailboxOf(line);
  if (!digitsValue || !mailbox) return false;
  const box = join(contextDir(digitsValue), mailbox);
  mkdirSync(box, { recursive: true });
  for (const folder of FOLDERS) {
    const link = join(box, folder);
    if (existsSync(link)) continue;
    const target = join('..', '..', '..', 'default', mailbox, folder);
    mkdirSync(join(spoolDir(), 'voicemail', 'default', mailbox, folder), { recursive: true });
    try {
      symlinkSync(target, link);
    } catch {
      // A filesystem without symlinks still gets a usable folder: messages left
      // here are read by the same sweep, keyed by the line's mailbox.
      mkdirSync(link, { recursive: true });
    }
  }
  return true;
}

const rowFor = (numberId) => db_.get('SELECT * FROM number_greetings WHERE number_id = ?', [numberId]);

const numberRow = (lineId, numberId) =>
  db_.get(
    `SELECT n.id, n.e164 FROM numbers n
      WHERE n.id = ?
        AND (n.id = (SELECT number_id FROM extensions WHERE id = ?)
             OR n.id IN (SELECT number_id FROM extension_numbers WHERE extension_id = ?))`,
    [numberId, lineId, lineId]
  );

const isPrimary = (lineId, numberId) =>
  String(db_.get('SELECT number_id AS id FROM extensions WHERE id = ?', [lineId])?.id || '') === String(numberId);

const displayOf = (number) => (number?.e164 ? formatNumber(number.e164) : '');

/** What the panel shows for one number: its own words, or the line's. */
export function numberGreetingView(line, number) {
  const row = rowFor(number.id);
  const fallback = String(line?.greeting_unavail || '').trim();
  const busyFallback = String(line?.greeting_busy || '').trim();
  return {
    numberId: number.id,
    digits: digitsOf(number.e164),
    display: displayOf(number),
    primary: !!number.primary,
    own: !!row,
    unavailable: row ? String(row.greeting_unavail || '') : '',
    busy: row ? String(row.greeting_busy || '') : '',
    customUnavailable: row ? !!row.greeting_unavail_custom : false,
    customBusy: row ? !!row.greeting_busy_custom : false,
    uploaded: {
      unavail: row ? !!row.greeting_unavail_upload : false,
      busy: row ? !!row.greeting_busy_upload : false,
    },
    voice: row ? String(row.greeting_voice || '') : '',
    updatedAt: row?.greeting_updated_at || null,
    // The words a caller hears today: this number's own, or the line's.
    effectiveUnavailable: (row && String(row.greeting_unavail || '').trim()) || fallback,
    effectiveBusy: (row && String(row.greeting_busy || '').trim()) || busyFallback,
    files: {
      unavail: hasGreetingFile(number.e164, line, 'unavail'),
      busy: hasGreetingFile(number.e164, line, 'busy'),
    },
  };
}

export function numberGreetingsFor(line, numbers) {
  return (numbers || []).map((number) => numberGreetingView(line, number));
}

/** Every number greeting the switch needs a context for, for voicemail.conf. */
export function numberGreetingContexts() {
  return db_.all(
    `SELECT ng.number_id, ng.extension_id, n.e164, e.extension, e.display_name, e.email
       FROM number_greetings ng
       JOIN numbers n ON n.id = ng.number_id
       JOIN extensions e ON e.id = ng.extension_id
      WHERE e.voicemail = 1 AND e.enabled = 1`
  );
}

/**
 * Which voicemail context answers a call that arrived on this number, or '' for
 * the line's own. This is what the dialplan reads to pick the greeting.
 */
export function contextForNumberId(numberId) {
  const row = db_.get('SELECT number_id FROM number_greetings WHERE number_id = ?', [numberId]);
  if (!row) return '';
  const number = db_.get('SELECT e164 FROM numbers WHERE id = ?', [numberId]);
  return number ? contextFor(number.e164) : '';
}

/**
 * Speak and store a number's greeting.
 *
 * An empty field means "use the line's greeting": the row is removed, the
 * switch plays the line's own words again, and nothing is left behind that
 * would keep greeting a caller with words nobody wrote.
 */
export async function saveNumberGreeting(lineId, numberId, { unavailable, busy, voice } = {}) {
  const line = db_.get('SELECT * FROM extensions WHERE id = ?', [lineId]);
  if (!line) throw new Error('That line does not exist');
  if (!line.voicemail) throw new Error('This line has no voicemail box to greet a caller from');
  const number = numberRow(lineId, numberId);
  if (!number) throw new Error('That number does not answer this line');

  const text = unavailable === undefined ? undefined : String(unavailable ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const busyText = busy === undefined ? undefined : String(busy ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
  const existing = rowFor(numberId);

  const nextUnavailable = text === undefined ? String(existing?.greeting_unavail || '') : text;
  const nextBusy = busyText === undefined ? String(existing?.greeting_busy || '') : busyText;

  if (!nextUnavailable && !nextBusy) {
    deleteNumberGreeting(numberId);
    return numberGreetingView(line, { id: numberId, e164: number.e164, primary: false });
  }

  const digits = digitsOf(number.e164);
  ensureContext(line, digits);
  const chosenVoice = voice === undefined ? String(existing?.greeting_voice || '') : String(voice ?? '').trim().slice(0, 60);
  const uploaded = {
    unavail: existing && text === undefined ? !!existing.greeting_unavail_upload : false,
    busy: existing && busyText === undefined ? !!existing.greeting_busy_upload : false,
  };

  if (nextUnavailable && !uploaded.unavail) {
    const spoken = await synthesize(nextUnavailable, { voice: chosenVoice || line.greeting_voice });
    writeFileSync(greetingPath(number.e164, line, 'unavail'), spoken.buffer);
  }
  if (nextBusy && !uploaded.busy) {
    const spoken = await synthesize(nextBusy, { voice: chosenVoice || line.greeting_voice });
    writeFileSync(greetingPath(number.e164, line, 'busy'), spoken.buffer);
  }

  const fields = {
    greeting_unavail: nextUnavailable,
    greeting_busy: nextBusy,
    greeting_unavail_custom: nextUnavailable ? 1 : 0,
    greeting_busy_custom: nextBusy ? 1 : 0,
    greeting_unavail_upload: nextUnavailable ? (uploaded.unavail ? 1 : 0) : 0,
    greeting_busy_upload: nextBusy ? (uploaded.busy ? 1 : 0) : 0,
    greeting_voice: chosenVoice,
  };

  if (existing) {
    db_.run(
      `UPDATE number_greetings SET greeting_unavail = ?, greeting_busy = ?, greeting_unavail_custom = ?,
              greeting_busy_custom = ?, greeting_unavail_upload = ?, greeting_busy_upload = ?,
              greeting_voice = ?, greeting_updated_at = ?, updated_at = ?
        WHERE number_id = ?`,
      [
        fields.greeting_unavail,
        fields.greeting_busy,
        fields.greeting_unavail_custom,
        fields.greeting_busy_custom,
        fields.greeting_unavail_upload,
        fields.greeting_busy_upload,
        fields.greeting_voice,
        now(),
        now(),
        numberId,
      ]
    );
  } else {
    db_.run(
      `INSERT INTO number_greetings
         (number_id, extension_id, greeting_unavail, greeting_busy, greeting_unavail_custom,
          greeting_busy_custom, greeting_unavail_upload, greeting_busy_upload, greeting_voice,
          greeting_updated_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        numberId,
        lineId,
        fields.greeting_unavail,
        fields.greeting_busy,
        fields.greeting_unavail_custom,
        fields.greeting_busy_custom,
        fields.greeting_unavail_upload,
        fields.greeting_busy_upload,
        fields.greeting_voice,
        now(),
        now(),
        now(),
      ]
    );
  }
  return numberGreetingView(line, { id: numberId, e164: number.e164, primary: isPrimary(lineId, numberId) });
}

/** A recording of this number's own, normalised to what the switch plays. */
export async function saveNumberGreetingAudio(lineId, numberId, kind, buffer) {
  const line = db_.get('SELECT * FROM extensions WHERE id = ?', [lineId]);
  if (!line) throw new Error('That line does not exist');
  if (!line.voicemail) throw new Error('This line has no voicemail box to greet a caller from');
  const number = numberRow(lineId, numberId);
  if (!number) throw new Error('That number does not answer this line');
  if (!['unavail', 'busy'].includes(kind)) throw new Error('A greeting is either unavailable or busy');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('The recording is empty');

  ensureContext(line, number.e164);
  writeFileSync(greetingPath(number.e164, line, kind), normalize(buffer));

  const existing = rowFor(numberId);
  if (existing) {
    db_.run(
      `UPDATE number_greetings SET greeting_${kind}_upload = 1, greeting_updated_at = ?, updated_at = ?
        WHERE number_id = ?`,
      [now(), now(), numberId]
    );
  } else {
    // A recording with no words yet still needs a row: the switch only plays a
    // context's greeting when the number is on record as having its own.
    db_.run(
      `INSERT INTO number_greetings
         (number_id, extension_id, greeting_unavail, greeting_busy, greeting_${kind}_upload,
          greeting_updated_at, created_at, updated_at)
       VALUES (?, ?, '', '', 1, ?, ?, ?)`,
      [numberId, lineId, now(), now(), now()]
    );
  }
  return numberGreetingView(line, { id: numberId, e164: number.e164, primary: false });
}

export const readNumberGreeting = (line, digits, kind) => {
  const file = greetingPath(digits, line, kind);
  return existsSync(file) ? readFileSync(file) : null;
};

/**
 * Forget a number's greeting: its row, its files and its context.
 *
 * Called when the greeting is cleared and when a number stops answering the
 * line, so a number that comes back later does not inherit words written for
 * somebody else's caller.
 */
export function deleteNumberGreeting(numberId) {
  const row = rowFor(numberId);
  db_.run('DELETE FROM number_greetings WHERE number_id = ?', [numberId]);
  const number = db_.get('SELECT e164 FROM numbers WHERE id = ?', [numberId]);
  const digits = digitsOf(number?.e164);
  if (digits) {
    try {
      rmSync(contextDir(digits), { recursive: true, force: true });
    } catch {
      /* a context that cannot be removed is retried on the next change */
    }
  }
  return !!row;
}

/** Drop greetings for numbers that no longer answer a line. */
export function pruneNumberGreetings(extensionId) {
  const live = db_.all(
    `SELECT n.id FROM numbers n
      WHERE n.id = (SELECT number_id FROM extensions WHERE id = ?)
         OR n.id IN (SELECT number_id FROM extension_numbers WHERE extension_id = ?)`,
    [extensionId, extensionId]
  );
  const keep = new Set(live.map((row) => row.id));
  for (const row of db_.all('SELECT number_id FROM number_greetings WHERE extension_id = ?', [extensionId])) {
    if (!keep.has(row.number_id)) deleteNumberGreeting(row.number_id);
  }
}
