import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { db_, now } from '../db/index.js';
import { config } from '../config.js';
import { formatNumber } from './e164.js';
import { normalize, synthesize } from './tts.js';
import { chat } from './ai.js';

/**
 * A line's voicemail greeting, spoken from text.
 *
 * Asterisk looks for three files in the mailbox's own spool folder:
 * `unavail.wav` when nobody answers, `busy.wav` when the line is engaged and
 * `greet.wav` as the name greeting. The app and the engine share the spool
 * volume, so writing a WAV here is exactly what the switch plays — no dialplan
 * change and no reload, because the file is read at the moment of the call.
 *
 * Both defaults — unavailable and busy — are generated for every new line:
 * a caller should hear who they reached, even if nobody recorded anything.
 * Customers may replace either with typed text, an AI-written draft or their
 * own uploaded recording.
 */

const SOUNDS = ['unavail', 'busy', 'greet'];

const spoolDir = () => config.voicemailSpool || '/var/spool/asterisk';

/** Only a mailbox Asterisk can name: the extension's own digits. */
const mailboxOf = (value) => String(value ?? '').trim().replace(/\D/g, '');

export const greetingPath = (mailbox, kind = 'unavail') =>
  join(
    spoolDir(),
    'voicemail',
    'default',
    mailboxOf(mailbox),
    `${SOUNDS.includes(kind) ? kind : 'unavail'}.wav`
  );

export const hasGreeting = (mailbox, kind = 'unavail') => !!mailboxOf(mailbox) && existsSync(greetingPath(mailbox, kind));

const labelFor = (line, account) =>
  String(line?.display_name || account?.company || account?.name || '').trim() ||
  (line?.e164 ? formatNumber(line.e164) : `extension ${line?.extension || ''}`);

/**
 * What a caller hears when the line does not answer.
 *
 * Named after the person or business on the line where there is one; a bare
 * number would otherwise be read out as one enormous integer.
 */
export function defaultGreeting(line, account) {
  return `You have reached ${labelFor(line, account)}. Please leave a message after the tone.`;
}

export function defaultBusyGreeting(line) {
  return `The line for ${labelFor(line, null)} is busy. Please leave a message after the tone.`;
}

/**
 * The greeting as the panel should show it: the text that will be spoken, the
 * default it falls back to, and whether a file is already on the switch.
 */
export function greetingView(line, account) {
  const fallback = defaultGreeting(line, account);
  const busyFallback = defaultBusyGreeting(line);
  const unavailable = String(line?.greeting_unavail || '').trim();
  const busy = String(line?.greeting_busy || '').trim();
  return {
    extension: String(line?.extension || ''),
    unavailable: unavailable || fallback,
    busy: busy || busyFallback,
    // Whether a person is responsible for the words, not merely whether the
    // text column happens to be non-empty (a generated default is also stored).
    customUnavailable: !!line?.greeting_unavail_custom,
    customBusy: !!line?.greeting_busy_custom,
    defaultUnavailable: fallback,
    defaultBusy: busyFallback,
    // A recording the customer uploaded. A rename regenerates the defaults, but
    // never replaces their own voice.
    uploaded: {
      unavail: !!line?.greeting_unavail_upload,
      busy: !!line?.greeting_busy_upload,
    },
    updatedAt: line?.greeting_updated_at || null,
    files: {
      unavail: hasGreeting(line?.extension, 'unavail'),
      busy: hasGreeting(line?.extension, 'busy'),
    },
  };
}

const lineRow = (lineId) =>
  db_.get(
    `SELECT e.*, n.e164 FROM extensions e LEFT JOIN numbers n ON n.id = e.number_id WHERE e.id = ?`,
    [lineId]
  );

const accountFor = (accountId) =>
  accountId ? db_.get('SELECT * FROM accounts WHERE id = ?', [accountId]) : null;

