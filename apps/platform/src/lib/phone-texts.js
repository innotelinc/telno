import { createHash, timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { getSecret } from './vault.js';

/**
 * The token that lets a desk phone read its texts.
 *
 * The carrier callback token is a write credential — anyone holding it can post
 * an inbound text — so the phone does not get a copy of it. If the operator has
 * not set `SMS_PHONE_TOKEN`, one is derived from the callback token: stable
 * across restarts, different from the value it is derived from, and revocable by
 * rotating either one.
 */
export function phoneTextsToken() {
  const explicit = String(getSecret('SMS_PHONE_TOKEN') || process.env.SMS_PHONE_TOKEN || '').trim();
  if (explicit) return explicit;
  const base = String(getSecret('SMS_INBOUND_TOKEN') || process.env.SMS_INBOUND_TOKEN || '').trim();
  if (!base) return '';
  return createHash('sha256').update(`phone-texts:${base}`).digest('hex').slice(0, 32);
}

/** Constant-time check, for a token that arrives in a URL query. */
export function phoneTextsTokenMatches(given) {
  const expected = phoneTextsToken();
  if (!expected) return false;
  const a = Buffer.from(String(given || ''));
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** The URL to provision into the handset's XML Browser key. */
export function phoneTextsUrl() {
  const token = phoneTextsToken();
  const base = String(config.publicUrl || '').replace(/\/+$/, '');
  return `${base}/api/public/phone/texts?token=${encodeURIComponent(token)}`;
}
