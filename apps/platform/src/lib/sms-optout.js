/**
 * A text can say STOP, and that is a promise the platform has to keep.
 *
 * A carrier forwards the reply like any other text: nothing in the message says
 * "handle this as consent". The word is the whole signal, and the rule is strict
 * about it — an opt-out that is stored but never consulted is the same as no
 * opt-out at all, which is why the send path asks this module before it queues
 * anything at all.
 *
 * Only the word decides, and only when it is the whole message: "STOP" is an
 * opt-out, "please stop by tomorrow" is a person making conversation. Matching
 * ignores case and trailing punctuation because a handset capitalises and a
 * carrier may append a full stop.
 */
import { db_, now } from '../db/index.js';
import { normalizeNumber } from './e164.js';

/** The words the carriers name in their own documentation. */
const STOP_WORDS = new Set(['stop', 'stopall', 'unsubscribe', 'cancel', 'end', 'quit', 'optout']);
const START_WORDS = new Set(['start', 'unstop', 'optin', 'yes']);

/**
 * A number in E.164, or '' when it cannot be one.
 *
 * The consent table is keyed by E.164 because that is what a send has in hand,
 * and a row filed under a differently written number would never be found again.
 */
function e164(value) {
  const parsed = normalizeNumber(value);
  return parsed?.ok ? parsed.e164 : '';
}

/** Lowercase, unpunctuated: what a handset actually sends. */
function tidy(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * What a message asks for, in one word: 'stop', 'start', or ''.
 *
 * `stop all` and `STOPALL` are the same request, so the spaces are removed
 * before the comparison; the length check keeps the match to a message that is
 * only the keyword.
 */
export function consentKeyword(text) {
  const words = tidy(text);
  if (!words) return '';
  const packed = words.replace(/\s/g, '');
  if (STOP_WORDS.has(packed)) return 'stop';
  if (START_WORDS.has(packed)) return 'start';
  return '';
}

/**
 * Record what the number asked for, or forget that it ever asked.
 *
 * One row per number and no history: the state is what the send path needs, and
 * the keyword beside it is what lets a person see which word produced it. A
 * later START overwrites the STOP rather than sitting beside it, because only
 * the most recent request describes what the number wants now.
 */
export function recordConsent(number, keyword, source = '') {
  const key = e164(number);
  if (!key || (keyword !== 'stop' && keyword !== 'start')) return null;
  const state = keyword === 'stop' ? 'opted_out' : 'opted_in';
  const word = tidy(keyword);
  const stamp = now();
  db_.run(
    `INSERT INTO sms_optouts (number, state, keyword, source, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (number) DO UPDATE SET
       state = excluded.state,
       keyword = excluded.keyword,
       source = excluded.source,
       updated_at = excluded.updated_at`,
    [key, state, word, String(source || '').slice(0, 40), stamp, stamp]
  );
  return { number: key, state, keyword: word };
}

/** Whether this number has asked not to be texted. */
export function isOptedOut(number) {
  const key = e164(number);
  if (!key) return false;
  const row = db_.get('SELECT state FROM sms_optouts WHERE number = ?', [key]);
  return row?.state === 'opted_out';
}

/** Every number with a recorded request, newest first, for staff to read. */
export function optOutList() {
  return db_
    .all('SELECT * FROM sms_optouts ORDER BY updated_at DESC LIMIT 500')
    .map((row) => ({
      number: row.number,
      state: row.state,
      keyword: row.keyword,
      source: row.source,
      updatedAt: row.updated_at,
    }));
}

/**
 * Forget a number's request.
 *
 * The way back for a STOP sent by mistake, or a customer who asked to be texted
 * again in person: consent given out loud is still consent, and the platform
 * should not need a database edit to accept it.
 */
export function clearConsent(number) {
  const key = e164(number);
  if (!key) return false;
  const row = db_.get('SELECT number FROM sms_optouts WHERE number = ?', [key]);
  if (!row) return false;
  db_.run('DELETE FROM sms_optouts WHERE number = ?', [key]);
  return true;
}