/**
 * Speak and store a line's greetings.
 *
 * `force` re-records even when a file exists, which is what "regenerate" means.
 * `refreshDefaults` re-records only the greetings that are still the platform's
 * own words, which is what a rename or an account change needs: a customer's
 * custom text or uploaded recording is left exactly as it is.
 *
 * A line with the box switched off has nowhere to play a greeting, so nothing
 * is written for it.
 */
export async function generateLineGreetings(
  lineId,
  { force = false, refreshDefaults = false, voice = '' } = {}
) {
  const line = lineRow(lineId);
  if (!line) throw new Error('That line does not exist');
  if (!line.voicemail) throw new Error('This line has no voicemail box to greet a caller from');
  const account = accountFor(line.account_id);
  const fallback = defaultGreeting(line, account);
  const customUnavailable = line.greeting_unavail_custom ? String(line.greeting_unavail || '').trim() : '';
  const customBusy = line.greeting_busy_custom ? String(line.greeting_busy || '').trim() : '';
  const text = customUnavailable || fallback;
  // The busy greeting has a default too: every line answers a second call with
  // a voice, not with the switch's own prompt.
  const busy = customBusy || defaultBusyGreeting(line);
  const uploaded = {
    unavail: !!line.greeting_unavail_upload,
    busy: !!line.greeting_busy_upload,
  };

  const results = {};
  const refreshUnavail = force || (refreshDefaults && !customUnavailable);
  if (!uploaded.unavail && (refreshUnavail || !hasGreeting(line.extension, 'unavail'))) {
    const spoken = await synthesize(text, { voice: voice || line.greeting_voice });
    mkdirSync(join(spoolDir(), 'voicemail', 'default', mailboxOf(line.extension)), { recursive: true });
    writeFileSync(greetingPath(line.extension, 'unavail'), spoken.buffer);
    results.unavail = spoken.provider;
  }
  const refreshBusy = force || (refreshDefaults && !customBusy);
  if (!uploaded.busy && (refreshBusy || !hasGreeting(line.extension, 'busy'))) {
    const spoken = await synthesize(busy, { voice: voice || line.greeting_voice });
    mkdirSync(join(spoolDir(), 'voicemail', 'default', mailboxOf(line.extension)), { recursive: true });
    writeFileSync(greetingPath(line.extension, 'busy'), spoken.buffer);
    results.busy = spoken.provider;
  }
  db_.run(
    `UPDATE extensions SET greeting_unavail = ?, greeting_updated_at = ?, updated_at = ? WHERE id = ?`,
    [customUnavailable || fallback, now(), now(), line.id]
  );
  return { ...greetingView(lineRow(line.id), account), generated: results };
}

/**
 * Save what the panel typed and speak it.
 *
 * An empty field means "use the default", not "greet the caller with silence":
 * recording nothing leaves Asterisk's own prompt, which is worse than the
 * brand's own sentence.
 */
