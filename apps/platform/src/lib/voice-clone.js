import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { badRequest, HttpError, notFound } from './errors.js';
import { getSecret } from './vault.js';

/**
 * A voice cloned from a recording.
 *
 * The platform owns the row, the account, the consent record and the sample.
 * Two providers can learn the voice:
 *
 *   chatterbox   a local Chatterbox service (MIT). It runs zero-shot TTS from
 *                the stored reference clip and can convert audio with
 *                ChatterboxVC. No sample leaves the deployment.
 *   elevenlabs   the original hosted provider behind ELEVENLABS_API_KEY.
 *
 * A clone is never created without an explicit consent record. A sample of
 * someone other than the account holder needs that speaker's own recorded
 * consent too; a checkbox cannot consent on their behalf.
 */

const apiUrl = () => (process.env.ELEVENLABS_API_URL || 'https://api.elevenlabs.io/v1').replace(/\/+$/, '');
const apiKey = () => getSecret('ELEVENLABS_API_KEY') || process.env.ELEVENLABS_API_KEY || '';
const model = () => process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';

const chatterboxUrl = () => String(process.env.CHATTERBOX_URL || process.env.VOICE_CLONE_URL || '').replace(/\/+$/, '');
const chatterboxModel = () => process.env.CHATTERBOX_MODEL || 'nano';
const chatterboxToken = () => process.env.CHATTERBOX_API_KEY || '';

/** The WebSocket target for live chunked conversion, or null when unset. */
export const chatterboxStreamTarget = () => {
  const base = chatterboxUrl();
  if (!base) return null;
  return {
    url: `${base.replace(/^http/i, 'ws')}/convert/stream`,
    headers: chatterboxToken() ? { authorization: `Bearer ${chatterboxToken()}` } : {},
  };
};

/** Which provider a new clone will use. Empty means cloning is off. */
export const cloneProvider = () => {
  const wanted = String(process.env.VOICE_CLONE_PROVIDER || '').trim().toLowerCase();
  if (wanted === 'chatterbox') return chatterboxUrl() ? 'chatterbox' : '';
  if (wanted === 'elevenlabs') return apiKey() ? 'elevenlabs' : '';
  if (chatterboxUrl()) return 'chatterbox';
  return apiKey() ? 'elevenlabs' : '';
};

/** Whether a key or local service is present. Never reads the key out. */
export const cloneConfigured = () => !!cloneProvider();

export const CLONE_NOT_CONFIGURED =
  'Voice cloning is not configured: set CHATTERBOX_URL for the local Chatterbox service or store ELEVENLABS_API_KEY in the vault (Settings) or the environment';

/* --------------------------------------------------------- Echo import -- */

/** Echo (innotelinc/echo) is a local voice studio; import its voices here. */
const echoUrl = () => String(process.env.ECHO_URL || '').replace(/\/+$/, '');
const echoApiKey = () => getSecret('ECHO_API_KEY') || process.env.ECHO_API_KEY || '';
export const echoConfigured = () => !!echoUrl();

const ECHO_CONSENT_AUDIO_LIMIT = 8 * 1024 * 1024;


export const ECHO_EXPORT_FORMAT = 'echo.voice.v1';
const ECHO_EXPORT_FORMATS = new Set([ECHO_EXPORT_FORMAT, 'echoform.voice.v1']);

/**
 * Read a voice exported from Echo (.echo.json, or a legacy .echoform.json).
 *
 * Echo cleans and scores a reference clip on the local machine, then exports
 * the clip with its consent note and the WAV in base64. This checks the shape
 * before anything reaches the provider, so a wrong file gets a sentence
 * instead of a failed provider call.
 */
