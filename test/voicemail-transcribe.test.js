/**
 * A voicemail has to become readable.
 *
 * The console already plays the recording; transcription is the same gateway
 * the model uses, at `/audio/transcriptions`. What matters here is that the
 * audio is actually sent, that the configured model is named, and that a
 * gateway without a speech provider says so instead of failing anonymously —
 * that message is the only thing that tells an operator what to fix.
 *
 *   node --test test/voicemail-transcribe.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-transcribe-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.LLM_BASE_URL = 'https://gateway.test/v1';
process.env.LLM_API_KEY = 'test-key';
process.env.TRANSCRIBE_MODEL = 'openrouter/openai/whisper-1';

const { transcribe } = await import('../src/lib/ai.js');
const { config } = await import('../src/config.js');

const audio = Buffer.from('RIFF....WAVEfmt ');

const withFetch = async (reply, run) => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    return reply();
  };
  try {
    return { result: await run(), calls };
  } finally {
    globalThis.fetch = original;
  }
};

test('the recording is posted to the gateway with the configured model', async () => {
  const { result, calls } = await withFetch(
    () =>
      new Response(JSON.stringify({ text: '  Hi, this is Dana returning your call.  ', model: 'whisper-1' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    () => transcribe({ buffer: audio, filename: 'voicemail_501_msg0000.wav' })
  );

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Hi, this is Dana returning your call.', 'the text is trimmed');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://gateway.test/v1/audio/transcriptions');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer test-key');

  const form = calls[0].options.body;
  assert.ok(form instanceof FormData, 'the audio goes as multipart, not JSON');
  assert.equal(form.get('model'), 'openrouter/openai/whisper-1', 'a provider-qualified model is kept as written');
  const file = form.get('file');
  assert.equal(file.name, 'voicemail_501_msg0000.wav');
  assert.equal(await file.text(), audio.toString());
});

test("a gateway without a speech provider explains itself", async () => {
  const { result } = await withFetch(
    () =>
      new Response(JSON.stringify({ error: { message: 'No credentials for provider: openai' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    () => transcribe({ buffer: audio })
  );

  assert.equal(result.ok, false);
  assert.match(result.error, /^ai_http_400/);
  assert.match(result.error, /No credentials for provider: openai/, 'the provider name reaches the operator');
});

test('a speech server of its own is used without the gateway key', async () => {
  const key = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  const gateway = config.ai.baseUrl;
  config.ai.transcribeUrl = 'http://192.168.1.52:8001/v1';
  try {
    const { result, calls } = await withFetch(
      () =>
        new Response(JSON.stringify({ text: 'Call me back at 413-421-0134.' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      () => transcribe({ buffer: audio, filename: 'voicemail_501_msg0000.wav' })
    );

    assert.equal(result.ok, true);
    assert.equal(calls.length, 1, 'no key is needed, so the audio is still sent');
    assert.equal(calls[0].url, 'http://192.168.1.52:8001/v1/audio/transcriptions', 'the speech server, not the gateway');
    assert.equal(calls[0].options.headers.Authorization, undefined, 'the LAN server is not given the gateway key');
    assert.equal(calls[0].options.body.get('model'), 'openrouter/openai/whisper-1');
  } finally {
    config.ai.transcribeUrl = '';
    config.ai.baseUrl = gateway;
    if (key !== undefined) process.env.LLM_API_KEY = key;
  }
});

test('no key means not configured, and nothing is sent', async () => {
  const key = process.env.LLM_API_KEY;
  delete process.env.LLM_API_KEY;
  const { result, calls } = await withFetch(
    () => {
      throw new Error('fetch must not be reached without a key');
    },
    () => transcribe({ buffer: audio })
  );
  if (key !== undefined) process.env.LLM_API_KEY = key;

  assert.equal(result.ok, false);
  assert.equal(result.error, 'ai_not_configured');
  assert.equal(calls.length, 0);
});

test('an empty recording is refused before it reaches the network', async () => {
  const { result, calls } = await withFetch(
    () => {
      throw new Error('fetch must not be reached without audio');
    },
    () => transcribe({ buffer: Buffer.alloc(0) })
  );

  assert.equal(result.ok, false);
  assert.equal(result.error, 'no_audio');
  assert.equal(calls.length, 0);
});
