import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config.js';
import { synthesize } from './tts.js';

/**
 * What a suspended line says, and the file the switch plays.
 *
 * A suspended account's DIDs answer with this message instead of ringing a
 * phone or taking a voicemail. It is spoken once by the platform's own voice
 * (the same TTS path a voicemail greeting uses) and written into the switch's
 * sounds directory, so a call costs nothing beyond the minute the carrier
 * charges and works even when the model gateway is down.
 *
 * The dialplan names the file `telno-suspension`; only `ensureSuspensionAudio`
 * writes it, so there is one path and one place a stale message can be
 * refreshed.
 */

export const suspensionSoundName = 'telno-suspension';

export const suspensionMessage = () => config.billing.suspendMessage;

/**
 * Where the switch reads the message from.
 *
 * The spool is the one directory the app and Asterisk share, so the file goes
 * there and the dialplan plays it by absolute path. Writing into Asterisk's own
 * (unshared) sounds tree would produce a dialplan that names a file the switch
 * cannot see.
 */
export const suspensionSoundPath = () =>
  join(String(config.voicemailSpool || '/var/spool/asterisk').replace(/\/+$/, ''), 'telno', `${suspensionSoundName}.wav`);

/** The argument `Playback()` takes: the path without its extension. */
export const suspensionPlaybackName = () => suspensionSoundPath().replace(/\.wav$/i, '');

/**
 * Speak the suspension message, unless a usable recording is already there.
 *
 * The result is reported rather than thrown: a suspension still switches the
 * account off when the voice cannot be produced, and the difference is what the
 * caller hears (the switch's own error tone) — an operator can regenerate it
 * from Settings without the account being switched back on.
 */
export async function ensureSuspensionAudio({ force = false } = {}) {
  const path = suspensionSoundPath();
  if (!force && existsSync(path)) return { ok: true, written: false, path };
  try {
    const spoken = await synthesize(suspensionMessage());
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, spoken.buffer);
    return { ok: true, written: true, path, provider: spoken.provider };
  } catch (err) {
    return { ok: false, path, error: err.message };
  }
}
