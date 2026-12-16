/**
 * Echo (innotelinc/echo) voice import: voices saved in an Echo library
 * can be listed and copied into Telno as voice clones, keeping their consent
 * record. Someone else's voice still needs the speaker's own consent recording.
 *
 *   npm test
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-echo-'));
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
const {
  clonesFor,
  echoConfigured,
  importEchoVoice,
  listEchoVoices,
} = await import('../src/lib/voice-clone.js');

/** A minimal 8 kHz mono 16-bit WAV with a fraction of a second of silence. */
function tinyWav(ms = 300) {
  const samples = Math.floor(8000 * (ms / 1000));
  const data = Buffer.alloc(samples * 2);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(8000, 24);
  header.writeUInt32LE(16000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const wav = tinyWav();
const ACCOUNT = 'acc_echo_test';

const voices = [
  {
    id: 'echo-self',
    name: 'Maya',
    description: 'Warm narration',
    language: 'en',
    consent_type: 'self',
    consent_note: 'my own voice',
    duration_s: 9.5,
    quality_score: 92,
    quality_label: 'Excellent',
    created_at: '2026-12-16T00:00:00Z',
    preview_url: '/api/voices/echo-self/reference',
  },
  {
    id: 'echo-perm',
    name: 'Sam',
    description: 'Permission example',
    consent_type: 'permission',
    consent_note: 'Signed release, 16 Dec 2026',
    duration_s: 8,
    quality_score: 80,
    quality_label: 'Good',
    created_at: '2026-12-16T00:00:00Z',
  },
  {
    id: 'echo-syn',
    name: 'Bot',
    description: 'Synthetic voice',
    consent_type: 'synthetic',
    consent_note: 'made with a TTS model',
    duration_s: 7,
    quality_score: 75,
    quality_label: 'Good',
    created_at: '2026-12-16T00:00:00Z',
  },
];

let server;

before(async () => {
  db_.run('DELETE FROM voice_clones');
  db_.run('DELETE FROM accounts');
  db_.run(
    'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
    [ACCOUNT, 'import@example.test', 'Importer', 'x', 'owner', 'customer']
  );
  server = createServer((request, response) => {
    if (request.url === '/api/voices') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(voices));
      return;
    }
    const match = /^\/api\/voices\/([^/]+)\/reference$/.exec(request.url || '');
    if (match && voices.some((entry) => entry.id === match[1])) {
      response.writeHead(200, { 'content-type': 'audio/wav' });
      response.end(wav);
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ detail: 'Voice profile not found.' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.ECHO_URL = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  process.env.ECHO_URL = '';
  db_.run('DELETE FROM voice_clones');
  db_.run('DELETE FROM accounts');
});

test('lists Echo voices and marks imported ones', async () => {
  assert.equal(echoConfigured(), true);
  const items = await listEchoVoices(ACCOUNT);
  assert.equal(items.length, 3);
  const maya = items.find((entry) => entry.id === 'echo-self');
  assert.equal(maya.name, 'Maya');
  assert.equal(maya.consentType, 'self');
  assert.equal(maya.durationSeconds, 9.5);
  assert.equal(maya.qualityScore, 92);
  assert.equal(maya.importedCloneId, '');
});

test('imports an Echo voice as a clone with its consent record', async () => {
  const result = await importEchoVoice({
    accountId: ACCOUNT,
    voiceId: 'echo-self',
    actor: 'import@example.test',
  });
  assert.equal(result.existing, false);
  assert.equal(result.clone.source, 'echo');
  assert.equal(result.clone.sourceId, 'echo-self');
  assert.equal(result.clone.provider, 'chatterbox');
  assert.equal(result.clone.consent.speaker, 'self');
  assert.match(result.clone.consent.statement, /Echo permission record/);
  assert.match(result.clone.consent.statement, /my own voice/);
  assert.ok(existsSync(join(dataDir, 'voice-clones', result.clone.id, 'sample.wav')));

  const items = await listEchoVoices(ACCOUNT);
  assert.equal(items.find((entry) => entry.id === 'echo-self').importedCloneId, result.clone.id);
});

test('importing the same Echo voice again returns the existing clone', async () => {
  const before = clonesFor(ACCOUNT).length;
  const result = await importEchoVoice({
    accountId: ACCOUNT,
    voiceId: 'echo-self',
    actor: 'import@example.test',
  });
  assert.equal(result.existing, true);
  assert.equal(clonesFor(ACCOUNT).length, before);
});

test("someone else's Echo voice needs the speaker's consent recording", async () => {
  await assert.rejects(
    importEchoVoice({ accountId: ACCOUNT, voiceId: 'echo-perm', actor: 'import@example.test' }),
    /recorded consent/
  );
  const result = await importEchoVoice({
    accountId: ACCOUNT,
    voiceId: 'echo-perm',
    actor: 'import@example.test',
    consentAudio: wav,
  });
  assert.equal(result.clone.consent.speaker, 'other');
  assert.equal(result.clone.consent.evidence, true);
  assert.match(result.clone.consent.statement, /Signed release/);
  assert.ok(existsSync(join(dataDir, 'voice-clones', result.clone.id, 'consent.wav')));
});

test('a synthetic Echo voice imports without a consent recording', async () => {
  const result = await importEchoVoice({
    accountId: ACCOUNT,
    voiceId: 'echo-syn',
    actor: 'import@example.test',
  });
  assert.equal(result.clone.consent.speaker, 'self');
  assert.match(result.clone.consent.statement, /Synthetic voice/);
});

test('an unknown Echo voice is refused', async () => {
  await assert.rejects(
    importEchoVoice({ accountId: ACCOUNT, voiceId: 'missing', actor: 'import@example.test' }),
    /not in Echo/
  );
});