export function parseEchoExport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('That file is not an Echo voice export');
  }
  if (!ECHO_EXPORT_FORMATS.has(input.format)) {
    throw new Error(`That file is not an Echo voice export (expected format ${ECHO_EXPORT_FORMAT})`);
  }
  const voice = input.voice && typeof input.voice === 'object' ? input.voice : {};
  const sample = input.sample && typeof input.sample === 'object' ? input.sample : {};
  const raw = String(sample.base64 || '')
    .replace(/^data:[^;]+;base64,/, '')
    .replace(/\s+/g, '');
  if (!raw) throw new Error('The Echo export has no audio sample');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error('The Echo export audio sample is not valid base64');
  }
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) throw new Error('The Echo export has no audio sample');
  if (buffer.length > 4 * 1024 * 1024) throw new Error('A voice sample must be 4 MB or smaller');
  if (
    buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buffer.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) {
    throw new Error('The Echo export audio sample is not a WAV file');
  }

  let consentAudio = null;
  if (input.consent !== undefined && input.consent !== null) {
    if (typeof input.consent !== 'object' || Array.isArray(input.consent)) {
      throw new Error('The Echo export consent recording is not valid');
    }
    const consentRaw = String(input.consent.base64 || '')
      .replace(/^data:[^;]+;base64,/, '')
      .replace(/\s+/g, '');
    if (!consentRaw) throw new Error('The Echo export consent recording has no audio');
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(consentRaw) || consentRaw.length % 4 !== 0) {
      throw new Error('The Echo export consent recording is not valid base64');
    }
    const consentBuffer = Buffer.from(consentRaw, 'base64');
    if (!consentBuffer.length) throw new Error('The Echo export consent recording has no audio');
    if (consentBuffer.length > ECHO_CONSENT_AUDIO_LIMIT) {
      throw new Error('A consent recording must be 8 MB or smaller');
    }
    if (
      consentBuffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
      consentBuffer.subarray(8, 12).toString('ascii') !== 'WAVE'
    ) {
      throw new Error('The Echo export consent recording is not a WAV file');
    }
    consentAudio = consentBuffer;
  }

  return {
    name: String(voice.name || '').trim().slice(0, 60) || 'Cloned voice',
    buffer,
    mime: String(sample.mime || 'audio/wav').trim().slice(0, 60) || 'audio/wav',
    consentType: String(voice.consent_type || '').trim().slice(0, 30),
    consentNote: String(voice.consent_note || '').replace(/\s+/g, ' ').trim().slice(0, 200),
    consentAudio,
  };
}

const ECHO_CONSENT_TYPES = new Set(['self', 'permission', 'synthetic']);
const echoConsentType = (value) => {
  const type = String(value || 'self').trim().toLowerCase();
  return ECHO_CONSENT_TYPES.has(type) ? type : 'self';
};

