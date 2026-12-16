/**
 * A voice exported from Echo can be imported into the cloned voices panel.
 *
 * Echo cleans and scores a reference clip on the local machine and exports it
 * as .echo.json (legacy .echoform.json is also accepted). The sample and its
 * consent note come from that export, and the platform still requires a
 * confirmed consent record before a clone is created. Nothing is stored until
 * the file passes the format checks.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-clone-import-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ASTERISK_SPOOL_DIR = join(dataDir, 'spool');
process.env.ONBOARDING_REQUIRED = 'false';
process.env.TTS_URL = '';
process.env.ELEVENLABS_API_KEY = '';
process.env.VOICE_CLONE_PROVIDER = 'chatterbox';
process.env.CHATTERBOX_URL = 'http://127.0.0.1:1';

const { db_ } = await import('../src/db/index.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const { signSession } = await import('../src/lib/security.js');
const { errorHandler } = await import('../src/lib/errors.js');
const telephonyRoutes = (await import('../src/routes/telephony.js')).default;
const { parseEchoExport } = await import('../src/lib/voice-clone.js');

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

after(async () => {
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

function echoExport(overrides = {}) {
  const wav = sampleWav();
  return {
    format: 'echo.voice.v1',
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

const permissionConsent = {
  consent: {
    confirmed: true,
    speaker: 'other',
    statement: 'The speaker recorded explicit consent for this account to clone their voice from this sample.',
  },
  consentAudio: `data:audio/wav;base64,${sampleWav().toString('base64')}`,
};

test('importing an Echo export creates a clone with its cleaned WAV and consent record', async () => {
  const exported = echoExport();

  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: exported, ...permissionConsent },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.name, 'Maya — narrator');
  assert.match(clone.voice, /^clone:vc_/);
  assert.equal(clone.provider, 'chatterbox');
  assert.equal(clone.consent.speaker, 'other');
  assert.equal(clone.consent.evidence, true);
  assert.match(clone.consent.statement, /Echo consent note: Signed release, 16 Dec 2026/);

  const row = db_.get('SELECT * FROM voice_clones WHERE id = ?', [clone.id]);
  assert.equal(row.provider, 'chatterbox');
  assert.equal(row.account_id, accountId);
  assert.equal(row.source, 'telno');
  assert.equal(row.consent_evidence, 'consent.wav');

  const listed = await app.inject({ method: 'GET', url: '/api/voice-clones', headers });
  assert.equal(listed.statusCode, 200);
  assert.equal(JSON.parse(listed.payload).configured, true);
  assert.ok(JSON.parse(listed.payload).items.some((item) => item.voice === clone.voice));

  const removed = await app.inject({ method: 'DELETE', url: `/api/voice-clones/${row.id}`, headers });
  assert.equal(removed.statusCode, 200, removed.payload);
  assert.equal(JSON.parse(removed.payload).removed, true);
  assert.equal(db_.get('SELECT id FROM voice_clones WHERE id = ?', [row.id]), undefined);
});

test('an Echo export with a consent recording uses it when the request does not send one', async () => {
  const consentWav = sampleWav();
  const exported = echoExport({
    consent: {
      filename: 'consent.wav',
      mime: 'audio/wav',
      base64: consentWav.toString('base64'),
    },
  });
  const parsed = parseEchoExport(exported);
  assert.ok(Buffer.isBuffer(parsed.consentAudio));
  assert.deepEqual(parsed.consentAudio, consentWav);

  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      export: exported,
      consent: {
        confirmed: true,
        speaker: 'other',
        statement: 'The speaker recorded explicit consent for this account to clone their voice from this sample.',
      },
    },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.consent.speaker, 'other');
  assert.equal(clone.consent.evidence, true);
  assert.ok(existsSync(join(dataDir, 'voice-clones', clone.id, 'consent.wav')));
  await app.inject({ method: 'DELETE', url: `/api/voice-clones/${clone.id}`, headers });
});

test('a legacy echoform.voice.v1 export is still accepted', () => {
  const parsed = parseEchoExport(echoExport({ format: 'echoform.voice.v1' }));
  assert.equal(parsed.name, 'Maya — narrator');
  assert.equal(parsed.consentType, 'permission');
  assert.equal(parsed.consentNote, 'Signed release, 16 Dec 2026');
  assert.equal(parsed.consentAudio, null);
});

test('a name typed in the panel overrides the name inside the export', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: echoExport(), name: 'Front desk', ...permissionConsent },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.name, 'Front desk');
  await app.inject({ method: 'DELETE', url: `/api/voice-clones/${clone.id}`, headers });
});

test('an export import still needs a confirmed consent record', async () => {
  const before = db_.get('SELECT COUNT(*) AS n FROM voice_clones').n;
  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: echoExport() },
  });
  assert.equal(created.statusCode, 400);
  assert.match(JSON.parse(created.payload).error.message, /Consent is required/);
  const afterCount = db_.get('SELECT COUNT(*) AS n FROM voice_clones').n;
  assert.equal(afterCount, before);
});

test('bad Echo exports are refused before anything is stored', async () => {
  const before = db_.get('SELECT COUNT(*) AS n FROM voice_clones').n;
  const wrongFormat = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: { export: { format: 'something.else', voice: {}, sample: {} }, ...permissionConsent },
  });
  assert.equal(wrongFormat.statusCode, 400);
  assert.match(JSON.parse(wrongFormat.payload).error.message, /not an Echo voice export/);

  const badBase64 = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      export: echoExport({ sample: { mime: 'audio/wav', base64: 'not base64!' } }),
      ...permissionConsent,
    },
  });
  assert.equal(badBase64.statusCode, 400);
  assert.match(JSON.parse(badBase64.payload).error.message, /not valid base64/);

  const notWav = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      export: echoExport({
        sample: { mime: 'audio/wav', base64: Buffer.from('hello world').toString('base64') },
      }),
      ...permissionConsent,
    },
  });
  assert.equal(notWav.statusCode, 400);
  assert.match(JSON.parse(notWav.payload).error.message, /not a WAV file/);

  const badConsent = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      export: echoExport({
        consent: { mime: 'audio/wav', base64: Buffer.from('not a wav').toString('base64') },
      }),
      ...permissionConsent,
    },
  });
  assert.equal(badConsent.statusCode, 400);
  assert.match(JSON.parse(badConsent.payload).error.message, /consent recording is not a WAV file/);

  const badConsentBase64 = parseEchoExport.bind(null, echoExport({ consent: { base64: 'not base64!' } }));
  assert.throws(badConsentBase64, /consent recording is not valid base64/);

  const afterCount = db_.get('SELECT COUNT(*) AS n FROM voice_clones').n;
  assert.equal(afterCount, before, 'nothing is stored for an invalid export');
});

test('a normal sample upload still clones with consent', async () => {
  const dataUrl = `data:audio/wav;base64,${sampleWav().toString('base64')}`;
  const created = await app.inject({
    method: 'POST',
    url: '/api/voice-clones',
    headers,
    payload: {
      name: 'Recorded sample',
      base64: dataUrl,
      mime: 'audio/wav',
      consent: {
        confirmed: true,
        speaker: 'self',
        statement: 'I am the speaker and I consent to this account cloning my voice.',
      },
    },
  });
  assert.equal(created.statusCode, 201, created.payload);
  const clone = JSON.parse(created.payload).clone;
  assert.equal(clone.name, 'Recorded sample');
  assert.equal(clone.provider, 'chatterbox');
  await app.inject({ method: 'DELETE', url: `/api/voice-clones/${clone.id}`, headers });
});

test('voice cloning without ELEVENLABS_API_KEY returns a clear 400, not a server error', async () => {
  const saved = {
    provider: process.env.VOICE_CLONE_PROVIDER,
    chatterbox: process.env.CHATTERBOX_URL,
    key: process.env.ELEVENLABS_API_KEY,
  };
  delete process.env.VOICE_CLONE_PROVIDER;
  process.env.CHATTERBOX_URL = '';
  process.env.ELEVENLABS_API_KEY = '';
  try {
    const before = db_.get('SELECT COUNT(*) AS n FROM voice_clones').n;
    const dataUrl = `data:audio/wav;base64,${sampleWav().toString('base64')}`;
    const created = await app.inject({
      method: 'POST',
      url: '/api/voice-clones',
      headers,
      payload: {
        name: 'No key',
        base64: dataUrl,
        mime: 'audio/wav',
        consent: {
          confirmed: true,
          speaker: 'self',
          statement: 'I am the speaker and I consent to this account cloning my voice.',
        },
      },
    });
    assert.equal(created.statusCode, 400, created.payload);
    const body = JSON.parse(created.payload);
    assert.equal(body.error.code, 'bad_request');
    assert.match(body.error.message, /Voice cloning is not configured/);
    assert.match(body.error.message, /ELEVENLABS_API_KEY/);
    assert.equal(db_.get('SELECT COUNT(*) AS n FROM voice_clones').n, before);
  } finally {
    if (saved.provider === undefined) delete process.env.VOICE_CLONE_PROVIDER;
    else process.env.VOICE_CLONE_PROVIDER = saved.provider;
    process.env.CHATTERBOX_URL = saved.chatterbox;
    process.env.ELEVENLABS_API_KEY = saved.key;
  }
});
