/**
 * The family landing page's configuration.
 *
 * There is deliberately no port table here. Each console's own config module is
 * asked where it listens, in a child process. In-process would be shorter and
 * wrong twice over:
 *
 *   1. The T54W config loads the root `.env` into `process.env` (Node's own
 *      `loadEnvFile`), which would then leak its brand and its phone password into
 *      the other products' readers.
 *   2. Three products in one process means one bad `.env` can take the whole page
 *      down, which is exactly the opposite of what a status board is for.
 *
 * A child per product keeps every console's configuration to itself.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
export const root = resolve(here, '..', '..');

/** Minimal .env reader, same rules as the consoles: KEY=value, # comments. */
function loadEnvFile(path) {
  if (!existsSync(path)) return {};
  let text = '';
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    // A deployment mounts its `.env` at the root of this image, and that file is a
    // secret: 0600 on the host, which the `node` user in here cannot read. That is
    // a deployment fault, not a reason to stop — an uncaught error here took the
    // hub, and with it every console and both provisioning endpoints, into a
    // restart loop. The page starts without those settings and reports what it
    // lacks, which is the one thing a status board must keep doing.
    return {};
  }
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    out[line.slice(0, eq).trim()] = value;
  }
  return out;
}

// Only the hub's own file: the consoles' are read by the consoles' own modules.
const fileEnv = loadEnvFile(resolve(root, 'hub', '.env'));
// The deployment mounts the root .env beside the consoles, and nothing loads it into
// this process, so the hub's own settings have to be read from it — but only the keys
// this page owns (`HUB_`). Reading the whole file would put a phone password into the
// process that draws a status board.
const sharedEnv = loadEnvFile(resolve(root, '.env'));
const env = (key, fallback = '') => {
  const own = process.env[key] ?? fileEnv[key];
  if (own !== undefined) return own;
  // The estate link's key and address are the page's own settings; everything else
  // in that file stays out of this process.
  if ((key.startsWith('HUB_') || key === 'TELNO_API_KEY' || key === 'TELNO_URL') && sharedEnv[key] !== undefined) {
    return sharedEnv[key];
  }
  return fallback;
};

export const hub = {
  host: env('HUB_HOST', '127.0.0.1'),
  port: Number(env('HUB_PORT', '8900')) || 8900,
  // How long a console gets to report its device. Generous, because that is a real
  // read of real hardware; liveness itself gets a fixed 3 s budget regardless, so a
  // box that is slow to answer never looks like a console that is down.
  timeoutMs: Number(env('HUB_TIMEOUT_MS', '8000')),
};

/**
 * The launcher asks every product's config module where it listens by reading a
 * `server` export. The hub's own address has the same shape, so it answers to that
 * name too rather than making the launcher special-case it.
 */
export const server = hub;

/**
 * The estate link: where the platform answers, and how often this page may ask.
 *
 * `telno.service` is the estate service's own name, so a LAN that publishes that
 * name needs no URL here at all. The key is what makes the link real — without it
 * the page says the estate is unlinked and never sends an unauthenticated request
 * to that host.
 */
export const estate = {
  url: env('TELNO_URL', 'http://telno.service').replace(/\/+$/, ''),
  // The platform authenticates a reader with a machine key (`x-api-key`, scope
  // registry:read); the username and password are the fallback for a platform that
  // still accepts a password sign-in. Without one of the two nothing is readable.
  username: env('TELNO_USERNAME', ''),
  password: env('TELNO_PASSWORD', ''),
  apiKey: env('TELNO_API_KEY', ''),
  refreshMs: (Number(env('TELNO_REFRESH_SEC', '60')) || 60) * 1000,
  timeoutMs: Number(env('TELNO_TIMEOUT_MS', '6000')) || 6000,
};

/**
 * Opening a console from this page.
 *
 * Each console listens on its own port, and the edge publishes only the one this page
 * is served on, so a card's `host:8909` link is dead from anywhere but the LAN. The
 * page therefore serves each console under `/console/<key>/` — same origin, same
 * certificate, no extra port to publish.
 *
 * There is no password of its own. This page is published on the estate's single
 * name, and the edge asks Authentik for a session before anything here answers, so a
 * second password in front of a console was only ever a second thing to remember.
 * `HUB_CONSOLE_AUTH` is still read nowhere: an install that set it keeps working, it
 * just stops being asked.
 */