export async function saveLineGreeting(lineId, { unavailable, busy, voice } = {}) {
  const line = lineRow(lineId);
  if (!line) throw new Error('That line does not exist');
  const patch = {};
  if (unavailable !== undefined) {
    const text = String(unavailable ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    patch.greeting_unavail = text;
    patch.greeting_unavail_custom = text ? 1 : 0;
  }
  if (busy !== undefined) {
    const text = String(busy ?? '').replace(/\s+/g, ' ').trim().slice(0, 600);
    patch.greeting_busy = text;
    patch.greeting_busy_custom = text ? 1 : 0;
  }
  if (voice !== undefined) patch.greeting_voice = String(voice ?? '').trim().slice(0, 60);
  // Typing new words replaces an uploaded recording; the spoken text is what
  // the panel now says the caller hears.
  if (patch.greeting_unavail !== undefined) patch.greeting_unavail_upload = 0;
  if (patch.greeting_busy !== undefined) patch.greeting_busy_upload = 0;
  if (Object.keys(patch).length) {
    const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
    db_.run(`UPDATE extensions SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), line.id]);
  }
  return generateLineGreetings(line.id, { force: true, voice: patch.greeting_voice });
}

/**
 * A customer's own recording, normalised to what the switch plays.
 *
 * The upload is the greeting from that moment on: the text stays as the
 * fallback a person reads in the panel, but it is no longer what is spoken.
 */
export async function saveGreetingAudio(lineId, kind, buffer) {
  const line = lineRow(lineId);
  if (!line) throw new Error('That line does not exist');
  if (!line.voicemail) throw new Error('This line has no voicemail box to greet a caller from');
  if (!['unavail', 'busy'].includes(kind)) throw new Error('A greeting is either unavailable or busy');
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('The recording is empty');
  const wav = normalize(buffer);
  mkdirSync(join(spoolDir(), 'voicemail', 'default', mailboxOf(line.extension)), { recursive: true });
  writeFileSync(greetingPath(line.extension, kind), wav);
  db_.run(
    `UPDATE extensions SET greeting_${kind}_upload = 1, greeting_updated_at = ?, updated_at = ? WHERE id = ?`,
    [now(), now(), line.id]
  );
  return greetingView(lineRow(line.id), accountFor(line.account_id));
}

/**
 * Draft a greeting with the platform's model: NVIDIA NIM or DeepSeek behind the
 * same OpenAI-compatible gateway, whichever this deployment is pointed at.
 *
 * A model that is not configured is not an error the operator has to solve on
 * this screen: the platform's own sentence is returned as the draft.
 */
export async function composeGreeting(lineId, { kind = 'unavail', tone = '' } = {}) {
  const line = lineRow(lineId);
  if (!line) throw new Error('That line does not exist');
  const account = accountFor(line.account_id);
  const fallback = kind === 'busy' ? defaultBusyGreeting(line) : defaultGreeting(line, account);
  const who = labelFor(line, account);
  const result = await chat({
    messages: [
      {
        role: 'system',
        content:
          'You write short voicemail greetings for a business phone line. Reply with the greeting only: ' +
          'no quotation marks, no stage directions, no explanation. At most 45 words, one or two sentences, ' +
          'warm and professional, and always tell the caller who they reached and to leave a message.',
      },
      {
        role: 'user',
        content: `Line: ${who}. Kind: ${kind === 'busy' ? 'the line is busy' : 'nobody answered'}. Tone: ${tone || 'warm and professional'}.`,
      },
    ],
    temperature: 0.6,
    maxTokens: 160,
  });
  if (!result.ok) return { text: fallback, source: 'default', error: result.error };
  const text = String(result.text)
    .replace(/^[\s"'`]+|[\s"'`]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
  return { text: text || fallback, source: text ? 'ai' : 'default', model: result.model || '' };
}

/** Generate the default for a new customer number (and any sibling lines). */
export async function ensureAccountGreetings(accountId, { force = false, refreshDefaults = false } = {}) {
  if (!accountId) return [];
  const lines = db_.all('SELECT id FROM extensions WHERE account_id = ? AND voicemail = 1', [accountId]);
  const done = [];
  for (const line of lines) {
    // One bad voice must not stop the rest of the account from being greeted.
    try {
      done.push(await generateLineGreetings(line.id, { force, refreshDefaults }));
    } catch (error) {
      done.push({ id: line.id, error: error.message });
    }
  }
  return done;
}

/** Renaming a line renames its mailbox; the recordings have to move with it. */
export function moveGreetings(from, to) {
  const source = join(spoolDir(), 'voicemail', 'default', mailboxOf(from));
  const target = join(spoolDir(), 'voicemail', 'default', mailboxOf(to));
  if (!mailboxOf(from) || !mailboxOf(to) || mailboxOf(from) === mailboxOf(to) || !existsSync(source)) return;
  mkdirSync(target, { recursive: true });
  for (const kind of SOUNDS) {
    const file = join(source, `${kind}.wav`);
    if (existsSync(file)) renameSync(file, join(target, `${kind}.wav`));
  }
}

export const readGreeting = (mailbox, kind = 'unavail') =>
  hasGreeting(mailbox, kind) ? readFileSync(greetingPath(mailbox, kind)) : null;
