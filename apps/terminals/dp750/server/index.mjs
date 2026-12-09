/**
 * Telno DP7502026 — the console.
 *
 * Same shape as the other two products: one small Node process that fronts the
 * device, serves the UI from files, and hands the base a provisioning file it
 * can fetch by MAC. The browser never talks to the base.
 */
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

import { brand, deviceConfig, deviceIdentity, hub, provisioning, root, server, telno, voice } from './config.mjs';
import { identityVerdict, refuseUnlessIdentity } from '../../shared/identity.mjs';
import { Dp750Device, DeviceError } from '../../shared/dp750/device.mjs';
import { estateAuthPath, estateKeyWarning, Telno } from '../../shared/telno/client.mjs';
import { ACCOUNTS, buildXml, describe, normalisePlan, valuesForPlan } from './provisioning.mjs';
import { buildCatalogue, validateChanges } from '../../shared/settings/catalog.mjs';
import { isProbeFetch } from '../../shared/provisioning/fetch.mjs';
import { redactToken } from '../../shared/provisioning/url.mjs';
import { createFetchRecord } from '../../shared/provisioning/fetch-record.mjs';

const device = new Dp750Device(deviceConfig);
// The same estate client the T54W and HT802 consoles use, so all three read the
// platform's inventory the same way.
const estateClient = new Telno(telno);
const webRoot = resolve(root, 'web');
const sharedRoot = resolve(root, '..', 'shared', 'ui');

/* ── helpers ───────────────────────────────────────────────────────────── */

const json = (res, status, payload) => {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
};

const ok = (res, payload) => json(res, 200, { ok: true, ...payload });

/**
 * Read a small JSON body. Only the routes that need an explicit confirmation parse
 * one; every other mutation here is an empty POST.
 */
const readBody = (req, limit = 16 * 1024) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > limit) {
      reject(new DeviceError('Request body too large.', { code: 'bad_request', status: 400 }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return resolve({});
    try {
      resolve(JSON.parse(text));
    } catch {
      reject(new DeviceError('Body must be JSON.', { code: 'bad_request', status: 400 }));
    }
  });
  req.on('error', reject);
});

const fail = (res, error) => json(res, error?.status ?? 502, {
  ok: false,
  error: { message: error?.message ?? 'The base did not answer.', code: error?.code ?? 'device' },
});

const ALLOWED_HOSTS = (() => {
  const allow = new Set(['localhost', '127.0.0.1', '[::1]', '::1', deviceConfig.host]);
  for (const host of (process.env.ALLOWED_HOSTS ?? '').split(',')) {
    if (host.trim()) allow.add(host.trim().toLowerCase());
  }
  return allow;
})();

const isAllowedHost = (header) => {
  if (!header) return true;
  const host = String(header).split(':')[0].toLowerCase();
  return ALLOWED_HOSTS.has(host) || ALLOWED_HOSTS.has(`[${host}]`);
};

