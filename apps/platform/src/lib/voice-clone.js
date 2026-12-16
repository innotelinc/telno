import { db_, newId, now } from '../db/index.js';
import { getSecret } from './vault.js';

/**
 * A voice cloned from one short recording.
 *
 * The platform has always spoken a greeting in one of its own voices. A clone is
 * the exception: a customer's own voice, learned by a provider from a recording
 * they supplied, and used when that line greets a caller.
 *
 * Two halves, and only one of them is ours:
 *
 *   provider   learns the voice and synthesises speech in it. ElevenLabs is the
 *              only one configured here, behind ELEVENLABS_API_KEY in the vault
 *              or the environment. Nothing is cloned without a key.
 *   platform   owns the row, the account it belongs to, and the name shown in
 *              the panel. `clone:<id>` is what a line stores in greeting_voice,
 *              so deleting the row stops the clone being used even if the
 *              provider still keeps the voice.
 *
 * The audio is returned as the one format Asterisk plays: 8 kHz mono 16-bit WAV.
 * The provider is asked for 8 kHz raw PCM so no transcode is needed on the box.
 */

const apiUrl = () => (process.env.ELEVENLABS_API_URL || 'https://api.elevenlabs.io/v1').replace(/\/+$/, '');
const apiKey = () => getSecret('ELEVENLABS_API_KEY') || process.env.ELEVENLABS_API_KEY || '';
const model = () => process.env.ELEVENLABS_MODEL || 'eleven_multilingual_v2';

/** Whether a key is present. Nothing here reads the key out. */
export const cloneConfigured = () => !!apiKey();

export const ECHOFORM_EXPORT_FORMAT = 'echoform.voice.v1';

/**
 * Read a voice exported from Echoform (.echoform.json).
 *
 * Echoform cleans and scores a reference clip on the local machine, then
 * exports the clip with its consent note and the WAV in base64. This checks
 * the shape before anything reaches the provider, so a wrong file gets a
 * sentence instead of a failed provider call.
 */
export function parseEchoformExport(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('That file is not an Echoform voice export');
  }
  if (input.format !== ECHOFORM_EXPORT_FORMAT) {
    throw new Error(`That file is not an Echoform voice export (expected format ${ECHOFORM_EXPORT_FORMAT})`);
  }
  const voice = input.voice && typeof input.voice === 'object' ? input.voice : {};
  const sample = input.sample && typeof input.sample === 'object' ? input.sample : {};
  const raw = String(sample.base64 || '')
    .replace(/^data:[^;]+;base64,/, '')
    .replace(/\s+/g, '');
  if (!raw) throw new Error('The Echoform export has no audio sample');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    throw new Error('The Echoform export audio sample is not valid base64');
  }
  const buffer = Buffer.from(raw, 'base64');
  if (!buffer.length) throw new Error('The Echoform export has no audio sample');
  if (buffer.length > 4 * 1024 * 1024) throw new Error('A voice sample must be 4 MB or smaller');
  if (
    buffer.subarray(0, 4).toString('ascii') !== 'RIFF' ||
    buffer.subarray(8, 12).toString('ascii') !== 'WAVE'
  ) {
    throw new Error('The Echoform export audio sample is not a WAV file');
  }
  return {
    name: String(voice.name || '').trim().slice(0, 60) || 'Cloned voice',
    buffer,
    mime: String(sample.mime || 'audio/wav').trim().slice(0, 60) || 'audio/wav',
    consentType: String(voice.consent_type || '').trim().slice(0, 30),
    consentNote: String(voice.consent_note || '').replace(/\s+/g, ' ').trim().slice(0, 200),
  };
}

const view = (row) => ({
  id: row.id,
  name: row.name,
  // What a line stores and what the panel shows: the row id, not the provider's.
  voice: `clone:${row.id}`,
  provider: row.provider,
  createdBy: row.created_by || '',
  createdAt: row.created_at,
});

export const clonesFor = (accountId) =>
  db_
    .all('SELECT * FROM voice_clones WHERE account_id = ? ORDER BY created_at DESC', [accountId])
    .map(view);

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

/**
 * Learn a voice from a recording and keep it against the account.
 *
 * `buffer` is a WAV. The provider accepts several formats; WAV is what the page
 * can produce from any browser's recorder, so that is the one it sends.
 */
export async function createClone({ accountId, name, buffer, mime = 'audio/wav', actor = '', consentNote = '' }) {
  if (!cloneConfigured()) {
    throw new Error('Voice cloning is not configured: store ELEVENLABS_API_KEY in the vault (Settings) or the environment');
  }
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw new Error('Record or choose a sample first');
  if (buffer.length > 4 * 1024 * 1024) throw new Error('A voice sample must be 4 MB or smaller');
  const clean = String(name || '').trim().slice(0, 60) || 'Cloned voice';

  const form = new FormData();
  form.append('name', clean);
  form.append('files', new Blob([buffer], { type: mime }), 'sample.wav');
  const note = String(consentNote || '').trim().slice(0, 200);
  form.append(
    'description',
    `Cloned from a recording supplied by ${actor || 'the account'} on ${now().slice(0, 10)}.${note ? ` Consent: ${note}.` : ''}`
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

  const id = newId('vc_');
  db_.run(
    `INSERT INTO voice_clones (id, account_id, name, provider, provider_voice, created_by, created_at)
     VALUES (?, ?, ?, 'elevenlabs', ?, ?, ?)`,
    [id, accountId, clean, String(body.voice_id), String(actor || '').slice(0, 120), now()]
  );
  return view(db_.get('SELECT * FROM voice_clones WHERE id = ?', [id]));
}

/**
 * Forget a clone.
 *
 * The row goes first: a provider that is unreachable must not leave a line
 * pointing at a voice nobody can delete. The provider delete is best effort and
 * its failure is reported to the caller, not hidden.
 */
export async function removeClone(accountId, id) {
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ? AND account_id = ?', [String(id), accountId]);
  if (!row) return { removed: false, providerError: '' };
  db_.run('DELETE FROM voice_clones WHERE id = ?', [row.id]);
  let providerError = '';
  if (cloneConfigured()) {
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
  if (!cloneConfigured()) throw new Error('no provider key');
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [String(token)]);
  if (!row) throw new Error('that cloned voice no longer exists');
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
