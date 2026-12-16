/**
 * Voice clones require a consent record, and the local Chatterbox provider
 * stores the sample and speaks through the HTTP service.
 *
 *   npm test
 */
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-voice-clone-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ASTERISK_SPOOL_DIR = join(dataDir, 'spool');
process.env.ONBOARDING_REQUIRED = 'false';
process.env.TTS_URL = '';
process.env.ELEVENLABS_API_KEY = '';
process.env.VOICE_CLONE_PROVIDER = 'chatterbox';

const { db_ } = await import('../src/db/index.js');
const { cloneConfigured, cloneProvider, clonesFor, createClone, removeClone, speakClone } = await import(
  '../src/lib/voice-clone.js'
);

/** A minimal 8 kHz mono 16-bit WAV with a fraction of a second of silence. */
function tinyWav(ms = 200) {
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
let server;
let baseUrl = '';

before(async () => {
  db_.run('DELETE FROM voice_clones');
  db_.run('DELETE FROM accounts');
  db_.run(
    'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
    ['acc_clone_test', 'researcher@example.test', 'Researcher', 'x', 'owner', 'customer']
  );
  server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url === '/synthesize') {
        const payload = JSON.parse(body || '{}');
        if (!payload.text || !payload.reference_base64) {
          response.writeHead(400, { 'content-type': 'application/json' });
          response.end(JSON.stringify({ detail: 'text and reference are required' }));
          return;
        }
        response.writeHead(200, { 'content-type': 'audio/wav' });
        response.end(wav);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'not found' }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  process.env.CHATTERBOX_URL = baseUrl;
});

after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  process.env.CHATTERBOX_URL = '';
  db_.run('DELETE FROM accounts');
});

const consent = {
  confirmed: true,
  speaker: 'self',
  statement: 'I am the speaker and I consent to this account cloning my voice.',
};

test('consent is required before a voice can be cloned', async () => {
  await assert.rejects(
    createClone({ accountId: 'acc_clone_test', name: 'No consent', buffer: wav, actor: 'researcher@example.test' }),
    /Consent is required/
  );
  await assert.rejects(
    createClone({
      accountId: 'acc_clone_test',
      name: 'Declined',
      buffer: wav,
      actor: 'researcher@example.test',
      consent: { ...consent, confirmed: false },
    }),
    /Confirm that the speaker consented/
  );
});

test('someone else\'s voice needs the speaker\'s own consent recording', async () => {
  await assert.rejects(
    createClone({
      accountId: 'acc_clone_test',
      name: 'Caller',
      buffer: wav,
      actor: 'researcher@example.test',
      consent: {
        confirmed: true,
        speaker: 'other',
        statement: 'The speaker recorded explicit consent for this account to clone their voice.',
      },
    }),
    /recorded consent/
  );
});

test('a Chatterbox clone stores the sample and the consent record', async () => {
  assert.equal(cloneConfigured(), true);
  assert.equal(cloneProvider(), 'chatterbox');
  const clone = await createClone({
    accountId: 'acc_clone_test',
    name: 'Own voice',
    buffer: wav,
    actor: 'researcher@example.test',
    consent,
  });
  assert.equal(clone.provider, 'chatterbox');
  assert.equal(clone.voice, `clone:${clone.id}`);
  assert.equal(clone.consent.recorded, true);
  assert.equal(clone.consent.speaker, 'self');
  assert.equal(clone.consent.by, 'researcher@example.test');
  assert.equal(clone.consent.evidence, false);
  assert.ok(existsSync(join(dataDir, 'voice-clones', clone.id, 'sample.wav')));
  assert.equal(clonesFor('acc_clone_test').length, 1);
});

test('someone else\'s clone keeps the recorded consent beside the sample', async () => {
  const clone = await createClone({
    accountId: 'acc_clone_test',
    name: 'Consenting caller',
    buffer: wav,
    actor: 'researcher@example.test',
    consent: {
      confirmed: true,
      speaker: 'other',
      statement: 'The speaker recorded explicit consent for this account to clone their voice.',
    },
    consentAudio: wav,
  });
  assert.equal(clone.consent.speaker, 'other');
  assert.equal(clone.consent.evidence, true);
  assert.ok(existsSync(join(dataDir, 'voice-clones', clone.id, 'consent.wav')));
});

test('speaking in the clone calls the local Chatterbox service', async () => {
  const clone = clonesFor('acc_clone_test').find((entry) => entry.name === 'Own voice');
  const audio = await speakClone(clone.id, 'Hello from the cloned voice.');
  assert.ok(audio.length > 44);
  assert.equal(audio.subarray(0, 4).toString(), 'RIFF');
});

test('removing a clone removes its local sample', async () => {
  const clone = clonesFor('acc_clone_test').find((entry) => entry.name === 'Own voice');
  const sample = join(dataDir, 'voice-clones', clone.id, 'sample.wav');
  const result = await removeClone('acc_clone_test', clone.id);
  assert.equal(result.removed, true);
  assert.equal(existsSync(sample), false);
  assert.equal(clonesFor('acc_clone_test').length, 1);
});
