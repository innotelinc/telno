/**
 * Configuration for the Telno T54W2026 console.
 *
 * One place reads the environment, so every other module receives a plain
 * object and nothing else touches `process.env`. Secrets stay here and are
 * never serialised to the browser: the API layer shapes exactly what leaves.
 */

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

// Node 20.12+/24 can read a dotenv file natively; an older runtime still works
// if the variables are exported by the shell instead.
try {
  process.loadEnvFile?.(path.join(ROOT, '.env'));
} catch {
  /* no .env is fine: every value below has a default or is optional */
}

const str = (name, fallback = '') => {
  const value = process.env[name];
  return value === undefined || value === '' ? fallback : String(value).trim();
};

const num = (name, fallback) => {
  // An empty variable (some launchers export PORT="") is absent, not zero, and
  // a port of 0 would silently bind an ephemeral one instead of the console.
  const raw = str(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
};

const bool = (name, fallback) => {
  const value = str(name).toLowerCase();
  if (!value) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value);
};

/** The phone this console fronts. Credentials never leave the server. */
export const phone = {
  host: str('PHONE_HOST', '192.168.1.10'),
  port: num('PHONE_PORT', 443),
  scheme: str('PHONE_SCHEME', 'https'),
  user: str('PHONE_USER', 'admin'),
  password: str('PHONE_PASS', ''),
  // Optional certificate pin for the phone's self-signed certificate. When
  // set, a swapped certificate is refused instead of silently trusted.
  fingerprint: str('PHONE_FINGERPRINT').replace(/:/g, '').toLowerCase(),
  timeoutMs: num('PHONE_TIMEOUT_MS', 12000),
};

/**
 * What this console expects to find at PHONE_HOST. The model the phone reports is
 * what tells a T54W apart from any other Grandstream unit on the same LAN, so a
 * console pointed at the wrong address fails loudly instead of looking healthy.
 */
export const phoneIdentity = {
  model: str('PHONE_EXPECT_MODEL', 'T54W'),
  mac: str('PHONE_EXPECT_MAC', ''),
};

export const server = {
  host: str('HOST', '127.0.0.1'),
  port: num('PORT', 8787),
};

/**
 * The family landing page. Every console links back to it, so an operator who
 * opened one product can reach the others without remembering a port.
 */
export const hub = {
  url: (str('HUB_URL') || 'http://127.0.0.1:8900').replace(/\/+$/, ''),
};

export const brand = {
  product: str('BRAND_PRODUCT', 'Telno T54W2026'),
  name: str('BRAND_NAME', 'Telno'),
  vendor: str('BRAND_VENDOR', 'Innotel Labs'),
  accent: str('BRAND_ACCENT', '#6f66ff'),
  supportEmail: str('BRAND_SUPPORT_EMAIL', ''),
};

/** Telno platform (estate inventory + device check-in). Optional. */
export const telno = {
  url: str('TELNO_URL').replace(/\/+$/, ''),
  // The platform reads the inventory with a machine key (`x-api-key`); an owner
  // session is the fallback where a password sign-in is still accepted.
  username: str('TELNO_USERNAME'),
  password: str('TELNO_PASSWORD'),
  apiKey: str('TELNO_API_KEY'),
  deviceToken: str('TELNO_DEVICE_TOKEN_T54W') || str('TELNO_DEVICE_TOKEN'),
  // The heartbeat is what makes this phone appear "online" in the estate, so it
  // is on whenever the credentials exist and can be switched off explicitly.
  heartbeat: bool('TELNO_HEARTBEAT', true),
  heartbeatSec: num('TELNO_HEARTBEAT_SEC', 300),
};

/**
 * Voice path.
 *
 * Cantus is not SIP: it is one UDP socket with no SDP and no RTP, and the T54W
 * only speaks SIP. `registrar` is therefore what the phone registers to, and
 * the Cantus fields describe where that layer hands the call on. The console
 * refuses to pretend otherwise (see `voicePath()` in view.mjs).
 */
