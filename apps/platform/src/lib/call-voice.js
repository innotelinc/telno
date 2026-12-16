import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { HttpError, badRequest, forbidden, notFound } from './errors.js';
import { transcribe } from './ai.js';
import { logEvent } from './audit.js';
import { decodeWav } from './voiceprint.js';
import { cloneProvider, cloneStreamReference, convertWithSample, prepareSample } from './voice-clone.js';
import { activeCall } from './live-calls.js';
import { closeCallStreams } from './call-streams.js';

/**
 * Live-call voice consent.
 *
 * A caller's voice is not cloned from a recording made before the call or from
 * a checkbox. The caller confirms on the call, the platform transcribes that
 * answer and checks it, and only then accepts a sample from the same active
 * call. The files live under their consent row and are deleted when the caller
 * withdraws or the call ends.
 */

export const CALL_CONSENT_STATEMENT = 'I consent to Telno cloning my voice for this call.';
export const CALL_CONSENT_CODEWORD = 'I consent';
export const DTMF_CONSENT_DIGIT = '1';

const NEGATIVE = /\b(no|not|never|don't|dont|doesn't|won't|cannot|can't|refuse|decline|without|stop)\b/i;
const CONSENT_WORD = /\b(consent|consenting|consented|agree|agreed|permission)\b/i;
const YES_WORD = /\b(yes|yeah|yep|ok|okay|sure)\b/i;
const CLONE_WORD = /\b(clone|cloning|cloned|voice|record|recording)\b/i;

const consentRoot = () => resolve(config.dataDir, 'voice-call-consents');
const consentDir = (id) => resolve(consentRoot(), String(id).replace(/[^A-Za-z0-9_-]/g, ''));
const consentAudioPath = (id) => resolve(consentDir(id), 'consent.wav');
const sampleAudioPath = (id) => resolve(consentDir(id), 'sample.wav');

const view = (row) => ({
  id: row.id,
  extension: row.extension,
  callId: row.call_id,
  status: row.status,
  statement: row.consent_statement || CALL_CONSENT_STATEMENT,
  method: row.consent_method || 'spoken',
  transcript: row.transcript || '',
  createdAt: row.created_at,
  confirmedAt: row.confirmed_at || '',
  sampleStored: !!row.sample_path,
  consentAudioStored: !!row.consent_audio_path,
});

/**
 * The caller's answer has to be affirmative; "do not clone my voice" is not
 * consent. The short codeword "I consent" (or "I agree") is enough, and a yes
 * answer that names cloning or the voice is also accepted.
 */
export function confirmsConsent(text) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean || NEGATIVE.test(clean)) return false;
  if (CONSENT_WORD.test(clean)) return true;
  return YES_WORD.test(clean) && CLONE_WORD.test(clean);
}

const scifGuard = (line) => {
  if (line?.scif) throw forbidden('SCIF lines never record caller audio; turn SCIF off to clone a caller voice');
};

function requireActiveCall(accountId, extension, callId) {
  const call = activeCall(accountId, extension);
  if (!call || !['incall', 'hold'].includes(call.state)) {
    throw badRequest('The call must be connected before asking the caller for consent');
  }
  if (!call.callId || !callId || call.callId !== String(callId)) {
    throw badRequest('The active call could not be verified; reconnect the softphone and try again');
  }
  return call;
}

function rowFor(accountId, id) {
  const row = db_.get('SELECT * FROM voice_call_consents WHERE id = ? AND account_id = ?', [String(id), accountId]);
  if (!row) throw notFound('That call consent was not found');
  return row;
}

const STREAM_TICKET_TTL_MS = 30_000;
const streamTickets = new Map();

// A touch-tone consent request waits for the caller to press 1 on the phone
// keypad. The switch reports the keypress over AMI (see telephony/index.js),
// and the softphone polls the request until it is confirmed or it expires.
const DTMF_TTL_MS = 60_000;
const pendingDtmf = new Map();
const pendingKey = (accountId, extension) => `${accountId || ''}:${extension || ''}`;

function prunePendingDtmf(nowMs = Date.now()) {
  for (const [key, entry] of pendingDtmf) {
    if (entry.expires < nowMs) pendingDtmf.delete(key);
  }
}