/** A JSON body, capped: these routes take a name, not an upload. */
function readJson(req, limit = 8 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new DeviceError('That request body is too large.', { code: 'bad_request', status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new DeviceError('That request body must be JSON.', { code: 'bad_request', status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/* ── the plan on disk ──────────────────────────────────────────────────── */

let planCache = null;

async function loadPlan() {
  if (planCache && Date.now() - planCache.at < 2000) return planCache.value;
  let raw = null;
  let source = provisioning.file;
  try {
    raw = JSON.parse(await readFile(provisioning.file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      planCache = {
        at: Date.now(),
        value: { plan: { lines: [], problems: [{ severity: 'block', field: 'file', message: error.message }] }, source, missing: false },
      };
      return planCache.value;
    }
    source = '';
  }
  const plan = normalisePlan(raw, { registrar: voice.registrar, port: voice.port });
  planCache = { at: Date.now(), value: { plan, source, missing: !raw } };
  return planCache.value;
}

/** After a write to the plan file, the next read must come from disk. */
function invalidatePlan() {
  planCache = null;
}

/* ── what the base reports ─────────────────────────────────────────────── */

// Read in one request: the base caps a read at a few hundred names.
const DEVICE_PARAMS = ['P67', 'P89', 'P45', 'P68', 'P917', 'P1397', 'P199', 'P121', 'P30', 'P64', 'P1395', 'P1396',
  // Provisioning: P192 is the firmware server path, P237 the config server path (the
  // field a factory base must have before it will ever ask this console for a file).
  'P192', 'P237'];

function accountParams(account) {
  const base = 4060 + (account - 1);          // credentials walk by one
  const serverParams = 47 + (account - 1) * 700; // server/proxy walk by 700
  return [
    `P${base}`, `P${base + 30}`, `P${base + 60}`, `P${base + 120}`,
    `P${serverParams}`, `P${serverParams + 1}`,
    `P${4150 + (account - 1)}`,
  ];
}

/**
 * Read the parameters, surviving session eviction.
 *
 * The base keeps ONE web session per administrator and an evicted session does not
 * fail — it answers `success` with empty values. Every unit has a MAC, so an empty
 * one is the tell: take a fresh session and read again. That matters in practice,
 * because this base is also fronted by the HT802 console, and two consoles signing
 * in as the same administrator evict each other on every request.
 */
async function readValues(names) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const values = await device.getValues(names);
    if (values.P67) return { values, sessionLost: false };
    device.session = null;
    await device.login().catch(() => {});
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return { values: {}, sessionLost: true };
}

/** The estate as this console can honestly tell it when the base did not answer. */
const unreadEstate = () => ({
  configured: telno.configured,
  url: telno.url,
  linked: false,
  device: null,
  error: null,
  heartbeat: estateClient.lastHeartbeat,
});

/**
 * Push this base's check-in with what the base itself reports, not what an
 * operator typed.
 */
async function beat() {
  if (!estateClient.configured) {
    return { ok: false, skipped: true, reason: 'TELNO_URL and TELNO_API_KEY are not set' };
  }
  let ip = deviceConfig.host;
  let firmware = '';
  try {
    const values = await device.getValues(['P121', 'P45', 'P68']);
    ip = String(values.P121 ?? '') || ip;
    firmware = String(values.P45 ?? values.P68 ?? '');
  } catch {
    /* the check-in is still worth sending */
  }
  return estateClient.heartbeat({ ip, firmware });
}

async function readState() {
  const names = [...DEVICE_PARAMS, ...ACCOUNTS.flatMap(accountParams)];
  const { values, sessionLost: lost } = await readValues(names);
  if (lost) {
    // Reporting two configured accounts as empty would be a lie; say what happened.
    const message = 'The base dropped this console\'s session before it answered: only one web session per administrator is allowed, '
      + 'so another administrator (the HT802 console, or the base\'s own web interface) is signed in as the same user. Close it and refresh.';
    return {
      at: new Date().toISOString(),
      device: { host: deviceConfig.host, reachable: true, sessionLost: true, error: message, tls: device.certificate },
      accounts: [],
      handsets: { exposed: false, reason: '' },
      voice: { backends: voice.backends, registrar: voice.registrar, port: voice.port, transport: voice.transport },
      estate: unreadEstate(),
      brand,
    };
  }
  const status = await device.deviceStatus().catch(() => ({}));

  const accounts = ACCOUNTS.map((account) => {
    const base = 4060 + (account - 1);
    const serverParams = 47 + (account - 1) * 700;
    const user = String(values[`P${base}`] ?? '');
    return {
      account,
      user,
      authId: String(values[`P${base + 30}`] ?? ''),
      displayName: String(values[`P${base + 120}`] ?? ''),
      passwordSet: Boolean(values[`P${base + 60}`]),
      server: String(values[`P${serverParams}`] ?? ''),
      proxy: String(values[`P${serverParams + 1}`] ?? ''),
      profile: String(values[`P${4150 + (account - 1)}`] ?? ''),
      configured: Boolean(user || values[`P${serverParams}`]),
    };
  });

  return {
    at: new Date().toISOString(),
    device: {
      host: deviceConfig.host,
      reachable: true,
      mac: String(values.P67 ?? ''),
      model: String(values.P89 ?? ''),
      // Whether the base at this address is the one this console fronts. A DP750
      // reporting here is this product; an HT802 is not, and nothing is written to it.
      identity: identityVerdict({
        product: brand.product,
        expectedModel: deviceIdentity.model,
        expectedMac: deviceIdentity.mac,
        model: String(values.P89 ?? ''),
        mac: String(values.P67 ?? ''),
      }),
      firmware: String(values.P45 ?? values.P68 ?? ''),
      hardware: String(values.P917 ?? ''),
      serial: String(values.P1397 ?? ''),
      uptime: String(values.P199 ?? '').trim(),
      ip: String(values.P121 ?? ''),
      ntp: String(values.P30 ?? ''),
      timezone: String(values.P64 ?? ''),
      vendor: String(values.P1395 ?? values.P1396 ?? ''),
      status,
      tls: device.certificate,
    },
    accounts,
    // Honest about what this firmware does not expose: there is no handset
    // inventory endpoint on this base, so the console does not invent one.
    handsets: {
      exposed: false,
      reason: 'This firmware exposes no handset-inventory endpoint to its own web API, and no parameter range reports paired handsets. The console shows the accounts the handsets register on instead of a list it cannot verify.',
    },
    voice: {
      backends: voice.backends,
      registrar: voice.registrar,
      port: voice.port,
      transport: voice.transport,
      usesCantus: voice.usesCantus,
      cantus: { relay: voice.cantusRelay, node: voice.cantusNode, gateway: voice.cantusGateway },
    },
    estate: await estateClient.summary(String(values.P67 ?? ''), { ip: String(values.P121 ?? '') || deviceConfig.host }),
    brand,
    hub: { url: hub.url },
    provisioning: provisionInfo(values.P67, values),
  };
}

/**
 * Refuse to write to a base that is not this product. The status dot is the cheap
 * half of the check; an account and its secret on the wrong box is the expensive one.
 */
async function assertIdentity() {
  const values = await device.getValues(['P67', 'P89']);
  const verdict = identityVerdict({
    product: brand.product,
    expectedModel: deviceIdentity.model,
    expectedMac: deviceIdentity.mac,
    model: String(values.P89 ?? ''),
    mac: String(values.P67 ?? ''),
  });
  refuseUnlessIdentity(verdict, DeviceError, brand.product);
  return verdict;
}

/* ── provisioning file for the base ────────────────────────────────────── */

/**
 * The last real request for the provisioning file.
 *
 * The base's own "provision now" answer only says the command was accepted; a base
 * whose config server is closed requests nothing and still answers. This record, the
 * `[provision]` journal line and the Provisioning page's Last fetch row are the only
 * evidence the file was actually pulled. It is written to disk as well as held here,
 * so a supervisor restart of the console does not turn a real fetch back into "never".
 */
const fetchRecord = createFetchRecord({ name: 'dp750-last-fetch', label: 'DP750' });
let lastProvisionFetch = fetchRecord.load();

/**
 * Wait for a request for the file that is newer than `since`.
 *
 * The base's PROV answer says only that it took the command. A base whose config
 * server is closed still says that, so the wait is what separates "asked" from
 * "fetched" — and the answer is the file request, not the command's reply.
 */
async function waitForFetch(since, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (lastProvisionFetch && lastProvisionFetch.at !== since) return lastProvisionFetch;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/**
 * The value a base's Config Server Path should hold for this console.
 *
 * The base's own field carries no scheme — measured on 1.0.21.33, P237 holds
 * `192.168.1.53:8909/provision`, not a URL — so the scheme is stripped and
 * `/provision` appended to whatever public URL this install was given.
 */
function serverPathFor() {
  const base = (provisioning.publicUrl || '').replace(/\/+$/, '');
  if (!base) return '';
  try {
    const url = new URL(base);
    return `${url.host}${url.pathname.replace(/\/+$/, '')}/provision`;
  } catch {
    return '';
  }
}

/**
 * The URL a base can fetch. The gate reads `?t=`, so a URL printed without the token
 * is a URL the base is refused; it is masked wherever a page can see it and handed
 * out in full only by the reveal route.
 */
function provisioningUrlFor(mac = '', baseArg = '') {
  const base = String(baseArg ?? '').replace(/\/+$/, '');
  if (!base) return '';
  const raw = String(mac ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
  const hex = /^[0-9a-f]{12}$/.test(raw) ? raw : '<mac>';
  const token = provisioning.token ? `?t=${encodeURIComponent(provisioning.token)}` : '';
  return `${base}/provision/${hex}.xml${token}`;
}

/**
 * The provisioning string an operator types into a reset base, and whether anything
 * off this machine can use it. The base does not fetch from the console's loopback
 * address, so the URL is empty unless DP750_PROVISION_PUBLIC_URL names one it can reach.
 *
 * `values` is what the base itself reports for P237/P192, when it could be read: the
 * page can then say whether the base points here, which is a different fact from
 * whether it has ever asked.
 */
function provisionInfo(mac = '', values = {}) {
  const hex = String(mac ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase() || '<mac>';
  const base = (provisioning.publicUrl || '').replace(/\/+$/, '');
  const expected = serverPathFor();
  const serverPath = String(values.P237 ?? '');
  const url = provisioningUrlFor(mac, base);
  return {
    url: redactToken(url),
    path: `/provision/${hex}.xml`,
    tokenRequired: Boolean(provisioning.token),
    tokenRedacted: Boolean(url && provisioning.token),
    canFetch: Boolean(base),
    // P237 as the base holds it, and whether that is this console.
    serverPath,
    expectedServerPath: expected,
    pointsHere: Boolean(expected) && serverPath === expected,
    firmwareServerPath: String(values.P192 ?? ''),
    lastFetch: lastProvisionFetch,
    // The base fetched at boot; nothing here establishes a working timer, so the card
    // must not pretend one exists.
    repeatMinutes: null,
    repeatNote: 'boot only — no timer is known to make this base check again',
    hint: base ? '' : 'loopback only — set DP750_PROVISION_PUBLIC_URL to a URL this base can reach',
  };
}

async function serveProvisioning(req, res, url) {
  if (provisioning.token) {
    const supplied = url.searchParams.get('t') ?? req.headers['x-provision-token'] ?? '';
    if (supplied !== provisioning.token) {
      return send(res, 401, 'Provisioning token required.', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }
  // Three names, one file. A stock base asks for `cfg<mac>.xml` when a config server
  // path is typed into Maintenance -> Provisioning, and for `cfg.xml` when that path
  // carries no MAC (measured on the 1.0.21.33 firmware the HT802 console fronts); the
  // bare MAC is this console's own name for the same file.
  const remote = req.socket.remoteAddress ?? '';
  const agent = String(req.headers['user-agent'] ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  const asked = decodeURIComponent(url.pathname.slice('/provision/'.length)).replace(/\.xml$/i, '');
  const requested = /^[0-9a-f]{12}$/i.test(asked)
    ? asked
    : /^cfg[0-9a-f]{12}$/i.test(asked)
      ? asked.slice(3)
      : /^cfg$/i.test(asked)
        ? await macForPath()
        : '';
  if (!/^[0-9a-f]{12}$/i.test(requested)) {
    // Logged, not silently 404ed: a base asking a name this console does not serve
    // (a handset file, a prefixed one) is the one case that would otherwise look
    // exactly like a base that never asked at all.
    console.log(`[provision] ${asked.slice(0, 80) || '(empty)'} REFUSED by ${remote || 'unknown'} ua=${agent || '-'}`);
    return send(res, 404, 'A provisioning file is addressed by the base MAC.', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  const { plan } = await loadPlan();
  // Half a plan would half-configure the base; say so instead of serving it. This
  // guard is stricter than apply on purpose: a file the base fetches must carry
  // every credential, including one this console has never seen.
  if (plan.problems.some((problem) => problem.severity !== 'skip')) {
    return json(res, 409, {
      ok: false,
      error: { message: 'This plan is incomplete; the base was not given a configuration file.', code: 'plan', problems: plan.problems },
    });
  }
  const mac = requested.toUpperCase();
  // The health timer asks for this file every minute. That request is served and
  // logged — it proves the file is still available — but it is not the base
  // fetching, and recording it as one would overwrite the evidence an operator
  // uses to know the base's config server works.
  const probe = isProbeFetch(req);
  console.log(`[provision] ${mac} ${probe ? 'probe' : 'fetched'} by ${remote || 'unknown'} ua=${agent || '-'}`);
  if (!probe) {
    lastProvisionFetch = { mac, at: new Date().toISOString(), remote };
    fetchRecord.save(lastProvisionFetch);
  }
  return send(res, 200, buildXml(plan, { mac: requested, product: brand.product }), {
    'Content-Type': 'application/xml; charset=utf-8',
  });
}

/* ── settings: the base's own parameter space ──────────────────────────── */

/**
 * A base holds its configuration as `P`-numbered parameters, and its own web
 * interface edits exactly those. This console does the same: any parameter the base
 * reports a value for can be changed here, and every write is read straight back so
 * the result shown is the base's, not the request's.
 *
 * Reading is a scan, not a lookup: the values API has no "list every parameter"
 * call, and it answers only explicitly-set values. `P1..P4000` covers the whole
 * common configuration and takes about five seconds; `all=1` walks to `P26000` for
 * the long tail. A short cache keeps a page refresh from re-scanning the base.
 */
const SETTINGS_LABELS = {
  P2: 'Administrator password',
  P3: 'Administrator key',
  P8: 'Network mode',
  P9: 'IP address (octet 1)',
  P10: 'IP address (octet 2)',
  P11: 'IP address (octet 3)',
  P12: 'IP address (octet 4)',
  P13: 'Subnet mask (octet 1)',
  P14: 'Subnet mask (octet 2)',
  P15: 'Subnet mask (octet 3)',
  P16: 'Subnet mask (octet 4)',
  P30: 'NTP server',
  P45: 'Firmware version',
  P64: 'Time zone',
  P67: 'MAC address',
  P68: 'Boot version',
  P89: 'Model',
  P121: 'IP address',
  P199: 'Uptime',
  P917: 'Hardware revision',
  P1395: 'Vendor',
  P1396: 'Vendor (alternate)',
  P1397: 'Serial number',
};

// Reported by the base; writing them would either be ignored or rewrite an identity
// the estate keys on.
const SETTINGS_READ_ONLY = new Set(['P45', 'P67', 'P68', 'P89', 'P121', 'P199', 'P917', 'P1395', 'P1396', 'P1397']);

/**
 * A SIP password is the 61st parameter of each account block, and this base answers it
 * in plain text on read (measured on 1.0.21.33), not masked.
 */
const SETTINGS_SECRET = new Set(['P2', 'P3', 4120, 4121].map((p) => (typeof p === 'number' ? `P${p}` : p)));

/**
 * Sections for a parameter space whose keys carry no names.
 *
 * The account block, the IP octets and the two clock parameters are known from this
 * firmware's own parameter layout (the same numbers `accountParams` reads and
 * `renameAccount` writes). Everything else stays under "Other parameters" rather
 * than being guessed into a section it may not belong to.
 */
const SETTINGS_GROUPS = new Map();
for (const account of ACCOUNTS) {
  for (const key of accountParams(account)) SETTINGS_GROUPS.set(key, `account.${account}`);
}
for (let octet = 8; octet <= 16; octet += 1) SETTINGS_GROUPS.set(`P${octet}`, 'network');
SETTINGS_GROUPS.set('P121', 'network');
SETTINGS_GROUPS.set('P30', 'time');
SETTINGS_GROUPS.set('P64', 'time');
for (const key of SETTINGS_READ_ONLY) if (!SETTINGS_GROUPS.has(key)) SETTINGS_GROUPS.set(key, 'identity');

const SETTINGS_LABELS_ALL = { ...SETTINGS_LABELS };
const SETTINGS_SECRET_ALL = new Set(SETTINGS_SECRET);
for (const account of ACCOUNTS) {
  const base = 4060 + (account - 1);
  const serverParams = 47 + (account - 1) * 700;
  SETTINGS_LABELS_ALL[`P${base}`] = `Account ${account} caller ID`;
  SETTINGS_LABELS_ALL[`P${base + 30}`] = `Account ${account} authenticate ID`;
  SETTINGS_LABELS_ALL[`P${base + 60}`] = `Account ${account} SIP password`;
  SETTINGS_LABELS_ALL[`P${base + 120}`] = `Account ${account} display name`;
  SETTINGS_LABELS_ALL[`P${serverParams}`] = `Account ${account} SIP server`;
  SETTINGS_LABELS_ALL[`P${serverParams + 1}`] = `Account ${account} outbound proxy`;
  SETTINGS_LABELS_ALL[`P${4150 + (account - 1)}`] = `Account ${account} profile`;
  SETTINGS_SECRET_ALL.add(`P${base + 60}`);
}

const SETTINGS_CACHE_MS = 120_000;
let settingsCache = null;

async function readParamSpace(limit) {
  if (settingsCache && settingsCache.limit >= limit && Date.now() - settingsCache.at < SETTINGS_CACHE_MS) {
    return settingsCache;
  }
  const names = [];
  for (let start = 1; start <= limit; start += 400) {
    for (let i = 0; i < 400 && start + i <= limit; i += 1) names.push(`P${start + i}`);
  }
  const values = await device.getValues(names);
  const flat = Object.fromEntries(Object.entries(values).filter(([, value]) => String(value ?? '') !== ''));
  settingsCache = { at: Date.now(), limit, flat, count: names.length };
  return settingsCache;
}

const settingsCatalogue = (flat) => buildCatalogue(flat, {
  labels: SETTINGS_LABELS_ALL,
  readOnly: SETTINGS_READ_ONLY,
  secrets: SETTINGS_SECRET_ALL,
  groupFor: (key) => SETTINGS_GROUPS.get(key) ?? null,
  groupLabels: { identity: 'Identity and status', network: 'Network', time: 'Time and date' },
});

async function settingsPayload(limit) {
  const space = await readParamSpace(limit);
  const catalogue = settingsCatalogue(space.flat);
  return {
    ok: true,
    at: new Date(space.at).toISOString(),
    scanned: { through: space.limit, parameters: space.count, set: Object.keys(space.flat).length },
    catalogue,
    note: 'Every parameter the base reports a value for is editable here. Parameters it has never set are not listed; a factory value is not a setting.',
  };
}

async function writeSettings(res, body) {
  await assertIdentity();
  const limit = body.all === true ? 26000 : 4000;
  const space = await readParamSpace(limit);
  const catalogue = settingsCatalogue(space.flat);
  const { clean, rejected } = validateChanges(body.changes ?? {}, catalogue);
  if (rejected.length) {
    return json(res, 400, {
      ok: false,
      error: { message: 'Some settings were not changed.', code: 'bad_request', rejected },
    });
  }
  if (!Object.keys(clean).length) {
    return json(res, 409, { ok: false, error: { message: 'Nothing changed: the values sent match the base.', code: 'no_change' } });
  }

  await device.setValues(clean);
  const observed = await device.getValues(Object.keys(clean));
  const report = Object.entries(clean).map(([parameter, value]) => ({
    parameter,
    label: SETTINGS_LABELS[parameter] ?? parameter,
    written: SETTINGS_SECRET.has(parameter) ? '••••' : value,
    observed: SETTINGS_SECRET.has(parameter) ? '••••' : String(observed[parameter] ?? ''),
    matches: SETTINGS_SECRET.has(parameter) || String(observed[parameter] ?? '') === value,
  }));
  // The cache now describes the base as it was, not as it is.
  settingsCache = null;
  return ok(res, {
    written: Object.keys(clean),
    observed: report,
    failed: report.filter((entry) => !entry.matches),
    reloadedAt: new Date().toISOString(),
  });
}

/* ── api ───────────────────────────────────────────────────────────────── */

async function handleApi(req, res, url) {
  const path = url.pathname;

  // Liveness only: no device I/O, so a status board can ask every console this
  // cheap question without queueing behind a slow read of the base.
  if (path === '/api/health' && req.method === 'GET') {
    return ok(res, { at: new Date().toISOString(), uptimeSec: Math.round(process.uptime()), brand });
  }

  if (path === '/api/state' && req.method === 'GET') {
    try {
      return ok(res, { state: await readState() });
    } catch (error) {
      // An unreachable base is a state, not an error page.
      return ok(res, {
        state: {
          at: new Date().toISOString(),
          device: { host: deviceConfig.host, reachable: false, error: error.message },
          accounts: [],
          handsets: { exposed: false, reason: '' },
          voice: { backends: voice.backends, registrar: voice.registrar, port: voice.port, transport: voice.transport, cantus: {} },
          estate: unreadEstate(),
          // The URL is most useful precisely when the base cannot be read.
          provisioning: provisionInfo(),
          brand,
        },
      });
    }
  }

  if (path === '/api/telno/heartbeat' && req.method === 'POST') {
    return ok(res, await beat());
  }

  if (path === '/api/plan' && req.method === 'GET') {
    const { plan, source, missing } = await loadPlan();
    // The base's own provisioning fields, so the page can say whether it points here
    // rather than only where the file is. One read, and a missing base is not fatal:
    // the plan is still what an operator came to see.
    const values = await device.getValues(['P67', 'P192', 'P237']).catch(() => ({}));
    const mac = String(values.P67 ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();
    return ok(res, {
      plan: describe(plan),
      problems: plan.problems,
      disabled: plan.disabled ?? [],
      source,
      missing,
      accounts: ACCOUNTS,
      xmlPath: `/provision/${mac || 'unknown'}.xml`,
      provisioning: provisionInfo(mac, values),
      lastFetch: lastProvisionFetch,
    });
  }

  // The one route that returns the real token, on a deliberate POST from the
  // console's own Provisioning page. Every JSON answer here is no-store.
  if (path === '/api/provision/reveal' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return send(res, 400, { ok: false, error: { message: 'Revealing the provisioning URL needs `{"confirm": true}`.', code: 'confirm' } });
    }
    const values = await device.getValues(['P67']).catch(() => ({}));
    const mac = String(values.P67 ?? '').replace(/[^0-9a-f]/gi, '');
    const base = (provisioning.publicUrl || '').replace(/\/+$/, '');
    if (!base) {
      return send(res, 409, { ok: false, error: { message: 'DP750_PROVISION_PUBLIC_URL is not set, so this console has no URL a base can reach.', code: 'no_url' } });
    }
    if (!/^[0-9a-f]{12}$/i.test(mac)) {
      return send(res, 409, { ok: false, error: { message: 'The base MAC is not known yet; read the base before revealing its URL.', code: 'no_mac' } });
    }
    return send(res, 200, { ok: true, url: provisioningUrlFor(mac, base), expiresInSec: 30 });
  }

  if (path === '/api/provision/point' && req.method === 'POST') {
    await assertIdentity();
    const target = serverPathFor();
    if (!target) {
      return json(res, 409, {
        ok: false,
        error: { message: 'DP750_PROVISION_PUBLIC_URL is not set, so this console has no address a base can reach.', code: 'no_public_url' },
      });
    }
    // P237 is the base's Config Server Path on this firmware, read and written here.
    // A factory base has no config server at all, and without one it never asks for
    // a file no matter what the console offers.
    await device.setValues({ P237: target });
    const observed = await device.getValues(['P237']);
    const matches = String(observed.P237 ?? '') === target;
    return ok(res, {
      parameter: 'P237',
      written: target,
      observed: String(observed.P237 ?? ''),
      matches,
      hint: matches
        ? 'The base points at this console. It fetches on its own schedule or at boot; this firmware accepts no remote refresh command.'
        : 'The base answered, but did not keep the value.',
    });
  }

  if (path === '/api/provision/now' && req.method === 'POST') {
    await assertIdentity();
    const before = lastProvisionFetch?.at ?? '';
    // This firmware's own web application asks for a fetch by sending
    // `request=PROV`, and this build answers `unknown` to every shape of that
    // request (measured on 1.0.21.33). A refusal is still an answer, so it is
    // reported as a result: an operator needs to know the console asked and the
    // base declined, which is a different fact from the console being broken.
    let accepted = false;
    let reason = '';
    try {
      const answer = await device.sysOperation('PROV');
      accepted = String(answer?.status ?? '').toLowerCase() === 'right';
      reason = accepted ? '' : String(answer?.status ?? 'no answer');
    } catch (error) {
      reason = error.detail || error.message;
    }
    // Only wait when the base took the command: waiting on a refusal just makes the
    // operator sit through eight seconds to be told nothing happened.
    const fetched = accepted ? await waitForFetch(before, 8000) : null;
    return ok(res, {
      command: 'PROV',
      accepted,
      reason,
      fetched: Boolean(fetched),
      lastFetch: lastProvisionFetch,
      hint: fetched
        ? ''
        : accepted
          ? 'The base took the command and has not requested the file. Check that its config server path is reachable from the base.'
          : `This firmware refused the refresh command (${reason || 'unknown'}). Use the base's own provisioning page, or power-cycle it, to make it fetch.`,
    });
  }

  if (path === '/api/apply' && req.method === 'POST') {
    await assertIdentity();
    const { plan } = await loadPlan();
    // Only `block` stops an apply. A missing password is `provision`: the plan simply
    // does not carry one, so leaving that line's password untouched is the correct
    // move rather than refusing to write the name and caller ID around it.
    const blocking = plan.problems.filter((problem) => problem.severity === 'block');
    if (blocking.length) return json(res, 409, { ok: false, error: { message: 'This plan is incomplete.', code: 'plan', problems: blocking } });

    const { values } = valuesForPlan(plan);
    if (!Object.keys(values).length) {
      return json(res, 409, { ok: false, error: { message: 'There is nothing in this plan to write.', code: 'plan' } });
    }
    await device.setValues(values);
    // Read it back: what the base holds is the only result worth reporting.
    const observed = await device.getValues(Object.keys(values));
    const report = Object.entries(values).map(([parameter, value]) => ({
      parameter,
      written: value,
      observed: String(observed[parameter] ?? ''),
      matches: String(observed[parameter] ?? '') === value,
    }));
    const failed = report.filter((entry) => !entry.matches && !/^P41[26]/.test(entry.parameter));
    return ok(res, { written: Object.keys(values), observed: report, failed });
  }

  if (path === '/api/accounts' && req.method === 'POST') {
    return addAccount(res, await readJson(req));
  }

  const removeAccountRoute = path.match(/^\/api\/accounts\/(\d+)\/remove$/);
  if (removeAccountRoute && req.method === 'POST') {
    return removeAccount(res, Number(removeAccountRoute[1]));
  }

  const accountRoute = path.match(/^\/api\/accounts\/(\d+)$/);
  if (accountRoute && req.method === 'POST') {
    return renameAccount(res, Number(accountRoute[1]), await readJson(req));
  }

  if (path === '/api/plan/seed' && req.method === 'POST') {
    return seedPlan(res, await readJson(req));
  }

  if (path === '/api/settings' && req.method === 'GET') {
    const all = url.searchParams.get('all') === '1';
    try {
      return ok(res, await settingsPayload(all ? 26000 : 4000));
    } catch (error) {
      return fail(res, error);
    }
  }

  if (path === '/api/settings' && req.method === 'POST') {
    return writeSettings(res, await readJson(req, 64 * 1024));
  }

  return json(res, 404, { ok: false, error: { message: 'No such API route.', code: 'not_found' } });
}

/* ── names and caller IDs ──────────────────────────────────────────────── */

/** A SIP user ID is dialled and matched as written, so it cannot contain spaces. */
function cleanId(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new DeviceError(`${field} cannot be empty.`, { code: 'bad_request', status: 400 });
  if (text.length > 64) throw new DeviceError(`${field} is limited to 64 characters.`, { code: 'bad_request', status: 400 });
  if (/[\s"<>]/.test(text)) throw new DeviceError(`${field} cannot contain spaces, quotes or angle brackets.`, { code: 'bad_request', status: 400 });
  return text;
}

/**
 * Rename one account: the caller ID (SIP user), the authenticate ID and the display
 * name the handset shows. Written to the device and read straight back, then carried
 * into the plan file when there is one, so the two cannot drift apart.
 */
async function renameAccount(res, account, body) {
  if (!ACCOUNTS.includes(account)) {
    return json(res, 404, {
      ok: false,
      error: { message: `This console writes accounts 1–${ACCOUNTS.length}; account ${account} has no established parameters.`, code: 'not_found' },
    });
  }

  const userId = cleanId(body.userId ?? body.user, 'The caller ID (SIP user)');
  const authId = body.authId === undefined || body.authId === '' ? userId : cleanId(body.authId, 'The authenticate ID');
  const displayName = String(body.displayName ?? body.label ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (displayName.length > 64) {
    return json(res, 400, { ok: false, error: { message: 'The display name is limited to 64 characters.', code: 'bad_request' } });
  }

  // A password typed here goes into the plan, not straight to the base: the plan is
  // what gets served and what an apply replays, so keeping the secret in one place is
  // what stops the served file drifting from the base. Applying the plan is what
  // writes it to the base, exactly as it would any other plan value.
  const password = String(body.password ?? '').trim();
  if (password && (password.length < 4 || password.length > 64 || /[\r\n]/.test(password))) {
    return json(res, 400, {
      ok: false,
      error: { message: 'A SIP password must be 4–64 characters on one line.', code: 'bad_request' },
    });
  }

  const values = {
    [`P${4060 + (account - 1)}`]: userId,
    [`P${4090 + (account - 1)}`]: authId,
    [`P${4180 + (account - 1)}`]: displayName,
  };

  await device.setValues(values);
  const observed = await device.getValues(Object.keys(values));
  const report = Object.entries(values).map(([parameter, value]) => ({
    parameter,
    written: value,
    observed: String(observed[parameter] ?? ''),
    matches: String(observed[parameter] ?? '') === value,
  }));
  const failed = report.filter((entry) => !entry.matches);
  const planUpdated = await updatePlanAccount(account, { user: userId, authId, label: displayName, password: password || undefined });

  return ok(res, { account, observed: report, failed, planUpdated, passwordStored: Boolean(password && planUpdated) });
}

/** Keep the plan file in step with a rename, when there is a plan file. */
async function updatePlanAccount(account, { user, authId, label, password }) {
  let raw;
  try {
    raw = JSON.parse(await readFile(provisioning.file, 'utf8'));
  } catch {
    return false; // no plan yet: the device is still the source of truth
  }
  if (!Array.isArray(raw?.accounts)) return false;
  const entry = raw.accounts.find((candidate) => Number(candidate.account) === account);
  if (!entry) return false;
  entry.user = user;
  entry.authId = authId;
  entry.label = label;
  if (password) entry.password = password;
  // Editing a removed slot is putting it back, so the removal marker goes with it.
  if (Array.isArray(raw.disabledAccounts)) {
    raw.disabledAccounts = raw.disabledAccounts.map(Number).filter((candidate) => candidate !== account);
  }
  await writeFile(provisioning.file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  invalidatePlan();
  return true;
}

/* ── adding and removing an account in the plan ────────────────────────── */

/**
 * These two routes change the plan, never the base. The Accounts screen already
 * separates what the base holds from what this console intends, and `Apply plan`
 * is the one action that crosses between them; an add or remove that quietly wrote
 * the base would make the screen's own distinction untrue.
 */

function cleanHost(value, field, { required = true } = {}) {
  const text = String(value ?? '').trim();
  if (!text) {
    if (!required) return '';
    throw new DeviceError(`${field} cannot be empty.`, { code: 'bad_request', status: 400 });
  }
  if (text.length > 255) throw new DeviceError(`${field} is limited to 255 characters.`, { code: 'bad_request', status: 400 });
  if (/[\s"<>]/.test(text)) throw new DeviceError(`${field} cannot contain spaces, quotes or angle brackets.`, { code: 'bad_request', status: 400 });
  return text;
}

/** A display label may contain spaces, but not line breaks or markup. */
function cleanLabel(value, field, max = 64) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (text.length > max) throw new DeviceError(`${field} is limited to ${max} characters.`, { code: 'bad_request', status: 400 });
  return text;
}

async function readRawPlan() {
  try {
    const raw = JSON.parse(await readFile(provisioning.file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new DeviceError(`The plan file cannot be read: ${error.message}`, { code: 'plan_unreadable', status: 500 });
  }
}

async function writeRawPlan(raw) {
  if (Array.isArray(raw.accounts)) {
    raw.accounts = raw.accounts.slice().sort((a, b) => Number(a.account) - Number(b.account));
  }
  await writeFile(provisioning.file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  invalidatePlan();
}

async function addAccount(res, body) {
  const userId = cleanId(body.userId ?? body.user, 'The caller ID (SIP user)');
  const authId = body.authId === undefined || body.authId === '' ? userId : cleanId(body.authId, 'The authenticate ID');
  const label = cleanLabel(body.label ?? body.displayName ?? '', 'The label');
  const serverValue = cleanHost(body.server ?? voice.registrar, 'The SIP server');
  const proxy = cleanHost(body.proxy ?? '', 'The outbound proxy', { required: false });
  const password = String(body.password ?? '').trim();
  if (password && (password.length < 4 || password.length > 64 || /[\r\n]/.test(password))) {
    return json(res, 400, { ok: false, error: { message: 'A SIP password must be 4–64 characters on one line.', code: 'bad_request' } });
  }

  const { plan } = await loadPlan();
  const planned = new Set(plan.lines.map((line) => line.account));
  const disabled = new Set(plan.disabled ?? []);

  // What the base itself holds decides whether a slot is actually free. A slot the
  // plan has never seen can still carry a live account, and writing a new one over
  // it would take a working line out of service without the operator seeing it.
  // `readValues`, not `getValues`: an evicted session answers `success` with empty
  // values, which would make every slot look free. The retry is what makes this
  // guard trustworthy on a base that also fronts another console.
  // P67 rides along because `readValues` uses the MAC to tell a real answer from an
  // evicted session's empty one.
  const { values: base, sessionLost } = await readValues(['P67', ...ACCOUNTS.flatMap(accountParams)]);
  if (sessionLost) {
    return json(res, 502, {
      ok: false,
      error: { message: 'The base answered but could not be read, so no slot was assumed free.', code: 'device_unreadable' },
    });
  }
  const inBase = new Set(ACCOUNTS.filter((account) => {
    const baseNumber = 4060 + (account - 1);
    const serverNumber = 47 + (account - 1) * 700;
    return String(base[`P${baseNumber}`] ?? '').trim() || String(base[`P${serverNumber}`] ?? '').trim();
  }));

  const requested = body.account === undefined || body.account === '' ? null : Number(body.account);
  if (requested !== null && !ACCOUNTS.includes(requested)) {
    return json(res, 404, {
      ok: false,
      error: { message: `This console writes accounts 1–${ACCOUNTS.length}; account ${requested} has no established parameters.`, code: 'not_found' },
    });
  }

  let account = requested;
  if (account !== null) {
    if (planned.has(account)) {
      return json(res, 409, { ok: false, error: { message: `Account ${account} is already in the plan.`, code: 'line_exists' } });
    }
    if (inBase.has(account) && !disabled.has(account)) {
      return json(res, 409, {
        ok: false,
        error: {
          message: `Account ${account} already holds an account on the base that this plan has never seen. Remove it first if you mean to replace it.`,
          code: 'line_in_use',
        },
      });
    }
  } else {
    account = ACCOUNTS.find((candidate) => !planned.has(candidate) && (!inBase.has(candidate) || disabled.has(candidate))) ?? null;
    if (account === null) {
      return json(res, 409, {
        ok: false,
        error: { message: 'Both accounts already hold a line, in the plan or on the base. Remove one first.', code: 'no_free_line' },
      });
    }
  }

  const raw = await readRawPlan();
  if (!Array.isArray(raw.accounts)) raw.accounts = [];
  raw.accounts = raw.accounts.filter((entry) => Number(entry.account) !== account);
  raw.accounts.push({ account, label, user: userId, authId, password, server: serverValue, proxy });
  if (Array.isArray(raw.disabledAccounts)) {
    raw.disabledAccounts = raw.disabledAccounts.map(Number).filter((candidate) => candidate !== account);
  }
  await writeRawPlan(raw);

  return ok(res, {
    account,
    added: true,
    appliedToDevice: false,
    note: `Account ${account} is in the plan. Apply plan writes it to the base.`,
  });
}

async function removeAccount(res, account) {
  if (!ACCOUNTS.includes(account)) {
    return json(res, 404, {
      ok: false,
      error: { message: `This console writes accounts 1–${ACCOUNTS.length}; account ${account} has no established parameters.`, code: 'not_found' },
    });
  }

  const raw = await readRawPlan();
  if (!Array.isArray(raw.accounts)) raw.accounts = [];
  const before = raw.accounts.length;
  raw.accounts = raw.accounts.filter((entry) => Number(entry.account) !== account);
  const disabled = new Set((Array.isArray(raw.disabledAccounts) ? raw.disabledAccounts : []).map(Number));
  disabled.add(account);
  raw.disabledAccounts = [...disabled].filter((candidate) => ACCOUNTS.includes(candidate)).sort((a, b) => a - b);
  await writeRawPlan(raw);

  return ok(res, {
    account,
    removedFromPlan: raw.accounts.length !== before,
    disabled: true,
    appliedToDevice: false,
    note: `Account ${account} is marked removed. Apply plan clears its fields on the base; this firmware has no separate enable parameter to switch off.`,
  });
}

/* ── starting a plan from the base ─────────────────────────────────────── */

/**
 * Create accounts.json from what the base currently holds.
 *
 * That includes the SIP passwords: this base answers P4120 / P4121 in plain text
 * (measured on 1.0.21.33), so a plan started here is complete rather than one that
 * looks finished and is not. A firmware that ever did mask them would leave those
 * lines empty, and the plan's own problems would say so.
 */
async function seedPlan(res, body) {
  const values = await device.getValues(ACCOUNTS.flatMap(accountParams));
  const seeded = ACCOUNTS.map((account) => {
    const base = 4060 + (account - 1);
    const serverParams = 47 + (account - 1) * 700;
    return {
      account,
      label: String(values[`P${base + 120}`] ?? '').trim(),
      user: String(values[`P${base}`] ?? '').trim(),
      authId: String(values[`P${base + 30}`] ?? '').trim(),
      // Not trimmed: a space is a legal character in a SIP secret.
      password: String(values[`P${base + 60}`] ?? ''),
      server: String(values[`P${serverParams}`] ?? '').trim(),
      proxy: String(values[`P${serverParams + 1}`] ?? '').trim(),
    };
  }).filter((account) => account.user || account.server);

  if (!seeded.length) {
    return json(res, 409, {
      ok: false,
      error: { message: 'The base holds no accounts to start from, so there is nothing to seed.', code: 'plan_empty' },
    });
  }

  let exists = true;
  try {
    await stat(provisioning.file);
  } catch {
    exists = false;
  }
  if (exists && !body.overwrite) {
    return json(res, 409, {
      ok: false,
      error: { message: 'A plan already exists on disk. Reload to read it, or ask to overwrite it.', code: 'plan_exists' },
    });
  }

  const file = { accounts: seeded };
  await writeFile(provisioning.file, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  invalidatePlan();

  return ok(res, {
    created: !exists,
    accounts: seeded.length,
    // Named rather than hidden: only an account whose secret did not come back with
    // the rest of its settings still needs a human to type one.
    passwordsCopied: seeded.filter((account) => account.password).length,
    needs: seeded.filter((account) => !account.password).map((account) => `password for account ${account.account}`),
  });
}

async function macForPath() {
  try {
    const values = await device.getValues(['P67']);
    return String(values.P67 ?? 'unknown').replace(/[^0-9a-f]/gi, '').toLowerCase() || 'unknown';
  } catch {
    return 'unknown';
  }
}

/* ── static ────────────────────────────────────────────────────────────── */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function serveStatic(req, res, pathname) {
  const shared = pathname.startsWith('/ui/');
  const base = shared ? sharedRoot : webRoot;
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '').replace(/^ui\//, '');
  const target = normalize(join(base, relative));
  if (!target.startsWith(base + sep)) return send(res, 403, 'Not allowed.');
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error('not a file');
    const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      ETag: etag,
    });
    createReadStream(target).pipe(res);
  } catch {
    send(res, 404, 'Not found.');
  }
}

/* ── server ────────────────────────────────────────────────────────────── */

const instance = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (!isAllowedHost(req.headers.host)) {
    return json(res, 421, { ok: false, error: { message: 'Host not allowed. Set ALLOWED_HOSTS to serve this console on another name.', code: 'host_rejected' } });
  }
  try {
    if (url.pathname.startsWith('/provision/')) return await serveProvisioning(req, res, url);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    if (error instanceof DeviceError) return fail(res, error);
    return fail(res, error);
  }
});

instance.listen(server.port, server.host, () => {
  console.log(`${brand.product} console  http://${server.host}:${server.port}`);
  console.log(`  base      ${deviceConfig.scheme}://${deviceConfig.host}:${deviceConfig.port} (${deviceConfig.user})`);
  console.log(`  voice     ${voice.backends}${voice.registrar ? ` -> ${voice.registrar}:${voice.port}/${voice.transport}` : ' (no registrar)'}`);
  console.log(
    `  estate    ${estateClient.configured ? `${telno.url}, reads with ${estateAuthPath(telno)}${telno.heartbeat && telno.deviceToken ? ', check-in on' : ''}` : 'not linked'}`
  );
  const estateWarning = estateKeyWarning(telno);
  if (estateWarning) console.warn(`  estate    ${estateWarning}`);
});

// Keep the estate row alive on a timer, so the platform sees this base whether or
// not someone has the console open.
if (estateClient.configured && telno.heartbeat && telno.deviceToken) {
  const push = () => beat().catch(() => {});
  setTimeout(push, 6000).unref?.();
  setInterval(push, Math.max(60, Number(telno.heartbeatSec) || 300) * 1000).unref?.();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    instance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
