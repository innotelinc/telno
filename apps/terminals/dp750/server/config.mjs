/**
 * Telno DP7502026 — configuration.
 *
 * One reader for the environment, so no other module touches process.env and
 * the device password stays in this process.
 */
import { readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, '..');

/** Minimal .env reader: KEY=value, # comments, quotes stripped. */
function loadEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const raw of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

const ownEnv = loadEnvFile(resolve(root, '.env'));
// A deployment mounts one `.env` for the whole fleet at the repo root. This
// console takes only its platform keys from that file — never another console's
// station credentials — and its own file still wins.
const sharedEnv = Object.fromEntries(
  Object.entries(loadEnvFile(resolve(root, '..', '.env'))).filter(([key]) => key.startsWith('TELNO_')),
);
const fileEnv = { ...sharedEnv, ...ownEnv };
const env = (key, fallback = '') => process.env[key] ?? fileEnv[key] ?? fallback;
const bool = (key, fallback = false) => {
  const raw = env(key, '');
  if (!raw) return fallback;
  return /^(1|true|yes|on)$/i.test(raw);
};

/**
 * What this console expects to find at DEVICE_HOST.
 *
 * The base is a DP750, and that is what it reports; expecting the same string here is
 * what catches a console pointed at a *different* product — an HT802, say — without
 * arguing with the firmware's own model string.
 * DEVICE_EXPECT_MAC pins one exact unit when an operator wants that too.
 */
export const deviceIdentity = {
  model: env('DEVICE_EXPECT_MODEL', 'DP750'),
  mac: env('DEVICE_EXPECT_MAC', ''),
};

export const deviceConfig = {
  host: env('DEVICE_HOST', '192.168.1.5'),
  port: Number(env('DEVICE_PORT', '443')),
  scheme: env('DEVICE_SCHEME', 'https'),
  user: env('DEVICE_USER', 'admin'),
  password: env('DEVICE_PASS', ''),
  timeoutMs: Number(env('DEVICE_TIMEOUT_MS', '12000')),
  // What an error message calls the box: this product fronts a base station.
  noun: 'base',
};

/**
 * Namespaced twice over: a bare PORT inherited from a shell would bind somewhere
 * else, and CONSOLE_PORT is already the HT802 console's — the family runs three
 * consoles from one launcher, so a shared name would put two of them on one port.
 */
export const server = {
  host: env('CONSOLE_HOST', '127.0.0.1'),
  port: Number(env('DP750_PORT', '8909')) || 8909,
};

/** The family landing page, so this console can link back to the others. */
export const hub = {
  url: env('HUB_URL', 'http://127.0.0.1:8900').replace(/\/+$/, ''),
};

export const brand = {
  product: env('BRAND_PRODUCT', 'Telno DP7502026'),
  name: env('BRAND_NAME', 'Telno'),
  vendor: env('BRAND_VENDOR', 'Innotel Labs'),
  accent: env('BRAND_ACCENT', '#6f66ff'),
  support: env('BRAND_SUPPORT_EMAIL', ''),
};

/**
 * The base's own voice path. It is a SIP endpoint; Cantus is not SIP, so a
 * gateway is required for anything Cantus-terminated and the console says so
 * rather than implying the base speaks it.
 */
export const voice = {
  backends: env('VOICE_BACKENDS', 'sip'),
  registrar: env('SIP_REGISTRAR', ''),
  port: Number(env('SIP_PORT', '5060')),
  transport: (env('SIP_TRANSPORT', 'udp') || 'udp').toLowerCase(),
  cantusRelay: env('CANTUS_RELAY', ''),
  cantusNode: env('CANTUS_NODE', ''),
  cantusGateway: env('CANTUS_SIP_GATEWAY', ''),
  usesCantus: /cantus/i.test(env('VOICE_BACKENDS', 'sip')),
};

export const provisioning = {
  // Namespaced for the same reason as DP750_PORT: all four consoles run from one
  // supervisor, so a bare PROVISION_PUBLIC_URL set for the T54W console reaches this
  // process too — and would point a base at the *other* product's port, where a
  // .cfg is served instead of this base's .xml.
  publicUrl: env('DP750_PROVISION_PUBLIC_URL', env('PROVISION_PUBLIC_URL', '')),
  token: env('PROVISION_TOKEN', ''),
  file: resolve(root, env('PROVISION_ACCOUNTS_FILE', 'accounts.json')),
  repeatMinutes: Number(env('PROVISION_REPEAT_MINUTES', '60')),
};

export const telno = {
  url: env('TELNO_URL', ''),
  // A key is what reads the inventory; the device token is what writes a check-in.
  // The shared estate client needs both to call the link real.
  // The platform reads the inventory with a machine key (`x-api-key`); an owner
  // session is only the fallback for a platform that still takes a password.
  username: env('TELNO_USERNAME', ''),
  password: env('TELNO_PASSWORD', ''),
  apiKey: env('TELNO_API_KEY', ''),
  deviceToken: env('TELNO_DEVICE_TOKEN_DP750') || env('TELNO_DEVICE_TOKEN', ''),
  heartbeat: bool('TELNO_HEARTBEAT', true),
  heartbeatSec: Number(env('TELNO_HEARTBEAT_SEC', '300')) || 300,
  get configured() {
    return Boolean(this.url);
  },
};
