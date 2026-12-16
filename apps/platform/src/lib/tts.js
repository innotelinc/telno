import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from '../config.js';
import { getSecret } from './vault.js';

/**
 * Text to speech for voicemail greetings.
 *
 * Two providers, in order:
 *
 *  1. An OpenAI-compatible speech endpoint (TTS_URL) — speaches, OpenAI, or any
 *     local server that answers POST /audio/speech. This is where the good voices
 *     come from, and a deployment with one configured gets them.
 *  2. espeak-ng inside the image, resampled with sox. Robotic, but always there:
 *     a new line's greeting must exist even when the network does not.
 *
 * Asterisk's voicemail plays 8 kHz mono PCM WAV, so every result is normalised
 * to that before it is written to the spool. A 24 kHz file would play on most
 * builds, but "most" is not something a greeting should depend on.
 */

const ttsUrl = () => getSecret('TTS_URL') || process.env.TTS_URL || config.tts.url || '';
const ttsModel = () => getSecret('TTS_MODEL') || process.env.TTS_MODEL || config.tts.model;
const ttsVoice = () => getSecret('TTS_VOICE') || process.env.TTS_VOICE || config.tts.voice;

export const cleanSpeech = (value, max = 600) =>
  String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** sox is the normaliser; without it a WAV is used exactly as produced. */
export function normalize(buffer) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-tts-'));
  const input = join(dir, 'in.wav');
  const output = join(dir, 'out.wav');
  try {
    writeFileSync(input, buffer);
    const sox = spawnSync('sox', [input, '-r', '8000', '-c', '1', '-b', '16', output], { timeout: 20_000 });
    return sox.status === 0 ? readFileSync(output) : buffer;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function fromEndpoint(text, { voice } = {}) {
  const url = ttsUrl();
  if (!url) throw new Error('no TTS endpoint configured');
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: ttsModel(),
      input: text,
      voice: voice || ttsVoice(),
      response_format: 'wav',
    }),
    signal: AbortSignal.timeout(config.tts.timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(`TTS endpoint ${response.status}${detail ? `: ${detail.slice(0, 160)}` : ''}`);
  }
  const type = String(response.headers.get('content-type') || '');
  if (!type.includes('wav') && !type.includes('audio')) throw new Error(`TTS endpoint returned ${type || 'an unknown type'}`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length) throw new Error('TTS endpoint returned no audio');
  return buffer;
}

