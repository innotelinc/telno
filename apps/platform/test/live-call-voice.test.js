/**
 * Live-call voice consent: the caller confirms on the call, the platform checks
 * the recorded answer, and only then accepts a sample from that same call.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-live-call-voice-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ASTERISK_SPOOL_DIR = join(dataDir, 'spool');
process.env.ONBOARDING_REQUIRED = 'false';
process.env.TTS_URL = '';
process.env.ELEVENLABS_API_KEY = '';
process.env.VOICE_CLONE_PROVIDER = 'chatterbox';

let transcript = 'I consent to Telno cloning my voice for this call.';
let convertCalls = 0;

/** A tiny mono 16-bit WAV. decodeWav only needs a valid header and length. */
function wavSeconds(seconds, rate = 16000) {
  const frames = Math.round(rate * seconds);
  const data = Buffer.alloc(frames * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const shortWav = wavSeconds(1.2);
const sampleWav = wavSeconds(3.2);
const clipWav = wavSeconds(1);

const stub = createServer((request, response) => {
  request.resume();
  request.on('end', () => {
    if (request.url === '/audio/transcriptions') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ text: transcript }));
      return;
    }
    if (request.url === '/convert') {
      convertCalls += 1;
      response.writeHead(200, { 'content-type': 'audio/wav' });
      response.end(shortWav);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ detail: 'not found' }));
  });
});
await new Promise((resolve) => stub.listen(0, '127.0.0.1', resolve));
const stubUrl = `http://127.0.0.1:${stub.address().port}`;
process.env.TRANSCRIBE_URL = stubUrl;
process.env.CHATTERBOX_URL = stubUrl;

const { db_ } = await import('../src/db/index.js');
const { insertExtension } = await import('../src/lib/extensions.js');
const { rememberCall, clearCall } = await import('../src/lib/live-calls.js');
const {
  callStreamAllowed,
  callStreamContext,
  callStreamReference,
  confirmsConsent,
  createCallConsent,
  createOverrideConsent,
  dtmfConsentStatus,
  issueCallStreamTicket,
  noteCallerDtmf,
  startDtmfConsent,
  storeCallSample,
  takeCallStreamTicket,
  convertCallAudio,
  withdrawCallConsent,
  cleanupCallConsents,
} = await import('../src/lib/call-voice.js');
const { registerCallStream, activeCallStreamCount } = await import('../src/lib/call-streams.js');

const ACCOUNT = 'acc_live_test';
const EXTENSION = '101';

db_.run('DELETE FROM voice_call_consents');
db_.run('DELETE FROM accounts');
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [ACCOUNT, 'live@example.test', 'Live Tester', 'x', 'owner', 'customer']
);
insertExtension({ extension: EXTENSION, displayName: 'Live Line', accountId: ACCOUNT });
const line = db_.get('SELECT * FROM extensions WHERE extension = ?', [EXTENSION]);

after(async () => {
  clearCall(ACCOUNT, EXTENSION);
  await new Promise((resolve) => stub.close(resolve));
  db_.run('DELETE FROM voice_call_consents');
  db_.run('DELETE FROM accounts');
});

test('affirmative consent passes, refusal and silence do not', () => {
  assert.equal(confirmsConsent('I consent to Telno cloning my voice for this call.'), true);
  assert.equal(confirmsConsent('I consent.'), true);
  assert.equal(confirmsConsent('I agree'), true);
  assert.equal(confirmsConsent('Yes, you can clone my voice.'), true);
  assert.equal(confirmsConsent('I do not consent to cloning my voice.'), false);
  assert.equal(confirmsConsent('Do not clone my voice.'), false);
  assert.equal(confirmsConsent('No'), false);
  assert.equal(confirmsConsent(''), false);
});

test('consent is refused when there is no active call', async () => {
  clearCall(ACCOUNT, EXTENSION);
  await assert.rejects(
    createCallConsent({ accountId: ACCOUNT, extension: line, callId: 'call-0', buffer: shortWav }),
    /call must be connected/
  );
});

test('a negative answer is recorded only as a refusal', async () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: 'call-1', state: 'incall' });
  transcript = 'I do not consent to cloning my voice.';
  await assert.rejects(
    createCallConsent({ accountId: ACCOUNT, extension: line, callId: 'call-1', buffer: shortWav }),
    (error) => error.status === 422 && /did not clearly confirm/.test(error.message)
  );
  transcript = 'I consent to Telno cloning my voice for this call.';
});

test('spoken consent creates a confirmed row and stores its evidence', async () => {
  const consent = await createCallConsent({
    accountId: ACCOUNT,
    extension: line,
    callId: 'call-1',
    buffer: shortWav,
    actor: 'live@example.test',
  });
  assert.equal(consent.status, 'confirmed');
  assert.equal(consent.transcript, transcript);
  assert.equal(consent.consentAudioStored, true);
  assert.equal(consent.sampleStored, false);
  assert.ok(existsSync(join(dataDir, 'voice-call-consents', consent.id, 'consent.wav')));
});

test('a sample is accepted only after consent, and conversion uses the local service', async () => {
  const consent = db_.get('SELECT * FROM voice_call_consents WHERE account_id = ?', [ACCOUNT]);
  const sampled = storeCallSample({ accountId: ACCOUNT, id: consent.id, buffer: sampleWav });
  assert.equal(sampled.sampleStored, true);
  assert.ok(existsSync(join(dataDir, 'voice-call-consents', consent.id, 'sample.wav')));

  const converted = await convertCallAudio({ accountId: ACCOUNT, id: consent.id, buffer: clipWav });
  assert.ok(converted.length > 44);
  assert.equal(converted.subarray(0, 4).toString(), 'RIFF');
  assert.equal(convertCalls, 1);
});