function insertConsent({
  accountId,
  extension,
  callId,
  method,
  statement,
  transcript,
  actor = '',
  audioBuffer = null,
}) {
  const id = newId('vcc_');
  const dir = consentDir(id);
  const at = now();
  try {
    if (audioBuffer) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(consentAudioPath(id), prepareSample(audioBuffer, 16000));
    }
    db_.run(
      `INSERT INTO voice_call_consents
        (id, account_id, extension, call_id, consent_statement, consent_audio_path, transcript,
         consent_method, status, sample_path, created_by, created_at, confirmed_at, deleted_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'confirmed', '', ?, ?, ?, '', ?)`,
      [
        id,
        accountId,
        extension,
        String(callId),
        statement,
        audioBuffer ? 'consent.wav' : '',
        transcript,
        method,
        String(actor || '').slice(0, 120),
        at,
        at,
        at,
      ]
    );
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return view(db_.get('SELECT * FROM voice_call_consents WHERE id = ?', [id]));
}

/** Start waiting for the caller to press 1 on the phone keypad. */
export function startDtmfConsent({ accountId, extension, callId }) {
  if (!extension) throw badRequest('An extension is required');
  scifGuard(extension);
  requireActiveCall(accountId, extension.extension, callId);
  prunePendingDtmf();
  const id = newId('vcd_');
  pendingDtmf.set(pendingKey(accountId, extension.extension), {
    id,
    accountId,
    extension: extension.extension,
    callId: String(callId),
    expires: Date.now() + DTMF_TTL_MS,
    consentId: '',
  });
  return {
    requestId: id,
    digit: DTMF_CONSENT_DIGIT,
    expiresIn: Math.floor(DTMF_TTL_MS / 1000),
  };
}

/** Poll one touch-tone request for the confirmed consent it produced. */
export function dtmfConsentStatus({ accountId, id }) {
  prunePendingDtmf();
  for (const entry of pendingDtmf.values()) {
    if (entry.id !== String(id) || entry.accountId !== accountId) continue;
    if (!entry.consentId) return { status: 'waiting' };
    const row = db_.get('SELECT * FROM voice_call_consents WHERE id = ?', [entry.consentId]);
    if (!row || row.status !== 'confirmed') return { status: 'expired' };
    return { status: 'confirmed', consent: view(row) };
  }
  return { status: 'expired' };
}

/**
 * One keypress from the switch's AMI session. Only the digit 1 confirms, only
 * while a consent request is waiting on this line, and only while the same
 * call is connected and off hold.
 */
export function noteCallerDtmf({ extension, digit, at = Date.now() }) {
  if (String(digit || '') !== DTMF_CONSENT_DIGIT) return false;
  prunePendingDtmf(at);
  let confirmed = false;
  for (const entry of pendingDtmf.values()) {
    if (confirmed) break;
    if (entry.extension !== String(extension) || entry.consentId || entry.expires < at) continue;
    const line = db_.get('SELECT * FROM extensions WHERE extension = ?', [entry.extension]);
    if (!line || line.scif) continue;
    const call = activeCall(entry.accountId, entry.extension);
    if (!call || call.state !== 'incall' || !call.callId || call.callId !== entry.callId) continue;
    const consent = insertConsent({
      accountId: entry.accountId,
      extension: entry.extension,
      callId: entry.callId,
      method: 'dtmf',
      statement: `Caller pressed ${DTMF_CONSENT_DIGIT} on the phone keypad.`,
      transcript: `Touch-tone ${DTMF_CONSENT_DIGIT}`,
      actor: 'caller-dtmf',
    });
    entry.consentId = consent.id;
    logEvent({
      actor: 'caller-dtmf',
      action: 'voice.call_consent',
      subject: entry.extension,
      detail: `call ${entry.callId} consent ${consent.id} via touch-tone ${DTMF_CONSENT_DIGIT}`,
    });
    confirmed = true;
  }
  return confirmed;
}

