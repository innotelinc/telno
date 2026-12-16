/**
 * Live caller-voice streaming bridge: ticket -> upstream Chatterbox socket ->
 * browser binary audio, and the socket closes when consent is withdrawn.
 *
 * The Chatterbox service is a local stub here; the real model is exercised by
 * the service's own streaming check. This test pins the platform's consent
 * gate, websocket handshake, binary forwarding and close path.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer, WebSocket } from 'ws';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-voice-stream-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ONBOARDING_REQUIRED = 'false';
process.env.CHATTERBOX_API_KEY = 'stream-test-key';
process.env.VOICE_CLONE_PROVIDER = 'chatterbox';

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

const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await new Promise((resolve) => upstream.once('listening', resolve));
const upstreamPort = upstream.address().port;
process.env.CHATTERBOX_URL = `http://127.0.0.1:${upstreamPort}`;

const upstreamEvents = [];
upstream.on('connection', (socket, request) => {
  const seen = { auth: request.headers.authorization || '', start: null, audio: 0 };
  upstreamEvents.push(seen);
  socket.on('message', (data, isBinary) => {
    if (!isBinary) {
      let message;
      try {
        message = JSON.parse(String(data));
      } catch {
        return;
      }
      if (message.type === 'start') {
        seen.start = message;
        socket.send(JSON.stringify({ type: 'ready', sampleRate: 16000, chunkSeconds: 1 }));
      }
      return;
    }
    seen.audio += data.length;
    socket.send(Buffer.from([0, 1, 0, 2, 0, 3, 0, 4]), { binary: true });
  });
});

const Fastify = (await import('fastify')).default;
const websocket = (await import('@fastify/websocket')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const { db_ } = await import('../src/db/index.js');
const { insertExtension } = await import('../src/lib/extensions.js');
const { rememberCall, clearCall } = await import('../src/lib/live-calls.js');
const { withdrawCallConsent } = await import('../src/lib/call-voice.js');
const voiceRoutes = (await import('../src/routes/voice.js')).default;

const ACCOUNT = 'acc_stream_test';
const EXTENSION = '102';
const CONSENT = 'vcc_stream_test';
const CALL_ID = 'call-stream-1';
const sample = wavSeconds(3.2);
const sampleDir = join(dataDir, 'voice-call-consents', CONSENT);
mkdirSync(sampleDir, { recursive: true });
writeFileSync(join(sampleDir, 'sample.wav'), sample);

db_.run('DELETE FROM voice_call_consents');
db_.run('DELETE FROM accounts');
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [ACCOUNT, 'stream@example.test', 'Stream Tester', 'x', 'owner', 'customer']
);
insertExtension({ extension: EXTENSION, displayName: 'Stream Line', accountId: ACCOUNT });
db_.run(
  `INSERT INTO voice_call_consents
    (id, account_id, extension, call_id, consent_statement, consent_audio_path, transcript,
     status, sample_path, created_by, created_at, confirmed_at, deleted_at, updated_at)
   VALUES (?, ?, ?, ?, 'I consent to Telno cloning my voice for this call.', 'consent.wav',
           'I consent to Telno cloning my voice for this call.', 'confirmed', 'sample.wav',
           'stream@example.test', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z', '', '2026-12-15T00:00:00.000Z')`,
  [CONSENT, ACCOUNT, EXTENSION, CALL_ID]
);

const app = Fastify({ logger: false });
app.decorate('authenticate', async (request) => {
  request.account = { id: ACCOUNT, email: 'stream@example.test', role: 'owner', account_kind: 'customer' };
});
app.setErrorHandler(errorHandler);
await app.register(websocket, { options: { maxPayload: 16 * 1024 } });
await app.register(voiceRoutes);
await app.listen({ port: 0, host: '127.0.0.1' });
const base = app.server.address().port;

after(async () => {
  clearCall(ACCOUNT, EXTENSION);
  await app.close();
  await new Promise((resolve) => upstream.close(resolve));
  db_.run('DELETE FROM voice_call_consents');
  db_.run('DELETE FROM accounts');
});

function connect(ticket) {
  const client = new WebSocket(`ws://127.0.0.1:${base}/voice/call-consent/stream?ticket=${encodeURIComponent(ticket)}`);
  client.binaryType = 'nodebuffer';
  return client;
}

function nextMessage(client) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for a websocket message')), 5000);
    client.once('message', (data, isBinary) => {
      clearTimeout(timer);
      resolve({ data, isBinary });
    });
    client.once('error', reject);
  });
}

test('hold refuses a stream ticket', async () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: CALL_ID, state: 'hold' });
  const response = await app.inject({
    method: 'POST',
    url: `/voice/call-consent/${CONSENT}/stream-ticket`,
    payload: {},
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.body, /connected and off hold/);
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: CALL_ID, state: 'incall' });
});

test('a ticket opens the socket, forwards audio both ways, and is single use', async () => {
  rememberCall({ accountId: ACCOUNT, extension: EXTENSION, callId: CALL_ID, state: 'incall' });
  const ticketResponse = await app.inject({
    method: 'POST',
    url: `/voice/call-consent/${CONSENT}/stream-ticket`,
    payload: {},
  });
  assert.equal(ticketResponse.statusCode, 200);
  const { ticket, expiresIn } = ticketResponse.json();
  assert.ok(ticket.startsWith('vcs_'));
  assert.equal(expiresIn, 30);
  assert.equal(upstreamEvents.length, 0);

  const client = connect(ticket);
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  client.send(JSON.stringify({ type: 'start', chunkSeconds: 1 }));
  const ready = await nextMessage(client);
  assert.equal(ready.isBinary, false);
  assert.equal(JSON.parse(String(ready.data)).type, 'ready');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(upstreamEvents.length, 1);
  assert.equal(upstreamEvents[0].auth, 'Bearer stream-test-key');
  assert.equal(upstreamEvents[0].start.type, 'start');
  assert.equal(upstreamEvents[0].start.reference_base64, sample.toString('base64'));

  const frame = Buffer.alloc(1280, 7);
  client.send(frame, { binary: true });
  const converted = await nextMessage(client);
  assert.equal(converted.isBinary, true);
  assert.deepEqual([...converted.data], [0, 1, 0, 2, 0, 3, 0, 4]);
  assert.equal(upstreamEvents[0].audio, 1280);

  // The same ticket cannot open a second socket.
  const replay = connect(ticket);
  const replayClose = await new Promise((resolve, reject) => {
    replay.once('close', (code) => resolve(code));
    replay.once('error', reject);
  });
  assert.equal(replayClose, 4401);

  client.send(JSON.stringify({ type: 'stop' }));
  await new Promise((resolve) => client.once('close', resolve));
});

test('withdrawing consent closes an open stream and refuses new tickets', async () => {
  const ticketResponse = await app.inject({
    method: 'POST',
    url: `/voice/call-consent/${CONSENT}/stream-ticket`,
    payload: {},
  });
  const { ticket } = ticketResponse.json();
  const client = connect(ticket);
  await new Promise((resolve, reject) => {
    client.once('open', resolve);
    client.once('error', reject);
  });
  client.send(JSON.stringify({ type: 'start', chunkSeconds: 1 }));
  await nextMessage(client);

  const closed = new Promise((resolve) => client.once('close', (code) => resolve(code)));
  const withdraw = await app.inject({
    method: 'POST',
    url: `/voice/call-consent/${CONSENT}/withdraw`,
    payload: {},
  });
  assert.equal(withdraw.statusCode, 200);
  assert.equal(await closed, 4403);

  const afterWithdraw = await app.inject({
    method: 'POST',
    url: `/voice/call-consent/${CONSENT}/stream-ticket`,
    payload: {},
  });
  assert.equal(afterWithdraw.statusCode, 403);
});
