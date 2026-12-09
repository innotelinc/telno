/**
 * Texts on the switch.
 *
 * A carrier delivers an SMS as a SIP MESSAGE, which is not a call: no channel is
 * answered and nothing rings. `res_pjsip_messaging` hands that request to the
 * trunk endpoint's `message_context`, the dialplan there writes the text onto
 * the data volume as a one-record file, and the sweep below turns that receipt
 * into a row. Fax reception uses the same hand-over for the same reason — the
 * switch cannot call back into Node.
 *
 * The carrier's own URL callback lands on the route in `routes/sms.js` and ends
 * in `recordInbound` too, so the moment both paths are on, a text that arrives
 * twice is still one row.
 *
 * Nothing here talks to a messaging provider. A text costs exactly what the
 * carrier charges for it, and the platform adds nothing to that.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { ami } from '../telephony/ami.js';
import { smsInboxPath } from '../telephony/provision.js';
import { logEvent } from './audit.js';
import { normalizeNumber } from './e164.js';
import { consentKeyword, recordConsent } from './sms-optout.js';
import { getSecret, putSecret, secretState } from './vault.js';

const TOKEN_NAME = 'SMS_INBOUND_TOKEN';
/** How much of a text is kept. One carrier SMS is 160 characters; a handset can
 *  send a longer concatenated one, and refusing the tail is not useful. */
const MAX_BODY = 1600;

export function ensureSmsDirs() {
  const root = smsInboxPath();
  mkdirSync(root, { recursive: true });
  return { root, inbox: root };
}

/**
 * The number a receipt names, as E.164.
 *
 * A carrier writes what it has: `+14155550123`, `14155550123`, or a SIP URI
 * such as `sip:14155550123@newyork1.voip.ms`. The registry is keyed by E.164, so
 * the URI is unwrapped and the digits normalized before anything is looked up.
 */