async function echoRequest(path, timeoutMs = 20_000) {
  const base = echoUrl();
  if (!base) throw badRequest('Echo is not configured: set ECHO_URL to the Echo server');
  let response;
  const headers = { accept: 'application/json' };
  const key = echoApiKey();
  if (key) headers.authorization = `Bearer ${key}`;
  try {
    response = await fetch(`${base}${path}`, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new HttpError(502, 'echo_unreachable', `Echo could not be reached (${err.message})`);
  }
  if (!response.ok) {
    const raw = await response.text().catch(() => '');
    let detail = '';
    try {
      detail = JSON.parse(raw)?.detail || '';
    } catch {
      detail = raw;
    }
    if (response.status === 401 || response.status === 403) {
      throw new HttpError(
        502,
        'echo_unauthorized',
        'Echo rejected the API key. Set ECHO_API_KEY on the platform to a valid Echo key.'
      );
    }
    throw new HttpError(
      502,
      'echo_error',
      `Echo answered ${response.status}${detail ? ` (${String(detail).slice(0, 200)})` : ''}`
    );
  }
  return response;
}

/** List the voices saved in Echo, marking any already imported by this account. */
export async function listEchoVoices(accountId) {
  if (!echoConfigured()) return [];
  const response = await echoRequest('/api/voices');
  const voices = await response.json().catch(() => null);
  if (!Array.isArray(voices)) throw new Error('Echo returned an unexpected voice list');
  const imported = new Map(
    db_
      .all(
        "SELECT id, source_id FROM voice_clones WHERE account_id = ? AND source = 'echo' AND source_id <> ''",
        [accountId]
      )
      .map((row) => [row.source_id, row.id])
  );
  return voices
    .filter((voice) => voice && voice.id)
    .map((voice) => ({
      id: String(voice.id),
      name: String(voice.name || 'Echo voice').slice(0, 60),
      description: String(voice.description || '').slice(0, 240),
      language: String(voice.language || 'en').slice(0, 12),
      consentType: echoConsentType(voice.consent_type),
      consentNote: String(voice.consent_note || '').slice(0, 240),
      durationSeconds: Number(voice.duration_s) || 0,
      qualityScore: Number.isFinite(Number(voice.quality_score)) ? Number(voice.quality_score) : null,
      qualityLabel: String(voice.quality_label || ''),
      createdAt: String(voice.created_at || ''),
      hasConsentAudio: Boolean(voice.has_consent_audio),
      importedCloneId: imported.get(String(voice.id)) || '',
    }));
}

/**
 * Import one Echo voice as a Telno clone. The reference clip and its
 * Echo consent record are copied into the clone; a voice marked as someone
 * else's also needs the speaker's own recorded consent, the same rule as any
 * other clone on this platform.
 */
export async function importEchoVoice({ accountId, actor = '', voiceId, name = '', consentAudio = null }) {
  const id = String(voiceId || '').trim();
  if (!id) throw badRequest('Choose an Echo voice to import');
  if (!echoConfigured()) throw badRequest('Echo is not configured: set ECHO_URL to the Echo server');
  const existing = db_.get(
    "SELECT * FROM voice_clones WHERE account_id = ? AND source = 'echo' AND source_id = ?",
    [accountId, id]
  );
  if (existing) return { clone: view(existing), existing: true };

  const listResponse = await echoRequest('/api/voices');
  const voices = await listResponse.json().catch(() => null);
  if (!Array.isArray(voices)) throw new Error('Echo returned an unexpected voice list');
  const voice = voices.find((entry) => String(entry?.id || '') === id);
  if (!voice) throw notFound('That voice is not in Echo');

  const audioResponse = await echoRequest(`/api/voices/${encodeURIComponent(id)}/reference`, 30_000);
  const buffer = Buffer.from(await audioResponse.arrayBuffer());
  if (!buffer.length) throw new Error('Echo returned no audio for that voice');
  if (buffer.length > 4 * 1024 * 1024) throw badRequest('That Echo voice sample is too large to import');

  const type = echoConsentType(voice.consent_type);
  const note = String(voice.consent_note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  let speakerConsentAudio = Buffer.isBuffer(consentAudio) && consentAudio.length ? consentAudio : null;
  if (type === 'permission' && !speakerConsentAudio && voice.has_consent_audio) {
    const consentResponse = await echoRequest(`/api/voices/${encodeURIComponent(id)}/consent-audio`, 30_000);
    const fetched = Buffer.from(await consentResponse.arrayBuffer());
    if (fetched.length) {
      if (fetched.length > ECHO_CONSENT_AUDIO_LIMIT) {
        throw badRequest('That Echo consent recording is too large to import');
      }
      if (
        fetched.subarray(0, 4).toString('ascii') !== 'RIFF' ||
        fetched.subarray(8, 12).toString('ascii') !== 'WAVE'
      ) {
        throw new Error('Echo returned a consent recording that is not a WAV file');
      }
      speakerConsentAudio = fetched;
    }
  }
  let speaker = 'self';
  let statement;
  if (type === 'permission') {
    speaker = 'other';
    statement = `Echo permission record: the speaker gave this account permission to clone their voice.${note ? ` Note: ${note}` : ''}`;
  } else if (type === 'synthetic') {
    statement = `Synthetic voice from Echo. This is not a real person's voice and the account has the right to use it.${note ? ` Note: ${note}` : ''}`;
  } else {
    statement = `Echo permission record: this is the account holder's own voice, saved with their consent.${note ? ` Note: ${note}` : ''}`;
  }
  const cleanName =
    String(name || voice.name || 'Echo voice')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60) || 'Echo voice';

  const clone = await createClone({
    accountId,
    name: cleanName,
    buffer,
    mime: 'audio/wav',
    actor,
    consent: { confirmed: true, speaker, statement },
    consentAudio: type === 'permission' ? speakerConsentAudio : null,
    source: 'echo',
    sourceId: id,
  });
  return { clone, existing: false };
}

const cloneRoot = () => resolve(config.dataDir, 'voice-clones');
const cloneDir = (id) => join(cloneRoot(), String(id).replace(/[^A-Za-z0-9_-]/g, ''));
const samplePath = (id) => join(cloneDir(id), 'sample.wav');
const consentPath = (id) => join(cloneDir(id), 'consent.wav');

const view = (row) => ({
  id: row.id,
  name: row.name,
  // What a line stores and what the panel shows: the row id, not the provider's.
  voice: `clone:${row.id}`,
  provider: row.provider,
  createdBy: row.created_by || '',
  source: row.source || 'telno',
  sourceId: row.source_id || '',
  consent: {
    recorded: !!row.consent_at,
    speaker: row.consent_speaker || '',
    statement: row.consent_statement || '',
    by: row.consent_by || '',
    at: row.consent_at || '',
    evidence: !!row.consent_evidence,
  },
  createdAt: row.created_at,
});

export const clonesFor = (accountId) =>
  db_
    .all('SELECT * FROM voice_clones WHERE account_id = ? ORDER BY created_at DESC', [accountId])
    .map(view);

/**
 * The stored reference clip for a saved clone, scoped to the account that owns
 * it. Used by the live softphone stream (including on SCIF lines): the clone
 * already has its consent record, and the caller is not recorded or cloned.
 */
export function cloneStreamReference(accountId, id) {
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ? AND account_id = ?', [
    String(id),
    String(accountId),
  ]);
  if (!row) throw notFound('That cloned voice was not found');
  if (row.provider !== 'chatterbox') {
    throw new HttpError(503, 'voice_stream_unavailable', 'Live cloned voice needs a local Chatterbox clone');
  }
  if (!chatterboxUrl()) {
    throw new HttpError(503, 'voice_stream_unavailable', 'The local Chatterbox service is not configured');
  }
  let reference;
  try {
    reference = readFileSync(samplePath(row.id));
  } catch {
    throw badRequest('The stored voice sample is missing; create or import the voice again');
  }
  return { clone: view(row), reference };
}

