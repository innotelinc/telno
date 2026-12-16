import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { badRequest, HttpError } from '../lib/errors.js';
import { synthesizePcm } from '../lib/tts.js';
import { getSecret } from '../lib/vault.js';

/**
 * An OpenAI-compatible speech endpoint for Dograh.
 *
 * Dograh's local Speaches provider sends `POST /audio/speech` with the voice
 * string as-is and expects raw 24 kHz PCM. Pointing that provider at this
 * bridge lets a synchronized voice agent or interview agent speak with a
 * platform voice or one of the account's cloned / Echo-imported voices.
 *
 * The bridge is not a public TTS service: it accepts only the platform's own
 * Dograh API key as a bearer token. Dograh holds that key already, and sync
 * stores it on its "Telno voices" provider connection.
 */

const VOICE_ALIASES = {
  aria: 'af_heart',
  marcus: 'am_michael',
  sofia: 'af_bella',
  nora: 'af_nicole',
};

const bridgeKey = () => getSecret('DOGRAH_API_KEY') || config.dograh.apiKey || '';

function sameKey(left, right) {
  const a = Buffer.from(String(left || ''));
  const b = Buffer.from(String(right || ''));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function authorized(request) {
  const expected = bridgeKey();
  if (!expected) return false;
  const auth = String(request.headers.authorization || '');
  const bearer = auth.replace(/^Bearer\s+/i, '').trim();
  const fromHeader = bearer && bearer !== auth ? bearer : '';
  const candidate = fromHeader || String(request.headers['x-api-key'] || '').trim();
  return sameKey(candidate, expected);
}

export default async function ttsBridgeRoutes(app) {
  app.addHook('preHandler', async (request, reply) => {
    if (authorized(request)) return;
    reply.code(401).send({
      error: { code: 'unauthorized', message: 'A valid Dograh bearer key is required for the speech bridge' },
    });
    return reply;
  });

  app.get('/tts/v1/models', async () => ({
    object: 'list',
    data: [{ id: 'telno-voice-1', object: 'model', owned_by: 'telno' }],
  }));

  app.post(
    '/tts/v1/audio/speech',
    { bodyLimit: 256 * 1024 },
    async (request, reply) => {
      const body = request.body || {};
      const text = String(body.input ?? '').trim();
      if (!text) throw badRequest('input is required');
      const requested = String(body.voice ?? 'aria').trim() || 'aria';
      const voice = requested.startsWith('clone:') ? requested : VOICE_ALIASES[requested] || requested;
      let pcm;
      try {
        pcm = await synthesizePcm(text, { voice, rate: 24000 });
      } catch (error) {
        throw new HttpError(502, 'tts_failed', `Speech could not be generated: ${error.message}`);
      }
      reply.header('content-type', 'audio/pcm');
      reply.header('cache-control', 'no-store');
      return reply.send(pcm);
    }
  );
}