export const voice = {
  backends: str('VOICE_BACKENDS', 'sip'),
  registrar: str('SIP_REGISTRAR', ''),
  port: num('SIP_PORT', 5060),
  transport: str('SIP_TRANSPORT', 'udp'),
  cantusRelay: str('CANTUS_RELAY', ''),
  cantusNode: str('CANTUS_NODE', ''),
  gateway: str('CANTUS_SIP_GATEWAY', ''),
};

/**
 * Where the handsets are, so a newly provisioned phone shows the right clock
 * before anyone opens its web UI.
 *
 * This is a deployment fact, not a template constant: it lived in the template as
 * `local_time.time_zone = +0` until 2026-12-01, which shipped UTC to a desk in
 * Massachusetts and left the operator to correct each handset by hand. Empty means
 * "say nothing", and the handset keeps whatever it has rather than being told UTC.
 */
export const localTime = {
  zone: str('LOCAL_TIME_ZONE', ''),
  name: str('LOCAL_TIME_ZONE_NAME', ''),
};

/** Zero-touch provisioning served by this console. */
export const provisioning = {
  token: str('PROVISION_TOKEN', ''),
  file: str('PROVISION_ACCOUNTS_FILE', 'provisioning.json'),
  publicUrl: str('PROVISION_PUBLIC_URL', '').replace(/\/+$/, ''),
  repeatMinutes: num('PROVISION_REPEAT_MINUTES', 60),
};

/**
 * `ui` is the design system, shared with the HT802 console one directory up so
 * both products render from one stylesheet instead of two that drift apart.
 */
export const paths = { root: ROOT, web: path.join(ROOT, 'web'), ui: path.join(ROOT, 'shared', 'ui') };

/**
 * Per-device lines for the provisioning template, from provisioning.json.
 * Read on demand so an edit does not need a restart; a malformed file is
 * reported to the operator instead of crashing the console.
 */
export function loadProvisioningFile() {
  const file = path.resolve(ROOT, provisioning.file);
  if (!fs.existsSync(file)) return { accounts: [], settings: {}, disabledAccounts: [], source: null, error: null };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    const accounts = Array.isArray(parsed.accounts) ? parsed.accounts : [];
    // Operator settings from the Settings page live in the same file, so the
    // .cfg the handset fetches and the console cannot disagree about them.
    const settings = parsed.settings && typeof parsed.settings === 'object' && !Array.isArray(parsed.settings) ? parsed.settings : {};
    // Slots removed from this console. They are not in `accounts`, and they are
    // not forgotten either: the file has to say enable = 0 or the handset keeps
    // the account it already has, because omitting keys clears nothing.
    const disabledAccounts = Array.isArray(parsed.disabledAccounts)
      ? [...new Set(parsed.disabledAccounts.map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 16))]
      : [];
    return { accounts, settings, disabledAccounts, source: file, error: null, device: parsed.device ?? null };
  } catch (error) {
    return { accounts: [], settings: {}, source: file, error: `provisioning file is not valid JSON: ${error.message}` };
  }
}

/** What the console is willing to tell the browser about its own configuration. */
export function publicConfig() {
  return {
    brand,
    phone: { host: phone.host, port: phone.port, scheme: phone.scheme, user: phone.user },
    telno: {
      configured: Boolean(telno.url && (telno.apiKey || (telno.username && telno.password))),
      url: telno.url,
      heartbeat: telno.heartbeat,
      // Say what is missing rather than showing an unlinked estate with no reason.
      // The key is the way in; a password only works where the platform still
      // accepts one, which the estate no longer does.
      reason: telno.url && !telno.apiKey && !(telno.username && telno.password)
        ? 'set TELNO_API_KEY (a registry:read key) so this console can read the estate'
        : '',
    },
    voice: { ...voice, registrar: voice.registrar },
    provisioning: { tokenSet: Boolean(provisioning.token), publicUrl: provisioning.publicUrl },
  };
}