function fromEspeak(text) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-espeak-'));
  const output = join(dir, 'speech.wav');
  try {
    // The text goes in a file, not argv: a greeting with a leading dash must not
    // become an option, and a long sentence must not hit the argument limit.
    const input = join(dir, 'speech.txt');
    writeFileSync(input, text);
    const result = spawnSync('espeak-ng', ['-v', 'en-us', '-s', '150', '-f', input, '-w', output], {
      timeout: 20_000,
    });
    if (result.status !== 0) {
      throw new Error(result.error?.message || 'espeak-ng is not available in this image');
    }
    return readFileSync(output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Raw 16-bit mono PCM at a given rate, for a live speech pipeline. */
export function toPcm(buffer, rate = 24000) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-pcm-'));
  const input = join(dir, 'in.wav');
  try {
    writeFileSync(input, buffer);
    const sox = spawnSync(
      'sox',
      [input, '-t', 'raw', '-r', String(rate), '-c', '1', '-b', '16', '-e', 'signed', '-'],
      { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 }
    );
    if (sox.status === 0 && sox.stdout?.length) return sox.stdout;
    // Fall back to the WAV payload itself if sox is unavailable. This keeps a
    // platform voice working in a stripped build; the bridge caller asks for
    // 24 kHz, so a mismatched rate is reported by the runtime instead of hidden.
    const view = Buffer.from(buffer);
    if (view.subarray(0, 4).toString('ascii') === 'RIFF') {
      let offset = 12;
      while (offset + 8 <= view.length) {
        const id = view.subarray(offset, offset + 4).toString('ascii');
        const size = view.readUInt32LE(offset + 4);
        if (id === 'data') return view.subarray(offset + 8, offset + 8 + size);
        offset += 8 + size + (size % 2);
      }
    }
    return view;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Speak for a live voice runtime (Dograh): raw 24 kHz PCM, with no 8 kHz
 * voicemail normalisation. A cloned voice is spoken from its stored reference;
 * a platform voice goes through the configured speech endpoint or espeak.
 */
export async function synthesizePcm(text, { voice = '', rate = 24000 } = {}) {
  const speech = cleanSpeech(text, 2000);
  if (!speech) throw new Error('There is nothing to speak');
  let buffer;
  if (String(voice).startsWith('clone:')) {
    const { speakClone } = await import('./voice-clone.js');
    buffer = await speakClone(String(voice).slice(6), speech);
  } else {
    let endpointError = '';
    if (ttsUrl()) {
      try {
        buffer = await fromEndpoint(speech, { voice });
      } catch (error) {
        endpointError = error.message;
      }
    }
    if (!buffer) {
      try {
        buffer = fromEspeak(speech);
      } catch (error) {
        throw new Error(endpointError ? `${endpointError}; ${error.message}` : error.message);
      }
    }
  }
  return toPcm(buffer, rate);
}

/**
 * Where the endpoint lists what it can speak: `/v1/models` beside `/v1/audio/speech`.
 *
 * TTS_URL is the synthesis route itself, so the listing is derived from it
 * rather than configured twice; a URL that is not the OpenAI-compatible shape
 * simply yields no listing and the status says so.
 */
const modelsUrl = () => {
  const url = ttsUrl();
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname.replace(/\/audio\/speech\/?$/, '/models');
    if (pathname === parsed.pathname) return '';
    parsed.pathname = pathname;
    parsed.search = '';
    return parsed.toString();
  } catch {
    return '';
  }
};

/**
 * Whether the configured endpoint can actually speak right now.
 *
 * A closed port is the easy failure. The one that hides is an endpoint that
 * answers but has no voices installed — a reinstall starts empty, every
 * synthesis 404s, and greetings quietly fall back to espeak while every other
 * check stays green. So this reads the model list and names the model it is
 * configured to use, which is the same question the first greeting asks.
 */
export async function speechStatus() {
  const url = ttsUrl();
  if (!url) {
    return {
      configured: false,
      status: 'degraded',
      latencyMs: 0,
      detail: 'No speech endpoint configured — greetings use the offline espeak voice',
    };
  }
  const listing = modelsUrl();
  if (!listing) {
    return {
      configured: true,
      status: 'degraded',
      latencyMs: 0,
      detail: 'Speech endpoint is not the OpenAI-compatible shape, so it cannot be listed',
    };
  }
  const started = performance.now();
  const latency = () => Math.max(1, Math.round(performance.now() - started));
  try {
    const response = await fetch(listing, {
      signal: AbortSignal.timeout(Math.min(config.tts.timeoutMs, 10_000)),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      return {
        configured: true,
        status: 'down',
        latencyMs: latency(),
        detail: `Speech endpoint answered ${response.status}${detail ? `: ${detail.slice(0, 120)}` : ''}`,
      };
    }
    const body = await response.json().catch(() => ({}));
    const models = (Array.isArray(body?.data) ? body.data : [])
      .map((entry) => String(entry?.id || '').trim())
      .filter(Boolean);
    const wanted = String(ttsModel() || '');
    const available = models.some(
      (id) => id === wanted || id.toLowerCase() === wanted.toLowerCase() || id.endsWith(`/${wanted}`)
    );
    if (!models.length) {
      return {
        configured: true,
        status: 'down',
        latencyMs: latency(),
        detail: 'Speech endpoint has no models installed — synthesis will fail',
      };
    }
    if (!available) {
      return {
        configured: true,
        status: 'degraded',
        latencyMs: latency(),
        detail: `Model ${wanted || '(none)'} is not installed; ${models.length} other voice${models.length === 1 ? '' : 's'} available`,
      };
    }
    return {
      configured: true,
      status: 'up',
      latencyMs: latency(),
      detail: `${wanted} available, ${models.length} voice${models.length === 1 ? '' : 's'} installed`,
    };
  } catch (error) {
    return {
      configured: true,
      status: 'down',
      latencyMs: latency(),
      detail: `Speech endpoint unreachable: ${error.message}`,
    };
  }
}

/**
 * Speak one sentence and return 8 kHz mono WAV bytes.
 *
 * The endpoint's failure is not fatal: the offline voice answers instead, and
 * the caller can say which one was used so the panel can be honest about it.
 */
export async function synthesize(text, { voice = '' } = {}) {
  const speech = cleanSpeech(text);
  if (!speech) throw new Error('There is nothing to speak');
  // A cloned voice is a provider voice id behind a row on this platform. It is
  // imported lazily so the two modules do not import each other: this file is
  // the one that owns normalisation, and the clone module borrows it.
  if (String(voice).startsWith('clone:')) {
    const { speakClone } = await import('./voice-clone.js');
    try {
      return { buffer: await speakClone(String(voice).slice(6), speech), provider: 'clone' };
    } catch (error) {
      // A greeting that cannot be spoken in the cloned voice still has to exist:
      // the caller hears the platform voice, and the panel says why.
      const spoken = await synthesize(speech);
      return { ...spoken, provider: `${spoken.provider} (clone failed: ${error.message})` };
    }
  }
  let endpointError = '';
  if (ttsUrl()) {
    try {
      return { buffer: normalize(await fromEndpoint(speech, { voice })), provider: 'endpoint' };
    } catch (error) {
      endpointError = error.message;
    }
  }
  try {
    return { buffer: normalize(fromEspeak(speech)), provider: 'espeak', endpointError };
  } catch (error) {
    throw new Error(endpointError ? `${endpointError}; ${error.message}` : error.message);
  }
}