export const consoleAccess = true;

/** A console bound to every interface is still reachable on loopback from here. */
const linkHost = (host) => (host === '0.0.0.0' || host === '::' || host === '[::]' ? '127.0.0.1' : host);

/**
 * The three consoles, in the order a person would walk the estate.
 *
 * `summarise` is the only place that knows a product's state shape, and the three
 * consoles do not share one: the T54W reports `{ device, lines }` at the top level,
 * the DP750-family consoles report `{ state: { device, ports | accounts } }`. The
 * hub would rather translate three shapes than force one product to lie about its
 * own.
 */
/**
 * A console that read the wrong hardware is not a healthy card, whatever its ports
 * say. The console states the mismatch in its own words; the hub shows that instead
 * of a port count, so a swapped address can never look like a working device.
 */
const identityMismatch = (identity) => (identity && identity.ok === false ? (identity.note || 'the device is not this product') : '');

const CATALOGUE_ALL = [
  {
    key: 't54w',
    label: 'T54W',
    fallbackProduct: 'Telno T54W2026',
    describes: 'Desk phone',
    config: resolve(root, 'server', 'config.mjs'),
    summarise: (body) => {
      const lines = body?.lines ?? {};
      const total = lines.active?.length ?? 0;
      const wrong = identityMismatch(body?.device?.identity);
      return {
        deviceReachable: body?.ok !== false && !wrong,
        model: body?.device?.model ?? 'T54W',
        mac: body?.device?.mac ?? '',
        // Both factory MACs, so the estate row is found whichever interface it is
        // keyed on (a T54W on Wi-Fi is keyed on the Wi-Fi MAC).
        macs: body?.device?.macs ?? [],
        ip: body?.network?.ip ?? body?.device?.ip ?? '',
        detail: wrong || (total ? `${lines.registered ?? 0} of ${total} lines registered` : 'no lines configured'),
        provision: body?.provision ?? null,
      };
    },
  },
  {
    key: 'ht802',
    label: 'HT802',
    fallbackProduct: 'Telno HT8022026',
    describes: 'Analogue adapter',
    config: resolve(root, 'ht802', 'server', 'config.mjs'),
    summarise: (body) => {
      const s = body?.state ?? {};
      const ports = s.ports ?? [];
      return {
        deviceReachable: s.device?.reachable === true,
        model: s.device?.model ?? 'HT802',
        mac: s.device?.mac ?? '',
        ip: s.device?.ip || s.device?.host || '',
        detail: identityMismatch(s.device?.identity)
          || (ports.length
            // A port is only counted when the unit actually reported its state. The
            // HT802's own web interface publishes no registration status at all, and
            // "0 of 2 registered" would read as a fault instead of a blind spot.
            ? (ports.some((port) => typeof port.registered === 'boolean')
              ? `${ports.filter((port) => port.registered).length} of ${ports.length} ports registered`
              : `${ports.filter((port) => port.sipUser).length} of ${ports.length} ports configured, registration not reported`)
            // The console's own reason beats "not reported": a unit whose web
            // service is down is a different problem from one that says nothing.
            : (s.device?.error ?? body?.error?.message ?? 'port state not reported')),
        // The URL to type into a reset unit, and whether a handset can fetch it.
        provision: s.provisioning ?? null,
      };
    },
  },
  {
    key: 'dp750',
    // Key, directory and the address a browser sees are the same name now. The
    // key stays the internal handle (hub/.env, the console's directory), and
    // `pathKey` is what makes the public path, kept explicit rather than assumed
    // so those two can differ again without a rename.
    pathKey: 'dp750',
    label: 'DP750',
    fallbackProduct: 'Telno DP7502026',
    describes: 'DECT base',
    config: resolve(root, 'dp750', 'server', 'config.mjs'),
    summarise: (body) => {
      const s = body?.state ?? {};
      if (s.device?.sessionLost) {
        // The base allows one web session per administrator, so this is what it
        // looks like when the HT802 console is signed in as the same user. Not a
        // dead device — say which it is.
        return {
          deviceReachable: true,
          model: s.device?.model ?? 'DP750',
          mac: s.device?.mac ?? '',
          ip: s.device?.ip || s.device?.host || '',
          detail: 'session contested by another administrator',
          provision: s.provisioning ?? null,
        };
      }
      const accounts = s.accounts ?? [];
      const wrong = identityMismatch(s.device?.identity);
      return {
        deviceReachable: s.device?.reachable === true && !wrong,
        model: s.device?.model ?? 'DP750',
        mac: s.device?.mac ?? '',
        ip: s.device?.ip || s.device?.host || '',
        detail: wrong
          || (accounts.length
            ? `${accounts.filter((account) => account.configured).length} of ${accounts.length} accounts configured`
            // Nothing was read, so the console's own reason is the only honest detail:
            // "not reported" hides a base that is up but has stopped answering.
            : (s.device?.error ?? body?.error?.message ?? 'account state not reported')),
        provision: s.provisioning ?? null,
      };
    },
  },
];

