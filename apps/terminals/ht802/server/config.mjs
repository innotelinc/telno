/**
 * Telno HT8022026 — configuration.
 *
 * One reader for the environment, so no other module touches process.env and
 * secrets stay in this process (they are never serialised to the browser).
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
 * Prefer an HT802-specific key, then the shared one.
 *
 * All four consoles run from one process in the deployment, so `DEVICE_HOST` is
 * also what the DP750 console reads: pointing it at the ATA would move the base
 * console onto the ATA too. The namespaced key lets this product be wired without
 * changing what its siblings talk to, and the shared name stays the fallback so a
 * single-console install keeps working.
 */
const own = (key, fallback) => env(`HT802_${key}`, env(key, fallback));

export const deviceConfig = {
  host: own('DEVICE_HOST', '192.168.1.45'),
  port: Number(own('DEVICE_PORT', '443')),
  scheme: own('DEVICE_SCHEME', 'https'),
  user: own('DEVICE_USER', 'admin'),
  password: own('DEVICE_PASS', ''),
  timeoutMs: Number(own('DEVICE_TIMEOUT_MS', '12000')),
};

/**
 * What this console expects to find at DEVICE_HOST.
 *
 * A device link is an address and a password; nothing in it says *which* unit
 * answered. The model the firmware reports is what tells an HT802 apart from the
 * DP750 base that shares its parameter map, and DEVICE_EXPECT_MAC pins the exact
 * unit when an operator wants that too.
 */
export const deviceIdentity = {
  model: own('DEVICE_EXPECT_MODEL', 'HT802'),
  mac: own('DEVICE_EXPECT_MAC', '').replace(/[^0-9a-f]/gi, '').toUpperCase(),
};

// Namespaced on purpose: a bare PORT is often inherited from whatever shell or
// supervisor started us, and a value of 0 would bind to a random port.
export const server = {
  host: env('CONSOLE_HOST', '127.0.0.1'),
  port: Number(env('CONSOLE_PORT', '8899')) || 8899,
};

/**
 * How `/api/state` behaves while the unit's own pages are slow.
 *
 * The family page gives a console 8 s and refreshes every 10 s. A cold read of this
 * ATA's configuration pages takes longer than that, so a blocking read made a
 * healthy unit flap between "online" and "no answer" — the card was timing out on
 * the hardware, not seeing a fault. The console answers from its last read and
 * refreshes in the background instead.
 */
export const state = {
  waitMs: Number(own('STATE_WAIT_MS', '3000')) || 3000,
  reuseMs: Number(own('STATE_REUSE_MS', '5000')) || 5000,
  // Read the unit once at start-up, before a browser asks. A console that starts
  // with an empty cache makes the first poll after a restart wait out its patience
  // and read "still being read"; the cold read is already expensive enough.
  warm: bool('STATE_WARM', true),
};

/** The family landing page, so this console can link back to the others. */
export const hub = {
  url: env('HUB_URL', 'http://127.0.0.1:8900').replace(/\/+$/, ''),
};

export const brand = {
  product: env('BRAND_PRODUCT', 'Telno HT8022026'),
  name: env('BRAND_NAME', 'Telno'),
  vendor: env('BRAND_VENDOR', 'Innotel Labs'),
  accent: env('BRAND_ACCENT', '#6f66ff'),
  support: env('BRAND_SUPPORT_EMAIL', ''),
};

/**
 * The voice path. The HT802 is a SIP ATA: its signalling is SIP and its media is
 * RTP. Cantus is a different realtime protocol (single UDP socket, typed
 * capability negotiation, no SDP, no RTP), so a gateway is required for anything
 * Cantus-terminated. This console does not pretend otherwise.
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
  // Namespaced for the same reason as the device address: the T54W console reads
  // the bare PROVISION_PUBLIC_URL, so a shared value would hand the ATA the phone's
  // port. HT802_PROVISION_PUBLIC_URL wins; the bare name is the fallback.
  publicUrl: own('PROVISION_PUBLIC_URL', ''),
  token: own('PROVISION_TOKEN', ''),
  file: resolve(root, env('PROVISION_LINES_FILE', 'lines.json')),
  repeatMinutes: Number(env('PROVISION_REPEAT_MINUTES', '60')),
  // The handset's own MAC, for the generic `cfg.xml` fetch a stock unit makes when
  // its provisioning server path carries no MAC of its own. A reachable handset
  // answers this from the device; this is for the case where it cannot be read —
  // a factory-reset unit answers nothing until it has a configuration.
  deviceMac: own('PROVISION_DEVICE_MAC', '').replace(/[^0-9a-f]/gi, '').toLowerCase(),
  /**
   * A second, LAN-facing listener that serves provisioning files and nothing else.
   *
   * The console itself stays on loopback: it proxies a device that allows one
   * administrator session and has no authentication of its own. But a handset
   * cannot fetch a file from 127.0.0.1, so this socket exists for the ATA alone.
   * It is opened only when PROVISION_TOKEN is set, because the file it serves
   * carries the SIP credentials.
   */
  lan: {
    host: own('PROVISION_HOST', ''),
    port: Number(own('PROVISION_PORT', '8898')) || 8898,
  },
};

export const telno = {
  url: env('TELNO_URL', ''),
  // A console reads the inventory behind an owner session (POST /api/auth/login),
  // so the sign-in is part of the configuration rather than an API key header the
  // platform never reads.
  username: env('TELNO_USERNAME', ''),
  password: env('TELNO_PASSWORD', ''),
  apiKey: env('TELNO_API_KEY', ''),
  deviceToken: env('TELNO_DEVICE_TOKEN_HT802') || env('TELNO_DEVICE_TOKEN', ''),
  heartbeat: bool('TELNO_HEARTBEAT', true),
  heartbeatSec: Number(env('TELNO_HEARTBEAT_SEC', '300')),
  get configured() {
    return Boolean(this.url && this.username && this.password);
  },
};