/** A provider failure reads like a sentence, not like a JSON body in a log. */
async function failure(response, what) {
  const raw = await response.text().catch(() => '');
  let message = '';
  try {
    const parsed = JSON.parse(raw);
    message = parsed?.detail?.message || parsed?.detail || parsed?.message || '';
  } catch {
    message = raw;
  }
  const text = String(message || raw).slice(0, 200);
  if (response.status === 401) return `${what}: the voice provider rejected the key`;
  if (/paid|plan|subscription/i.test(text)) return `${what}: the provider's plan does not include voice cloning`;
  return `${what}: the provider answered ${response.status}${text ? ` (${text})` : ''}`;
}

async function chatterboxFailure(response, what) {
  const raw = await response.text().catch(() => '');
  let message = '';
  try {
    const parsed = JSON.parse(raw);
    message = parsed?.detail || parsed?.message || parsed?.error || '';
  } catch {
    message = raw;
  }
  return `${what}: the local voice service answered ${response.status}${message ? ` (${String(message).slice(0, 200)})` : ''}`;
}

/** Make a provider-neutral WAV sample. sox is optional; a WAV passes through. */
/** Resample and mix a sample to the mono WAV the local provider expects. */
export function prepareSample(buffer, rate = 24000) {
  return toWav(buffer, rate);
}