test('a live stream ticket is single-use and bound to the active consent', async () => {
  const consent = db_.get('SELECT * FROM voice_call_consents WHERE account_id = ?', [ACCOUNT]);
  const context = callStreamContext({ accountId: ACCOUNT, id: consent.id });
  assert.equal(context.row.id, consent.id);
  assert.equal(context.call.state, 'incall');
  assert.match(context.call.callId, /^call-/);
  assert.ok(callStreamReference({ accountId: ACCOUNT, id: consent.id }).reference.length > 44);
  assert.equal(callStreamAllowed(ACCOUNT, consent.id), true);
  const { ticket, expiresIn } = issueCallStreamTicket({ accountId: ACCOUNT, id: consent.id });
  assert.ok(expiresIn >= 1);
  const taken = takeCallStreamTicket(ticket);
  assert.equal(taken.accountId, ACCOUNT);
  assert.equal(taken.id, consent.id);
  assert.equal(takeCallStreamTicket(ticket), null);
});

test('withdrawing deletes the consent audio and closes open streams', async () => {
  const consent = db_.get('SELECT * FROM voice_call_consents WHERE account_id = ?', [ACCOUNT]);
  const dir = join(dataDir, 'voice-call-consents', consent.id);
  let closed = '';
  const unregister = registerCallStream(consent.id, (reason) => {
    closed = reason;
  });
  assert.equal(activeCallStreamCount(), 1);
  const result = withdrawCallConsent({ accountId: ACCOUNT, id: consent.id });
  assert.equal(closed, 'consent_withdrawn');
  assert.equal(callStreamAllowed(ACCOUNT, consent.id), false);
  unregister();
  assert.equal(activeCallStreamCount(), 0);
  assert.equal(result.removed, true);
  assert.equal(existsSync(dir), false);
  const row = db_.get('SELECT * FROM voice_call_consents WHERE id = ?', [consent.id]);
  assert.equal(row.status, 'deleted');
  assert.equal(row.sample_path, '');
  assert.equal(row.consent_audio_path, '');
  assert.equal(row.transcript, transcript);
});

test('ending a call cleans up any live consent for the line', async () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: 'call-2', state: 'incall' });
  const consent = await createCallConsent({
    accountId: ACCOUNT,
    extension: line,
    callId: 'call-2',
    buffer: shortWav,
  });
  const dir = join(dataDir, 'voice-call-consents', consent.id);
  const removed = cleanupCallConsents(ACCOUNT, EXTENSION);
  assert.equal(removed, 1);
  assert.equal(existsSync(dir), false);
  clearCall(ACCOUNT, EXTENSION);
});

test('touch-tone 1 confirms consent only while a request is waiting on the active call', () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: 'call-4', state: 'incall' });
  const { requestId } = startDtmfConsent({ accountId: ACCOUNT, extension: line, callId: 'call-4' });
  assert.equal(dtmfConsentStatus({ accountId: ACCOUNT, id: requestId }).status, 'waiting');
  assert.equal(noteCallerDtmf({ extension: EXTENSION, digit: '2' }), false);
  assert.equal(noteCallerDtmf({ extension: EXTENSION, digit: '1' }), true);
  const result = dtmfConsentStatus({ accountId: ACCOUNT, id: requestId });
  assert.equal(result.status, 'confirmed');
  assert.equal(result.consent.method, 'dtmf');
  assert.equal(result.consent.transcript, 'Touch-tone 1');
  assert.equal(result.consent.consentAudioStored, false);
  withdrawCallConsent({ accountId: ACCOUNT, id: result.consent.id });
  cleanupCallConsents(ACCOUNT, EXTENSION);
  clearCall(ACCOUNT, EXTENSION);
});

test('operator override stores the method and audit actor on an active call', () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: 'call-5', state: 'incall' });
  const consent = createOverrideConsent({
    accountId: ACCOUNT,
    extension: line,
    callId: 'call-5',
    actor: 'live@example.test',
    reason: 'Caller said I consent; speech check failed',
  });
  assert.equal(consent.status, 'confirmed');
  assert.equal(consent.method, 'override');
  assert.match(consent.transcript, /speech check failed/);
  assert.equal(consent.consentAudioStored, false);
  withdrawCallConsent({ accountId: ACCOUNT, id: consent.id });
  cleanupCallConsents(ACCOUNT, EXTENSION);
  clearCall(ACCOUNT, EXTENSION);
});

test('SCIF lines never record caller audio for cloning', async () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: 'call-3', state: 'incall' });
  db_.run('UPDATE extensions SET scif = 1 WHERE id = ?', [line.id]);
  const scifLine = db_.get('SELECT * FROM extensions WHERE id = ?', [line.id]);
  await assert.rejects(
    createCallConsent({ accountId: ACCOUNT, extension: scifLine, callId: 'call-3', buffer: shortWav }),
    /SCIF lines never record/
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      createOverrideConsent({ accountId: ACCOUNT, extension: scifLine, callId: 'call-3', actor: 'live@example.test' })
    ),
    /SCIF lines never record/
  );
  db_.run('UPDATE extensions SET scif = 0 WHERE id = ?', [line.id]);
});