/** Operator override: the operator confirms the caller consented on this call. */
export function createOverrideConsent({ accountId, extension, callId, actor = '', reason = '' }) {
  if (!extension) throw badRequest('An extension is required');
  scifGuard(extension);
  requireActiveCall(accountId, extension.extension, callId);
  const note = String(reason || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  return insertConsent({
    accountId,
    extension: extension.extension,
    callId: String(callId),
    method: 'override',
    statement: 'Operator override: the operator confirmed the caller consented on this call.',
    transcript: note || `Operator override by ${actor || 'operator'}`,
    actor,
  });
}

function pruneStreamTickets() {
  const nowMs = Date.now();
  for (const [key, ticket] of streamTickets) {
    if (ticket.expires < nowMs) streamTickets.delete(key);
  }
}

/**
 * Everything a live caller-voice stream needs before it may open.
 *
 * The stream runs on the active call and uses the sample captured after the
 * caller's spoken consent. It is refused on hold, on a different call, after a
 * withdrawal, and on SCIF lines.
 */
export function callStreamContext({ accountId, id }) {
  const row = rowFor(accountId, id);
  if (row.status !== 'confirmed') throw forbidden('That call consent is no longer active');
  const line = db_.get('SELECT scif FROM extensions WHERE extension = ?', [row.extension]);
  scifGuard(line);
  const call = activeCall(accountId, row.extension);
  if (!call || call.state !== 'incall') {
    throw badRequest('The call must be connected and off hold to stream the caller voice');
  }
  if (!call.callId || call.callId !== String(row.call_id)) {
    throw badRequest('The active call could not be verified; reconnect the softphone and try again');
  }
  if (!row.sample_path || !existsSync(sampleAudioPath(row.id))) {
    throw badRequest('Record the caller voice sample after consent first');
  }
  if (cloneProvider() !== 'chatterbox') {
    throw new HttpError(503, 'voice_stream_unavailable', 'Live caller voice streaming needs the local Chatterbox service');
  }
  return { row, line, call };
}

/** The consent row and its stored reference clip for a stream connection. */
export function callStreamReference({ accountId, id }) {
  const { row } = callStreamContext({ accountId, id });
  return { consent: view(row), reference: readFileSync(sampleAudioPath(row.id)) };
}

/** Mint a single-use, short-lived websocket ticket for one active consent. */
export function issueCallStreamTicket({ accountId, id }) {
  callStreamContext({ accountId, id });
  pruneStreamTickets();
  const ticket = `vcs_${randomBytes(24).toString('base64url')}`;
  streamTickets.set(ticket, {
    kind: 'consent',
    accountId,
    id: String(id),
    expires: Date.now() + STREAM_TICKET_TTL_MS,
  });
  return { ticket, expiresIn: Math.floor(STREAM_TICKET_TTL_MS / 1000) };
}

/**
 * Everything a saved (or Echo-imported) clone needs to replace the outgoing
 * microphone on a connected call. SCIF is deliberately allowed: the clone's
 * reference was consented when it was created, and no caller audio is recorded
 * or sent to the converter.
 */
export function savedCloneStreamContext({ accountId, id, extension }) {
  const ext = String(extension || '').trim();
  const line = db_.get('SELECT * FROM extensions WHERE extension = ? AND account_id = ?', [ext, accountId]);
  if (!line) throw badRequest('Choose a line on this account to use a cloned voice');
  if (cloneProvider() !== 'chatterbox') {
    throw new HttpError(503, 'voice_stream_unavailable', 'Live cloned voice needs the local Chatterbox service');
  }
  const { clone, reference } = cloneStreamReference(accountId, id);
  const call = activeCall(accountId, line.extension);
  if (!call || call.state !== 'incall') {
    throw badRequest('The call must be connected and off hold to use a cloned voice');
  }
  return { clone, line, call, reference };
}

/** Mint a ticket for a saved clone on one line's active call. */
export function issueSavedCloneStreamTicket({ accountId, id, extension }) {
  const context = savedCloneStreamContext({ accountId, id, extension });
  pruneStreamTickets();
  const ticket = `vcs_${randomBytes(24).toString('base64url')}`;
  streamTickets.set(ticket, {
    kind: 'clone',
    accountId,
    id: String(id),
    extension: context.line.extension,
    expires: Date.now() + STREAM_TICKET_TTL_MS,
  });
  return { ticket, expiresIn: Math.floor(STREAM_TICKET_TTL_MS / 1000) };
}

export function savedCloneStreamReference({ accountId, id, extension }) {
  const context = savedCloneStreamContext({ accountId, id, extension });
  return {
    cloneId: String(context.clone.id),
    cloneName: context.clone.name,
    callId: context.call.callId || '',
    reference: context.reference,
  };
}

export function savedCloneStreamAllowed(accountId, id, extension) {
  try {
    savedCloneStreamContext({ accountId, id, extension });
    return true;
  } catch {
    return false;
  }
}

export function takeCallStreamTicket(value) {
  pruneStreamTickets();
  const key = String(value || '');
  const ticket = streamTickets.get(key);
  if (!ticket) return null;
  streamTickets.delete(key);
  return ticket.expires >= Date.now() ? ticket : null;
}

/** True while a stream for this consent is still allowed to carry audio. */
export function callStreamAllowed(accountId, id) {
  try {
    callStreamContext({ accountId, id });
    return true;
  } catch {
    return false;
  }
}

/** Record the caller's spoken consent for one active call. */
export async function createCallConsent({ accountId, extension, callId, buffer, actor = '' }) {
  if (!extension) throw badRequest('An extension is required');
  scifGuard(extension);
  requireActiveCall(accountId, extension.extension, callId);
  const wav = decodeWav(buffer);
  if (wav.seconds < 1) throw badRequest('Record at least one second of the caller confirming consent');
  if (wav.seconds > 30) throw badRequest('The consent recording must be 30 seconds or shorter');

  const heard = await transcribe({ buffer, filename: 'call-consent.wav', mime: 'audio/wav' });
  if (!heard.ok) {
    throw new HttpError(
      503,
      'consent_check_unavailable',
      `Voice consent could not be checked: ${heard.error || 'speech recognition is not configured'}`
    );
  }
  const transcript = String(heard.text || '').replace(/\s+/g, ' ').trim().slice(0, 2000);
  if (!confirmsConsent(transcript)) {
    throw new HttpError(
      422,
      'consent_not_confirmed',
      'The caller did not clearly confirm consent. Record the answer again.',
      { transcript }
    );
  }

  return insertConsent({
    accountId,
    extension: extension.extension,
    callId: String(callId),
    method: 'spoken',
    statement: CALL_CONSENT_STATEMENT,
    transcript,
    actor,
    audioBuffer: buffer,
  });
}

/** Store the caller's voice sample only after that consent is confirmed. */
export function storeCallSample({ accountId, id, buffer }) {
  const row = rowFor(accountId, id);
  if (row.status !== 'confirmed') throw forbidden('Consent must be confirmed before capturing a voice sample');
  const line = db_.get('SELECT scif FROM extensions WHERE extension = ?', [row.extension]);
  scifGuard(line);
  requireActiveCall(accountId, row.extension, row.call_id);
  const wav = decodeWav(buffer);
  if (wav.seconds < 3) throw badRequest('Record at least three seconds of the caller speaking');
  if (wav.seconds > 30) throw badRequest('The caller voice sample must be 30 seconds or shorter');

  const dir = consentDir(row.id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(sampleAudioPath(row.id), prepareSample(buffer, 24000));
  db_.run(`UPDATE voice_call_consents SET sample_path = 'sample.wav', updated_at = ? WHERE id = ?`, [now(), row.id]);
  return view(db_.get('SELECT * FROM voice_call_consents WHERE id = ?', [row.id]));
}

/** Convert a clip into the consented caller's voice with the local Chatterbox service. */
export async function convertCallAudio({ accountId, id, buffer }) {
  const row = rowFor(accountId, id);
  if (row.status !== 'confirmed') throw forbidden('That call consent is no longer active');
  const line = db_.get('SELECT scif FROM extensions WHERE extension = ?', [row.extension]);
  scifGuard(line);
  requireActiveCall(accountId, row.extension, row.call_id);
  if (!row.sample_path || !existsSync(sampleAudioPath(row.id))) {
    throw badRequest('Record the caller voice sample after consent first');
  }
  const wav = decodeWav(buffer);
  if (wav.seconds > 120) throw badRequest('The clip to convert must be two minutes or shorter');
  const reference = readFileSync(sampleAudioPath(row.id));
  return convertWithSample(reference, buffer);
}

/** Delete one consent and its audio immediately. */
export function withdrawCallConsent({ accountId, id }) {
  const row = db_.get('SELECT * FROM voice_call_consents WHERE id = ? AND account_id = ?', [String(id), accountId]);
  if (!row) return { removed: false };
  rmSync(consentDir(row.id), { recursive: true, force: true });
  const at = now();
  db_.run(
    `UPDATE voice_call_consents
        SET status = 'deleted', deleted_at = ?, updated_at = ?, consent_audio_path = '', sample_path = ''
      WHERE id = ?`,
    [at, at, row.id]
  );
  closeCallStreams(row.id, 'consent_withdrawn');
  return { removed: true, id: row.id };
}

/** End-of-call cleanup: every live consent for this line loses its audio. */
export function cleanupCallConsents(accountId, extension) {
  const rows = db_.all(
    `SELECT id FROM voice_call_consents
      WHERE account_id = ? AND extension = ? AND status <> 'deleted'`,
    [accountId, String(extension)]
  );
  for (const row of rows) withdrawCallConsent({ accountId, id: row.id });
  for (const [key, entry] of pendingDtmf) {
    if (entry.accountId === accountId && entry.extension === String(extension)) pendingDtmf.delete(key);
  }
  if (rows.length) {
    logEvent({
      actor: 'softphone',
      action: 'voice.call_consent_cleanup',
      subject: String(extension),
      detail: `${rows.length} live consent recording(s) deleted`,
    });
  }
  return rows.length;
}

export const callConsentView = view;