/**
 * Which consoles this installation actually has.
 *
 * The family page used to assume all three products were installed everywhere, so
 * a site with two terminals was shown a third card that could only ever read
 * "console not running". `HUB_PRODUCTS` names the ones that exist here; unset
 * keeps the whole family, which is what the launcher and the tests expect.
 */
// The DP750 console was once called `t750`, and HUB_PRODUCTS is set on the host,
// not here: translate the old name rather than require the deployment to be
// rewritten before the third card can appear.
const LEGACY_KEYS = { t750: 'dp750' };
const selected = (env('HUB_PRODUCTS', '') || '')
  .split(',')
  .map((key) => key.trim().toLowerCase())
  .map((key) => LEGACY_KEYS[key] || key)
  .filter(Boolean);
const CATALOGUE = selected.length
  ? CATALOGUE_ALL.filter((entry) => selected.includes(entry.key))
  : CATALOGUE_ALL;

/** Read one console's own configuration, in its own process. */
function probeConfig(configPath) {
  const code = `const m = await import(${JSON.stringify(pathToFileURL(configPath).href)});`
    + 'process.stdout.write(JSON.stringify({ host: m.server?.host, port: m.server?.port, product: m.brand?.product, name: m.brand?.name }));';
  return new Promise((resolve_) => {
    execFile(
      process.execPath,
      ['--input-type=module', '-e', code],
      { env: process.env, timeout: 8000, windowsHide: true },
      (error, stdout) => {
        if (error) return resolve_(null);
        try {
          resolve_(JSON.parse(String(stdout).trim()));
        } catch {
          resolve_(null);
        }
      }
    );
  });
}

/**
 * Resolve every console's address and product name once, at startup. A console
 * whose config cannot be read still gets a card: it is the one most likely to be
 * broken, and hiding it is the one thing a status page must not do.
 */
export async function loadProducts() {
  const resolved = await Promise.all(CATALOGUE.map(async (entry) => {
    const info = await probeConfig(entry.config);
    return {
      key: entry.key,
      pathKey: entry.pathKey || entry.key,
      label: entry.label,
      product: info?.product || entry.fallbackProduct,
      describes: entry.describes,
      url: info?.port ? `http://${linkHost(info.host || '127.0.0.1')}:${info.port}` : '',
      summarise: entry.summarise,
      resolved: Boolean(info?.port),
    };
  }));
  return resolved;
}

/**
 * Extra names this page may be served on.
 *
 * Read here rather than in the server, for the same reason as the port: a value in
 * `hub/.env` is a deployment's own name, and `.env` is where an operator puts it.
 * The server still always allows loopback and its own bind address.
 */
export const allowedHosts = [
  ...new Set(
    // The container's environment and the mounted deployment file are both
    // sources of names: a redeploy that carries its own ALLOWED_HOSTS must not
    // take the public host out of the list the file already names.
    [`${env('ALLOWED_HOSTS', '')}`, `${sharedEnv.ALLOWED_HOSTS || ''}`]
      .join(',')
      .split(',')
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  ),
];

export const brand = {
  name: env('BRAND_NAME', 'Telno'),
  family: env('BRAND_FAMILY', 'terminals'),
};