function toWav(buffer, rate = 24000) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-clone-'));
  const input = join(dir, 'in.wav');
  const output = join(dir, 'out.wav');
  try {
    writeFileSync(input, buffer);
    const sox = spawnSync('sox', [input, '-r', String(rate), '-c', '1', '-b', '16', output], { timeout: 20_000 });
    if (sox.status === 0) {
      const converted = readFileSync(output);
      if (converted.length) return converted;
    }
    return buffer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function consentFrom(raw, evidence) {
  if (!raw || typeof raw !== 'object') throw badRequest('Consent is required before a voice can be cloned');
  if (raw.confirmed !== true) throw badRequest('Confirm that the speaker consented before cloning');
  const speaker = raw.speaker === 'other' ? 'other' : raw.speaker === 'self' ? 'self' : '';
  if (!speaker) throw badRequest('Choose whether this is your own voice or someone else’s');
  const statement = String(raw.statement || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
  if (statement.length < 20) throw badRequest('A consent statement is required');
  if (speaker === 'other' && !(Buffer.isBuffer(evidence) && evidence.length)) {
    throw badRequest('Upload the speaker’s own recorded consent before cloning someone else’s voice');
  }
  return { speaker, statement };
}

async function chatterboxPost(path, payload, timeoutMs = 120_000) {
  const base = chatterboxUrl();
  if (!base) throw new Error('the local Chatterbox service is not configured');
  let response;
  try {
    response = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(chatterboxToken() ? { authorization: `Bearer ${chatterboxToken()}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`the local voice service could not be reached (${err.message})`);
  }
  if (!response.ok) throw new Error(await chatterboxFailure(response, 'Voice cloning'));
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('the local voice service returned no audio');
  return buffer;
}

/**
 * Learn a voice from a recording and keep it against the account.
 *
 * `buffer` is the sample; WAV is what the page produces, and sox normalises
 * other formats when it is installed. `consent` is required for every clone.
 * When the speaker is someone other than the account holder, `consentAudio`
 * must carry the speaker's own recorded permission.
 */
export async function createClone({
  accountId,
  name,
  buffer,
  mime = 'audio/wav',
  actor = '',
  consent,
  consentAudio = null,
  source = 'telno',
  sourceId = '',
}) {
  const provider = cloneProvider();
  if (!provider) throw badRequest(CLONE_NOT_CONFIGURED);
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw badRequest('Record or choose a sample first');
  if (buffer.length > 4 * 1024 * 1024) throw badRequest('A voice sample must be 4 MB or smaller');
  const accepted = consentFrom(consent, consentAudio);
  const clean = String(name || '').trim().slice(0, 60) || 'Cloned voice';
  const id = newId('vc_');
  const dir = cloneDir(id);
  mkdirSync(dir, { recursive: true });
  const at = now();
  let providerVoice = '';
  let evidence = '';

  try {
    if (provider === 'chatterbox') {
      writeFileSync(samplePath(id), toWav(buffer, 24000));
      providerVoice = 'sample.wav';
    } else {
      const form = new FormData();
      form.append('name', clean);
      form.append('files', new Blob([buffer], { type: mime }), 'sample.wav');
      form.append(
        'description',
        `Cloned from a recording supplied by ${actor || 'the account'} on ${at.slice(0, 10)} with recorded consent.`
      );

      let response;
      try {
        response = await fetch(`${apiUrl()}/voices/add`, {
          method: 'POST',
          headers: { 'xi-api-key': apiKey() },
          body: form,
          signal: AbortSignal.timeout(120_000),
        });
      } catch (err) {
        throw new Error(`Voice cloning: the provider could not be reached (${err.message})`);
      }
      if (!response.ok) throw new Error(await failure(response, 'Voice cloning'));
      const body = await response.json().catch(() => null);
      if (!body?.voice_id) throw new Error('Voice cloning: the provider returned no voice id');
      providerVoice = String(body.voice_id);
    }

    if (Buffer.isBuffer(consentAudio) && consentAudio.length) {
      writeFileSync(consentPath(id), toWav(consentAudio, 16000));
      evidence = 'consent.wav';
    }

    db_.run(
      `INSERT INTO voice_clones
        (id, account_id, name, provider, provider_voice, created_by,
         consent_statement, consent_speaker, consent_by, consent_at, consent_evidence,
         source, source_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        accountId,
        clean,
        provider,
        providerVoice,
        String(actor || '').slice(0, 120),
        accepted.statement,
        accepted.speaker,
        String(actor || '').slice(0, 120),
        at,
        evidence,
        String(source || 'telno').slice(0, 40),
        String(sourceId || '').slice(0, 120),
        at,
      ]
    );
    return view(db_.get('SELECT * FROM voice_clones WHERE id = ?', [id]));
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Forget a clone.
 *
 * The row goes first: a provider that is unreachable must not leave a line
 * pointing at a voice nobody can delete. Local samples are removed with the
 * row; the hosted provider delete is best effort and its failure is reported.
 */
export async function removeClone(accountId, id) {
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ? AND account_id = ?', [String(id), accountId]);
  if (!row) return { removed: false, providerError: '' };
  db_.run('DELETE FROM voice_clones WHERE id = ?', [row.id]);
  rmSync(cloneDir(row.id), { recursive: true, force: true });
  let providerError = '';
  if (row.provider === 'elevenlabs' && apiKey()) {
    try {
      const response = await fetch(`${apiUrl()}/voices/${encodeURIComponent(row.provider_voice)}`, {
        method: 'DELETE',
        headers: { 'xi-api-key': apiKey() },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok && response.status !== 404) providerError = await failure(response, 'Deleting the voice');
    } catch (err) {
      providerError = `Deleting the voice: ${err.message}`;
    }
  }
  return { removed: true, providerError };
}

/** 16-bit PCM as a canonical 44-byte WAV. Asterisk wants no more than this. */
function pcmToWav(pcm, sampleRate = 8000, channels = 1) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/**
 * Speak one sentence in a cloned voice.
 *
 * `token` is the row id without its `clone:` prefix. A row that is gone is an
 * error rather than a silent fallback: the caller of this function decides what
 * a greeting does when its voice has been deleted.
 */
export async function speakClone(token, text) {
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [String(token)]);
  if (!row) throw new Error('that cloned voice no longer exists');

  if (row.provider === 'chatterbox') {
    if (!chatterboxUrl()) throw new Error('the local Chatterbox service is not configured');
    let reference;
    try {
      reference = readFileSync(samplePath(row.id));
    } catch {
      throw new Error('the stored voice sample is missing');
    }
    return chatterboxPost(
      '/synthesize',
      {
        text,
        reference_base64: reference.toString('base64'),
        model: chatterboxModel(),
      },
      120_000
    );
  }

  if (row.provider !== 'elevenlabs') throw new Error(`that cloned voice uses an unsupported provider (${row.provider})`);
  if (!apiKey()) throw new Error('no provider key');
  let response;
  try {
    response = await fetch(
      `${apiUrl()}/text-to-speech/${encodeURIComponent(row.provider_voice)}?output_format=pcm_8000`,
      {
        method: 'POST',
        headers: { 'xi-api-key': apiKey(), 'content-type': 'application/json', accept: 'audio/pcm' },
        body: JSON.stringify({ text, model_id: model() }),
        signal: AbortSignal.timeout(60_000),
      }
    );
  } catch (err) {
    throw new Error(`the provider could not be reached (${err.message})`);
  }
  if (!response.ok) throw new Error(await failure(response, 'Speech'));
  const pcm = Buffer.from(await response.arrayBuffer());
  if (!pcm.length) throw new Error('the provider returned no audio');
  return pcmToWav(pcm);
}

/**
 * Convert one recording into a cloned voice.
 *
 * This is the same ChatterboxVC model used for speech-to-speech work, but it
 * runs on a complete file. A live call needs the caller's consent recorded
 * first; see docs/LIVE-CALL-VOICE-CLONE.md.
 */
/** Convert audio with a reference sample directly, without a saved voice row. */
export async function convertWithSample(reference, source, { mime = 'audio/wav' } = {}) {
  if (!Buffer.isBuffer(reference) || !reference.length) throw new Error('the caller voice sample is missing');
  if (!Buffer.isBuffer(source) || !source.length) throw badRequest('Record or upload the audio to convert');
  return chatterboxPost(
    '/convert',
    {
      audio_base64: source.toString('base64'),
      mime,
      reference_base64: reference.toString('base64'),
    },
    180_000
  );
}

export async function convertVoice(token, source, { mime = 'audio/wav' } = {}) {
  if (!Buffer.isBuffer(source) || !source.length) throw badRequest('Record or upload the audio to convert');
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [String(token)]);
  if (!row) throw new Error('that cloned voice no longer exists');
  if (row.provider !== 'chatterbox') throw new Error('voice conversion needs a local Chatterbox clone');
  let reference;
  try {
    reference = readFileSync(samplePath(row.id));
  } catch {
    throw new Error('the stored voice sample is missing');
  }
  return convertWithSample(reference, source, { mime });
}
