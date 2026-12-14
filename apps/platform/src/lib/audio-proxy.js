import { HttpError } from './errors.js';

/**
 * Play a stored recording through the platform.
 *
 * Dograh mints a public URL per run, but that host sits behind the same sign-in
 * as its console: a browser that opens it gets the sign-in page, and an <audio>
 * element says "no supported sources". Fetching the file here, with the
 * platform's own credentials, and handing the bytes to the browser makes the
 * player work without a second sign-in.
 *
 * The whole file is read rather than streamed. A call recording is a few
 * megabytes, the cap below is far larger than one, and a complete buffer needs
 * no range bookkeeping to seek.
 */

const MAX_BYTES = 40 * 1024 * 1024;

const AUDIO_TYPES = {
  'audio/wav': 'audio/wav',
  'audio/x-wav': 'audio/wav',
  'audio/wave': 'audio/wav',
  'audio/mpeg': 'audio/mpeg',
  'audio/mp3': 'audio/mpeg',
  'audio/ogg': 'audio/ogg',
  'audio/mp4': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac',
  'audio/webm': 'audio/webm',
  'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac',
};

/** The audio type to serve, from the upstream header or the file name. */
export function audioType(contentType, url) {
  const normalized = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (AUDIO_TYPES[normalized]) return AUDIO_TYPES[normalized];
  if (normalized.startsWith('audio/')) return normalized;
  if (normalized === 'video/webm') return 'audio/webm';
  const match = String(url || '').toLowerCase().match(/\.(wav|mp3|ogg|m4a|webm|flac|aac)(?:$|[?#])/);
  if (match) return audioType(`audio/${match[1]}`, '');
  // A storage bucket often answers application/octet-stream for a WAV. The
  // player still needs a type it recognises, and a call recording is audio.
  if (normalized === 'application/octet-stream' || !normalized) return 'audio/wav';
  return '';
}

/**
 * Fetch `url` and send it as the reply.
 *
 * A sign-in page, an error status or an oversized file is answered with an
 * error the console can show, not with a file the player cannot decode.
 */
export async function proxyRecording(reply, url, { maxBytes = MAX_BYTES } = {}) {
  const target = String(url || '');
  if (!/^https?:\/\//i.test(target)) {
    throw new HttpError(404, 'no_recording', 'This record has no recording to play');
  }

  let upstream;
  try {
    upstream = await fetch(target, { redirect: 'follow', signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new HttpError(502, 'recording_unreachable', `The recording host did not answer: ${err.message}`);
  }

  if (!upstream.ok) {
    throw new HttpError(
      502,
      'recording_unavailable',
      `The recording host answered HTTP ${upstream.status}`
    );
  }

  const type = String(upstream.headers.get('content-type') || '').toLowerCase();
  // A sign-in page is not audio. The edge answers an unauthenticated request
  // with HTML, and serving that to the player is the broken source itself.
  if (type.includes('text/html') || type.includes('application/json')) {
    throw new HttpError(
      502,
      'recording_unavailable',
      'The recording link answered with a sign-in page instead of audio'
    );
  }

  const declared = Number(upstream.headers.get('content-length') || 0);
  if (declared > maxBytes) {
    throw new HttpError(413, 'recording_too_large', 'The recording is too large to play here');
  }

  let content;
  try {
    content = Buffer.from(await upstream.arrayBuffer());
  } catch (err) {
    throw new HttpError(502, 'recording_unavailable', `The recording could not be read: ${err.message}`);
  }

  if (!content.length) {
    throw new HttpError(502, 'recording_unavailable', 'The recording host returned an empty file');
  }
  if (content.length > maxBytes) {
    throw new HttpError(413, 'recording_too_large', 'The recording is too large to play here');
  }

  return reply
    .header('content-type', audioType(type, target) || 'audio/wav')
    .header('content-length', String(content.length))
    .header('accept-ranges', 'none')
    .header('cache-control', 'private, max-age=300')
    .header('content-disposition', 'inline')
    .send(content);
}
