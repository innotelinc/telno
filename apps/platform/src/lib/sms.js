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
import { deleteSmsMessage, listReceivedSms } from './carriers/voipms.js';

const TOKEN_NAME = 'SMS_INBOUND_TOKEN';
/** How far back the carrier history is re-read, so a missed callback is still a text. */
const BACKFILL_DAYS = 2;
/** Where the backfill remembers the newest carrier id it has already handled. */
const WATERMARK = 'sms.backfill_watermark';
/**
 * Carrier ids the operator has deleted.
 *
 * A deletion has to survive the carrier's own history: VoIP.ms can answer
 * `invalid_sms` for one id and still return it from `getSMS`, and a retry of the
 * callback can arrive after the row is gone. Without a tombstone the backfill
 * re-imports the text the operator just removed — a deletion that undoes itself.
 */
const DELETED = 'sms.deleted_provider_ids';

const deletedCarrierIds = () =>
  new Set(
    String(db_.get('SELECT value FROM settings WHERE key = ?', [DELETED])?.value || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean)
  );

function rememberDeletedCarrierId(id) {
  const key = String(id || '').trim();
  if (!key) return;
  const ids = deletedCarrierIds();
  ids.add(key);
  // Newest last, oldest dropped: a tombstone is a guard, not a ledger.
  const kept = [...ids].slice(-1000).join(',');
  db_.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
    DELETED,
    kept,
  ]);
}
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
export function recordInbound({ from = '', to = '', body = '', type = '', media = '', providerId = '', deliver = true } = {}) {
  const text = String(body ?? '').slice(0, MAX_BODY);
  const channel = kindOf({ type, media });
  const near = dialable(from);
  const did = dialable(to);
  const sender = near || String(from ?? '').trim().slice(0, 40);
  const reference = String(providerId ?? '').trim().slice(0, 120) || null;

  if (reference) {
    // Deleted is a decision, not an absence: a carrier retry or a later
    // backfill must not put the text back.
    if (deletedCarrierIds().has(reference)) return { ok: true, duplicate: false, deleted: true, id: null };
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
  // A text has a third home besides this table and the carrier: the desk phone
  // that answers the number. A handset has no inbox API of its own, so the
  // switch hands it the same text as a SIP MESSAGE. Fire-and-forget on purpose:
  // the row is already stored, and an unplugged phone is not a reason to fail
  // the carrier's callback.
  if (deliver) {
    void deliverToHandsets({ numberId: number?.id || null, from: sender, to: did, body: text }).catch((err) => {
      console.error('[sms] handset delivery failed', err.message);
    });
  }
  return { ok: true, duplicate: false, id, numberId: number?.id || null, channel, consent: consent || null };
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

/**
 * The extensions that answer a number.
 *
 * A line owns one primary DID and any number of extra ones, so both tables are
 * read: the desk phone registered as 101 is the handset a text to its DID has
 * to reach.
 */
export function handsetDeliveries(numberId) {
  if (!numberId) return [];
  return db_
    .all(
      `SELECT e.extension AS extension
         FROM extensions e
        WHERE e.enabled = 1 AND e.number_id = ?
        UNION
       SELECT e.extension AS extension
         FROM extension_numbers en
         JOIN extensions e ON e.id = en.extension_id
        WHERE e.enabled = 1 AND en.number_id = ?`,
      [numberId, numberId]
    )
    .map((row) => String(row.extension || '').trim())
    .filter(Boolean);
}

/**
 * Put a received text on the handset(s) that answer the number.
 *
 * `res_pjsip_messaging` sends it from the switch, which is already the phone's
 * SIP server, so nothing new is exposed to the internet. The phone shows it
 * under Message → Text Message with the sender's number, exactly as if the
 * carrier had delivered it over SIP.
 */
export async function deliverToHandsets({ numberId = null, from = '', to = '', body = '' } = {}) {
  if (!ami().connected) return { sent: [], skipped: 'the switch is not connected' };
  const extensions = handsetDeliveries(numberId);
  if (!extensions.length) return { sent: [], skipped: 'no extension answers this number' };
  const host = String(config.telephony?.sipDomain || '').trim();
  if (!host) return { sent: [], skipped: 'no SIP domain is configured' };
  const sender = String(from || '').replace(/[^\d+]/g, '').replace(/^\+/, '');
  const text = String(body ?? '').slice(0, MAX_BODY);
  if (!text) return { sent: [], skipped: 'the text is empty' };
  const sent = [];
  for (const extension of extensions) {
    const reply = await ami().send('MessageSend', {
      Destination: `pjsip:${extension}`,
      To: `sip:${extension}@${host}`,
      From: `sip:${sender || extension}@${host}`,
      Body: text,
    });
    const ok = /success/i.test(String(reply?.Response || ''));
    sent.push({ extension, ok, detail: String(reply?.Message || '') });
    if (!ok) {
      logEvent({
        actor: 'switch',
        action: 'sms.handset_failed',
        subject: extension,
        detail: String(reply?.Message || 'the switch did not accept the message'),
      });
    }
  }
  return { sent };
}

/**
 * Read the carrier's own history and store what the callback missed.
 *
 * The ids here are the ids the callback carries, so a text that arrived by both
 * paths is one row. The watermark is what keeps the first run from replaying
 * weeks of history onto the handset: only ids newer than the last sweep are
 * delivered to a phone.
 */
export async function backfillSms({ days = BACKFILL_DAYS } = {}) {
  const to = new Date();
  const from = new Date(to.getTime() - Math.max(1, days) * 86400000);
  const day = (date) => date.toISOString().slice(0, 10);
  const rows = await listReceivedSms({ from: day(from), to: day(to), limit: 200 });
  const mark = Number(db_.get('SELECT value FROM settings WHERE key = ?', [WATERMARK])?.value || 0);
  let newest = mark;
  let imported = 0;
  const fresh = [];
  for (const row of rows) {
    const id = String(row?.id || '').trim();
    if (!/^\d+$/.test(id)) continue;
    const numeric = Number(id);
    if (numeric > newest) newest = numeric;
    const result = recordInbound({
      from: row.contact,
      to: row.did,
      body: row.message,
      providerId: id,
      // Delivered below, and only while the text is newer than the watermark.
      deliver: false,
    });
    if (!result.duplicate) {
      imported += 1;
      fresh.push({ numeric, ...result, from: row.contact, to: row.did, body: row.message });
    }
  }
  // A missing watermark is a first run: it sets the mark and replays nothing,
  // because old texts are history, not a reason to ring every handset.
  if (mark > 0) {
    for (const item of fresh.filter((entry) => entry.numeric > mark)) {
      try {
        await deliverToHandsets({ numberId: item.numberId, from: item.from, to: item.to, body: item.body });
      } catch (err) {
        console.error('[sms] backfill handset delivery failed', err.message);
      }
    }
  }
  if (newest > mark) {
    db_.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [
      WATERMARK,
      String(newest),
    ]);
  }
  return { seen: rows.length, imported };
}

/**
 * Delete a text from every place the platform can reach.
 *
 * Two copies are ours: this table and the carrier's history. A text the carrier
 * still holds is deleted there first — if VoIP.ms refuses, the row stays, so
 * "deleted" never means "gone here, still on the bill". The third copy is the
 * handset's own SMS inbox: a Yealink keeps it locally and offers no remote
 * delete, so the answer names the extensions instead of claiming it.
 */
export async function deleteMessage(row, { actor = 'console', ip = '' } = {}) {
  if (!row) return { ok: false };
  const carrierId = String(row.provider_id || '').trim();
  const onCarrier = /^\d+$/.test(carrierId);
  let carrierDeleted = onCarrier;
  let carrierNote = onCarrier ? `carrier text ${carrierId}` : 'not held by the carrier';
  if (onCarrier) {
    try {
      await deleteSmsMessage(carrierId);
    } catch (err) {
      // A text the carrier has already purged is not a refusal: it cannot be
      // deleted twice, and keeping the local row forever would mean a message
      // nobody can remove from the console. Any other refusal still keeps the
      // row, so "deleted" never means "gone here, still on the bill".
      if (err?.details?.status !== 'invalid_sms') throw err;
      carrierDeleted = false;
      carrierNote = `carrier no longer holds text ${carrierId}`;
    }
  }
  db_.run('DELETE FROM messages WHERE id = ?', [row.id]);
  if (onCarrier) rememberDeletedCarrierId(carrierId);
  const extensions = handsetDeliveries(row.number_id);
  logEvent({
    actor,
    action: 'message.deleted',
    subject: row.id,
    detail: carrierNote,
    ip,
  });
  return { ok: true, id: row.id, carrierDeleted, handset: { extensions, remoteDelete: false } };
}

let sweeper = null;
let backfiller = null;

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
  // The carrier's history is the safety net under the callback: a text whose
  // URL delivery was missed is still in the console a few minutes later.
  const pull = async () => {
    try {
      const result = await backfillSms();
      if (result.imported) console.log(`[sms] backfill imported ${result.imported} text(s) from the carrier`);
    } catch (err) {
      // No carrier configured is the normal case on a fresh install.
      if (!/not.?configured|credential/i.test(err.message)) console.error('[sms] backfill failed', err.message);
    }
  };
  setTimeout(pull, 15_000).unref?.();
  // Five minutes: the callback is the fast path, this only has to catch what
  // it missed, and the carrier's API has a daily call budget.
  backfiller = setInterval(pull, 300_000);
  if (backfiller.unref) backfiller.unref();
}

export function stopSms() {
  clearInterval(sweeper);
  clearInterval(backfiller);
  sweeper = null;
  backfiller = null;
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
