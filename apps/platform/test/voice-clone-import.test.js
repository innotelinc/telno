/**
 * A voice exported from Echoform can be imported into the cloned voices panel.
 *
 * Echoform cleans and scores a reference clip on the local machine and exports
 * it as .echoform.json. The phone platform still learns the voice through its
 * provider, but the sample and its details come from that export instead of a
 * fresh browser recording. Nothing reaches the provider until the file passes
 * the format checks.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-clone-import-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ONBOARDING_REQUIRED = 'false';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ELEVENLABS_API_KEY = 'test-elevenlabs-key';
process.env.ELEVENLABS_API_URL = 'https://elevenlabs.test/v1';
process.env.STALWART_ADMIN_USER = '';
process.env.STALWART_ADMIN_PASSWORD = '';

const { db_ } = await import('../src/db/index.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const { signSession } = await import('../src/lib/security.js');
const { errorHandler } = await import('../src/lib/errors.js');
const telephonyRoutes = (await import('../src/routes/telephony.js')).default;

const accountId = 'acc_clone_import';
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [accountId, 'clone-owner@example.test', 'Clone Owner', 'x', 'owner', 'staff']
);

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(telephonyRoutes, { prefix: '/api' });

const cookie = `${SESSION_COOKIE}=${signSession({ sub: accountId, role: 'owner', tv: 0 })}`;
const headers = { cookie };

const originalFetch = globalThis.fetch;
after(async () => {
  globalThis.fetch = originalFetch;
  await app.close();
});

/** A minimal canonical WAV: 44-byte header and 8 samples of silence. */
function sampleWav() {
  const pcm = Buffer.alloc(16);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(24000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function echoformExport(overrides = {}) {
  const wav = sampleWav();
  return {
    format: 'echoform.voice.v1',
    exported_at: '2026-12-16T00:00:00Z',
    voice: {
      name: 'Maya — narrator',
      description: 'Warm, low narration',
      language: 'en',
      consent_type: 'permission',
      consent_note: 'Signed release, 16 Dec 2026',
      duration_s: 9.0,
      sample_rate: 24000,
      quality_score: 82,
      quality_label: 'Good',
    },
    sample: {
      filename: 'reference.wav',
      mime: 'audio/wav',
      duration_s: 9.0,
      sample_rate: 24000,
      base64: wav.toString('base64'),
    },
    ...overrides,
  };
}

/** Stub the provider and record what was sent to it. */
function stubProvider() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    const method = String(init.method || 'GET').toUpperCase();
    if (method === 'POST' && String(url).endsWith('/voices/add')) {
      return new Response(JSON.stringify({ voice_id: 'eleven_test_voice' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (method === 'DELETE') return new Response('{}', { status: 200 });
    return new Response('{}', { status: 200 });
  };
  return calls;
}

test('importing an Echoform export creates a clone with its cleaned WAV and consent note', async () => {
  const calls = stubProvider();
  const exported = echoformExport();

  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: exported },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.name, 'Maya — narrator');
  assert.match(clone.voice, /^clone:vc_/);
  assert.equal(clone.provider, 'elevenlabs');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://elevenlabs.test/v1/voices/add');
  assert.equal(calls[0].init.headers['xi-api-key'], 'test-elevenlabs-key');
  const form = calls[0].init.body;
  assert.equal(form.get('name'), 'Maya — narrator');
  assert.match(form.get('description'), /Consent: Signed release, 16 Dec 2026/);
  const file = form.get('files');
  assert.equal(file.size, sampleWav().length);
  assert.equal(file.type, 'audio/wav');

  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [clone.id.replace('clone:', '')]);
  assert.equal(row.provider_voice, 'eleven_test_voice');
  assert.equal(row.account_id, accountId);

  const listed = await app.inject({ method: 'GET', url: '/api/voice-clones', headers });
  assert.equal(listed.statusCode, 200);
  assert.equal(JSON.parse(listed.payload).configured, true);
  assert.ok(JSON.parse(listed.payload).items.some((item) => item.voice === clone.voice));

  const removed = await app.inject({ method: 'DELETE', url: `/api/voice-clones/${row.id}`, headers });
  assert.equal(removed.statusCode, 200, removed.payload);
  assert.equal(JSON.parse(removed.payload).removed, true);
  assert.equal(db_.get('SELECT id FROM voice_clones WHERE id = ?', [row.id]), undefined);
});

test('a name typed in the panel overrides the name inside the export', async () => {
  stubProvider();
  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: echoformExport(), name: 'Front desk' },
  });
  assert.equal(created.statusCode, 201, created.payload);
  assert.equal(JSON.parse(created.payload).clone.name, 'Front desk');
  const row = db_.get('SELECT id FROM voice_clones WHERE name = ?', ['Front desk']);
  await app.inject({ method: 'DELETE', url: `/api/voice-clones/${row.id}`, headers });
});

test('bad Echoform exports are refused before the provider is called', async () => {
  const calls = stubProvider();

  const wrongFormat = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: { format: 'something.else', voice: {}, sample: {} } },
  });
  assert.equal(wrongFormat.statusCode, 400);
  assert.match(JSON.parse(wrongFormat.payload).error.message, /not an Echoform voice export/);

  const badBase64 = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: echoformExport({ sample: { mime: 'audio/wav', base64: 'not base64!' } }) },
  });
  assert.equal(badBase64.statusCode, 400);
  assert.match(JSON.parse(badBase64.payload).error.message, /not valid base64/);

  const notWav = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      export: echoformExport({
        sample: { mime: 'audio/wav', base64: Buffer.from('hello world').toString('base64') },
      }),
    },
  });
  assert.equal(notWav.statusCode, 400);
  assert.match(JSON.parse(notWav.payload).error.message, /not a WAV file/);

  assert.equal(calls.length, 0, 'the provider must not be called for an invalid export');
});

test('a normal sample upload still clones the way it did', async () => {
  const calls = stubProvider();
  const dataUrl = `data:audio/wav;base64,${sampleWav().toString('base64')}`;
  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { name: 'Recorded sample', base64: dataUrl, mime: 'audio/wav' },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.name, 'Recorded sample');
  assert.equal(calls.length, 1);
  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [clone.id.replace('clone:', '')]);
  await app.inject({ method: 'DELETE', url: `/api/voice-clones/${row.id}`, headers });
});