function dialable(value) {
  let raw = String(value ?? '').trim();
  if (!raw) return '';
  const uri = raw.match(/^(?:sips?:|tel:)?([^@;>]+)/i);
  if (uri) raw = uri[1].replace(/^["']|["']$/g, '');
  const normalized = normalizeNumber(raw);
  if (normalized?.ok && normalized.e164) return normalized.e164;
  const digits = raw.replace(/\D/g, '');
  return digits.length >= 10 ? `+${digits}` : '';
}

/** Text, or a picture: multipart means the carrier carried media with it. */
function kindOf({ type = '', media = '' } = {}) {
  if (String(media || '').trim()) return 'mms';
  return /^multipart\//i.test(String(type || '').trim()) ? 'mms' : 'sms';
}

/**
 * One received text, recorded once.
 *
 * `providerId` is the carrier's (or the switch's) own name for the message. It
 * is unique in the table, so a callback the carrier retries, a sweep that runs
 * twice, or the same text arriving over SIP and over HTTP cannot become two
 * rows and two unread marks.
 */
export function recordInbound({ from = '', to = '', body = '', type = '', media = '', providerId = '' } = {}) {
  const text = String(body ?? '').slice(0, MAX_BODY);
  const channel = kindOf({ type, media });
  const near = dialable(from);
  const did = dialable(to);
  const sender = near || String(from ?? '').trim().slice(0, 40);
  const reference = String(providerId ?? '').trim().slice(0, 120) || null;

  if (reference) {
    const seen = db_.get('SELECT id FROM messages WHERE provider_id = ?', [reference]);
    if (seen) return { ok: true, duplicate: true, id: seen.id, channel: db_.get('SELECT channel FROM messages WHERE id = ?', [seen.id])?.channel || channel };
  }

  const number = did ? db_.get('SELECT * FROM numbers WHERE e164 = ?', [did]) : null;
  const id = newId('msg_');
  db_.run(
    `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status, provider_id)
     VALUES (?, ?, 'inbound', ?, ?, ?, ?, 'received', ?)`,
    [id, channel, number?.id || null, sender, did || String(to ?? '').trim().slice(0, 40), text, reference]
  );
  logEvent({
    actor: 'switch',
    action: 'sms.received',
    subject: sender || did,
    detail: `${channel} to ${did || 'an unknown number'}`,
  });
  // A reply that is only the word STOP (or START) is a request, not a message:
  // the row above is the record of what arrived, this is what it asked for.
  const consent = consentKeyword(text);
  if (consent) {
    recordConsent(sender, consent, channel);
    logEvent({
      actor: 'switch',
      action: consent === 'stop' ? 'sms.opted_out' : 'sms.opted_in',
      subject: sender || did,
      detail: `${consent} by text`,
    });
  }
  return { ok: true, duplicate: false, id, channel, consent: consent || null };
}

/**
 * A receipt as the dialplan writes it.
 *
 * Four header lines and then the body, which may itself be several lines: the
 * split is on the first four breaks only, so a text that contains a colon or a
 * newline is still the text that was sent.
 */
export function parseReceipt(raw) {
  const lines = String(raw ?? '').split('\n');
  const record = { from: '', to: '', type: '', body: '' };
  let index = 0;
  for (; index < lines.length && index < 4; index += 1) {
    const line = lines[index];
    const field = line.match(/^(from|to|type|body):\s?(.*)$/i);
    if (!field) break;
    record[field[1].toLowerCase()] = field[2];
  }
  record.body = lines.slice(index).join('\n').trim();
  if (!record.body && !record.from && !record.to) return null;
  return record;
}

/**
 * Turn receipts the switch has finished writing into rows.
 *
 * A file younger than a moment is still being appended to, so it is left for
 * the next sweep; a receipt that cannot be parsed is left in place rather than
 * deleted, because a file nobody can read is evidence, not noise.
 */
export function sweepSmsInbox({ minAgeMs = 2000 } = {}) {
  if (!config.sms.enabled) return { ingested: 0 };
  const dir = ensureSmsDirs().inbox;
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => /\.msg$/i.test(name));
  } catch {
    return { ingested: 0 };
  }
  let ingested = 0;
  for (const name of names) {
    const file = join(dir, name);
    try {
      // `minAgeMs: 0` means "no minimum age", not "skip anything not yet in the
      // past": a file written on a filesystem whose timestamps round up has an
      // mtime a moment ahead of the clock, which is a negative age. Treated as
      // "younger than nothing" it would be skipped on every sweep.
      const age = Date.now() - statSync(file).mtimeMs;
      if (minAgeMs > 0 && age < minAgeMs) continue;
    } catch {
      continue;
    }
    let raw = '';
    try {
      raw = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const parsed = parseReceipt(raw);
    if (!parsed) continue;
    recordInbound({ ...parsed, providerId: `sip:${name.replace(/\.msg$/i, '')}` });
    try {
      unlinkSync(file);
    } catch {
      /* the provider_id is unique, so a receipt read twice is still one row */
    }
    ingested += 1;
  }
  return { ingested };
}

let sweeper = null;

export function startSms() {
  if (sweeper || !config.sms.enabled) return;
  ensureSmsDirs();
  const every = Math.max(5, config.sms.sweepSeconds) * 1000;
  sweeper = setInterval(() => {
    try {
      sweepSmsInbox();
    } catch (err) {
      console.error('[sms] sweep failed', err.message);
    }
  }, every);
  if (sweeper.unref) sweeper.unref();
  // A text that arrived while the API was restarting is still on the volume.
  try {
    sweepSmsInbox();
  } catch (err) {
    console.error('[sms] startup sweep failed', err.message);
  }
}

export function stopSms() {
  clearInterval(sweeper);
  sweeper = null;
}

/** A token for the carrier's callback, minted once and kept in the vault. */
export function smsToken() {
  if (secretState(TOKEN_NAME) === 'absent') {
    putSecret(TOKEN_NAME, randomBytes(24).toString('hex'), 'system');
  }
  return getSecret(TOKEN_NAME);
}

/** Constant-time compare, so a wrong token leaks nothing about the right one. */
export function tokenMatches(candidate) {
  const expected = String(smsToken() || '');
  const given = String(candidate || '');
  if (!expected || !given) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(given);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** The exact URL to paste into the carrier's portal. */
export function smsCallbackUrl() {
  const base = String(config.publicUrl || '').replace(/\/+$/, '');
  const token = smsToken();
  return `${base}/api/public/sms/voipms${token ? `?token=${token}` : ''}`;
}

/**
 * What the switch can actually do with a text on this install.
 *
 * Three separate things have to be true and each fails differently: the module
 * has to be loaded, the carrier's endpoint has to name a context, and that
 * context has to exist in the dialplan. A text that arrives with any one of them
 * missing is dropped by the switch, so the screen reports them apart rather than
 * as one "SMS is down".
 */
export async function smsStatus() {
  const dir = ensureSmsDirs();
  const checks = [];
  const add = (key, label, ok, detail = '') => checks.push({ key, label, ok: !!ok, detail });

  let messaging = false;
  let context = false;
  let endpoint = '';
  let moduleDetail = 'AMI is not connected';
  if (ami().connected) {
    const modules = String((await ami().send('Command', { Command: 'module show like res_pjsip_messaging' }))?.Output || '');
    messaging = /res_pjsip_messaging\.so/.test(modules) && /Running/.test(modules);
    moduleDetail = messaging ? 'res_pjsip_messaging is loaded' : 'res_pjsip_messaging is not loaded';
    const dialplan = String((await ami().send('Command', { Command: 'dialplan show sms-in' }))?.Output || '');
    // The CLI prints `[ Context 'sms-in' created by 'pbx_config' ]`; the check
    // used to look for a bare `[sms-in]` and so called a working context missing.
    context =
      /\[ Context 'sms-in'|\[ sms-in \]|\[sms-in\]/.test(dialplan) && !/no existence/i.test(dialplan);
    const trunk = db_.get('SELECT name FROM trunks WHERE enabled = 1 ORDER BY name LIMIT 1');
    if (trunk) {
      endpoint = String(
        (await ami().send('Command', { Command: `pjsip show endpoint trunk-${trunk.name}-endpoint` }))?.Output || ''
      );
    }
  }
  const wired = /message_context\s*:\s*sms-in/.test(endpoint);

  add('messaging', 'The switch accepts SIP texts', messaging, moduleDetail);
  add('context', 'The dialplan has an [sms-in] context', context, 'Where a text is written down for the console');
  add('endpoint', 'The carrier trunk names that context', wired, wired ? 'message_context=sms-in' : 'The trunk endpoint has no message_context, so a text is refused');
  add('inbox', 'The inbox is writable', true, dir.inbox);

  const tokenState = secretState(TOKEN_NAME);
  add('token', 'The callback token exists', tokenState === 'readable', tokenState === 'absent' ? 'Open this screen with the carrier callback disabled, or set a token' : `Token is ${tokenState}`);

  return {
    ready: messaging && context && wired,
    callbackUrl: smsCallbackUrl(),
    inbox: dir.inbox,
    sweepSeconds: config.sms.sweepSeconds,
    checks,
  };
}

/** Rows the Messages screen can count without a second query per kind. */
export function smsSummary() {
  const count = (sql) => db_.get(sql)?.n || 0;
  return {
    inboundSms: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND channel = 'sms'"),
    inboundMms: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND channel = 'mms'"),
    lastReceived: db_.get("SELECT sent_at FROM messages WHERE direction = 'inbound' ORDER BY sent_at DESC LIMIT 1")?.sent_at || '',
    at: now(),
  };
}
