/**
 * Telno HT8022026 — console server.
 *
 * The browser never talks to the ATA: the handset serves a factory self-signed
 * certificate and has no CORS, so every call is proxied here and the credentials
 * stay in this process.
 */
import http from 'node:http';
import os from 'node:os';
import { readFile, stat } from 'node:fs/promises';
import { createReadStream, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';

import { brand, deviceConfig, deviceIdentity, hub, provisioning, root, server, state as stateConfig, telno, voice } from './config.mjs';
import { DeviceError, Ht802 } from './device.mjs';
import { estateAuthPath, estateKeyWarning, Telno } from '../../shared/telno/client.mjs';
import { PORTS, buildXml, describe, normalisePlan, valuesForPlan } from './provisioning.mjs';
import { evidenceSummary } from './evidence.mjs';
import { faxValues, loadDiscovered } from './fax.mjs';
import { probeRegistration } from './registrar.mjs';
import { identityVerdict, refuseUnlessIdentity } from '../../shared/identity.mjs';
import { redactToken } from '../../shared/provisioning/url.mjs';
import { isProbeFetch } from '../../shared/provisioning/fetch.mjs';
import { createFetchRecord } from '../../shared/provisioning/fetch-record.mjs';
import { createStateStore } from './state-store.mjs';

const device = new Ht802(deviceConfig);
// The one fact that proves the ATA pulled its file, kept across a console restart and
// a redeploy — the same record, in the same state directory, as the other two products.
const fetchRecord = createFetchRecord({ name: 'ht802-last-fetch', label: 'HT802' });
let lastFetch = fetchRecord.load();
// One estate client, shared with the other two consoles: read the row this device
// owns, and keep it alive when a device token is configured.
const estateClient = new Telno(telno);
const webRoot = resolve(root, 'web');
// The design system, shared with the T54W console so both products render from
// one stylesheet instead of two that drift apart.
const sharedRoot = resolve(root, '..', 'shared', 'ui');

/* ── small helpers ─────────────────────────────────────────────────────── */

/**
 * This machine's address on the handset's own subnet, for printing a URL an ATA
 * can actually reach. Falls back to the first non-loopback IPv4, then loopback.
 */
const lanAddress = () => {
  const subnet = String(deviceConfig.host).split('.').slice(0, 3).join('.');
  const candidates = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry?.family === 'IPv4' && !entry.internal) candidates.push(entry.address);
    }
  }
  return candidates.find((ip) => ip.startsWith(`${subnet}.`)) ?? candidates[0] ?? '127.0.0.1';
};

/** The origin a handset can reach this console's provisioning route on, if any. */
const lanBase = () => provisioning.publicUrl
  || `http://${!provisioning.lan.host || provisioning.lan.host === '0.0.0.0' ? lanAddress() : provisioning.lan.host}:${provisioning.lan.port}`;

const macHex = (value) => String(value ?? '').replace(/[^0-9a-f]/gi, '').toLowerCase();

/**
 * The provisioning string an operator types into a reset unit, and whether anything
 * off this machine can use it. This needs no device read: a unit that is down is
 * exactly when someone needs the URL, so the MAC comes from the environment when the
 * handset cannot answer.
 */
function provisionInfo(mac = '') {
  const hex = macHex(mac) || provisioning.deviceMac || '<mac>';
  const url = provisionUrlFor(mac);
  return {
    // The token rides in the path for this product: an HT802's Config Server Path
    // is a directory it appends `cfg<mac>.xml` to, so it has nowhere to put a
    // query string. `/provision/t/<token>/` is still a secret path, not a public one.
    //
    // It is masked here because this object is what both `/api/state` and `/api/plan`
    // hand to a browser, and this console is opened through the published hub. The
    // full URL is printed in the start-up banner, where the operator wiring a reset
    // unit is already looking, and the token itself is in PROVISION_TOKEN.
    url: redactToken(url),
    tokenRedacted: Boolean(url && provisioning.token),
    path: `/provision/${hex}.xml`,
    tokenRequired: Boolean(provisioning.token),
    canFetch: Boolean(url),
    lastFetch,
    // This unit fetches at boot; its automatic-upgrade switch is deliberately off, so
    // there is no timer to be overdue against. Null, not a made-up interval.
    repeatMinutes: null,
    repeatNote: 'boot only — the unit is not configured to check on a timer',
    hint: url ? '' : 'loopback only — set PROVISION_HOST and PROVISION_TOKEN',
  };
}

/**
 * The same URL with the token still in it.
 *
 * Only two places may see this string: the start-up banner and the explicit reveal
 * route below. `provisionInfo` masks it, because that object is what the pages get.
 */
function provisionUrlFor(mac = '') {
  const hex = macHex(mac) || provisioning.deviceMac || '<mac>';
  const base = provisioning.lan.host && provisioning.token ? lanBase() : '';
  return base ? `${base}/provision/t/${provisioning.token}/${hex}.xml` : '';
}

/**
 * Parameters that keep a stock HT802 provisioning itself.
 *
 * The numbers are this firmware's own, read from its Maintenance → Provisioning
 * form: `P237` Config Server Path, `P212` Upgrade Via (0 TFTP, 1 HTTP, 2 HTTPS),
 * `P145` allow DHCP option 66/160 to override the server, and `P1414` 3CX auto
 * provision (off — this estate has no 3CX).
 *
 * Only these are written. This unit's port 1 is a live fax line whose password
 * cannot be read back, so a file that rewrote the account would break it; a
 * provisioning file that maintains its own delivery is the part auto provision
 * actually needs. The automatic-upgrade switch is deliberately left alone: it also
 * drives a firmware download from P192, which is still the vendor's server.
 */
function provisioningValues() {
  // The same origin the URL is built from, so an apply cannot point P237 somewhere
  // other than the string the Provisioning page shows the operator.
  const base = String(provisioning.publicUrl || (provisioning.lan.host ? lanBase() : ''));
  if (!base || !provisioning.token) return {};
  const secure = /^https:/i.test(base);
  const directory = base.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return {
    P237: `${directory}/provision/t/${provisioning.token}`,
    P212: secure ? '2' : '1',
    P145: '0',
    P1414: '0',
  };
}

const send = (res, status, body, headers = {}) => {
  const payload = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/plain; charset=utf-8' : 'application/json; charset=utf-8',
    'Content-Length': payload.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...headers,
  });
  res.end(payload);
};

const ok = (res, body) => send(res, 200, { ok: true, ...body });
const fail = (res, error) => {
  const status = error?.status && error.status >= 400 && error.status < 600 ? error.status : 502;
  send(res, status, {
    ok: false,
    error: {
      message: error?.message ?? 'Unexpected error',
      code: error?.code ?? 'error',
      detail: error?.detail ?? '',
    },
  });
};

const readBody = (req) => new Promise((resolveBody, reject) => {
  const chunks = [];
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > 256 * 1024) {
      reject(new DeviceError('That request body is too large.', { status: 413, code: 'body' }));
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return resolveBody({});
    try {
      resolveBody(JSON.parse(text));
    } catch {
      reject(new DeviceError('That body is not valid JSON.', { status: 400, code: 'body' }));
    }
  });
  req.on('error', reject);
});

/* ── line plan ─────────────────────────────────────────────────────────── */

let planCache = { at: 0, value: null };

async function loadPlan() {
  if (Date.now() - planCache.at < 5000 && planCache.value) return planCache.value;
  let raw = null;
  let source = provisioning.file;
  try {
    raw = JSON.parse(await readFile(provisioning.file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      planCache = { at: Date.now(), value: { plan: { lines: [], problems: [{ field: 'file', message: error.message }] }, source, missing: false } };
      return planCache.value;
    }
    source = '';
  }
  const plan = normalisePlan(raw, {
    registrar: voice.registrar,
    port: voice.port,
    transport: voice.transport,
  });
  planCache = { at: Date.now(), value: { plan, source, missing: !raw } };
  return planCache.value;
}

/* ── device shape ──────────────────────────────────────────────────────── */

/** Parameters that identify the unit, read straight from the handset. */
const IDENTITY = {
  mac: 'P67',
  // The model the firmware calls itself. This is what stops an HT802 console from
  // reporting the DP750 base that shares this parameter map as if it were the ATA.
  model: 'P89',
  firmware: 'P45',
  firmwareAlt: 'P68',
  uptime: 'P199',
  ip: 'P121',
  ntp: 'P30',
  timezone: 'P64',
  dhcpHost: 'P146',
};

const PORT_FIELDS = ['enable', 'name', 'sip.server.1.address', 'outbound_proxy.1.address', 'voicemail.number'];

// A port is an `account.N`; it holds the credentials and points at a profile through
// `sip.profile_id`. The profile holds the server, proxy and voicemail number. So the
// account's own server field does not exist — reading `profile.N.*` by port number
// shows the wrong profile whenever an account points somewhere other than its twin.
const ACCOUNT_FIELDS = ['sip.user_id', 'sip.subscriber.user_id', 'sip.subscriber.name', 'sip.profile_id', 'enable'];
const PROFILE_FIELDS = ['name', 'sip.server.1.address', 'outbound_proxy.1.address', 'voicemail.number'];

/** Status codes reported by the firmware per account: 1 registered, anything else not. */
const REGISTRATION_STATUS = { 1: 'P4921', 2: 'P4922' };

async function readIdentity() {
  const wanted = Object.values(IDENTITY);
  const first = await device.getValues(wanted);
  // A device that has just been evicted by another administrator answers
  // `success` with empty values rather than an error. Every unit has a MAC, so
  // that is the tell; take a fresh session and read once more.
  if (!first[IDENTITY.mac]) {
    device.session = null;
    await device.login();
    return device.getValues(wanted);
  }
  return first;
}

/** What the unit at DEVICE_HOST is, judged against what this console fronts. */
const verdictFor = (values) => identityVerdict({
  product: brand.product,
  expectedModel: deviceIdentity.model,
  expectedMac: deviceIdentity.mac,
  model: String(values?.[IDENTITY.model] ?? ''),
  mac: String(values?.[IDENTITY.mac] ?? ''),
});

/**
 * Refuse to write to a unit that is not this product. A status dot on the wrong box
 * is a bad afternoon; an extension and its password on the wrong box is a fault on
 * the voice side that nobody can see from here.
 */
async function assertIdentity() {
  let values;
  try {
    values = await readIdentity();
  } catch (error) {
    if (error.code !== 'legacy') throw error;
    // The HT802 build has no values API, so its identity comes off its own pages,
    // exactly as the status snapshot reads it. Without this a rename on a healthy
    // unit was refused as "legacy" before the port was ever read.
    const legacy = await device.legacySnapshot();
    values = {
      [IDENTITY.model]: legacy.model,
      [IDENTITY.mac]: legacy.mac || provisioning.deviceMac,
      [IDENTITY.firmware]: legacy.firmware,
      [IDENTITY.ip]: deviceConfig.host,
    };
  }
  const verdict = verdictFor(values);
  refuseUnlessIdentity(verdict, DeviceError, brand.product);
  return verdict;
}

async function readState() {
  // Two web layers answer on this firmware family: the DP750-style values API, and
  // the HT802's own configuration pages. A unit of the second kind is not broken —
  // it just has to be read the way its own web interface reads it, or this console
  // reports a healthy ATA as "unreachable".
  let identity;
  let legacy = null;
  try {
    identity = await readIdentity();
  } catch (error) {
    if (error.code !== 'legacy') throw error;
    legacy = await device.legacySnapshot();
    identity = {
      [IDENTITY.model]: legacy.model,
      // This firmware's pages do not print the MAC. The console still knows which
      // unit it provisions — that is the name of its own provisioning file — and the
      // platform's row is keyed on that same MAC, so a silent page is no reason to
      // report the box as an unknown device.
      [IDENTITY.mac]: legacy.mac || provisioning.deviceMac,
      [IDENTITY.firmware]: legacy.firmware,
      [IDENTITY.ip]: deviceConfig.host,
    };
  }
  const verdict = verdictFor(identity);
  let ports = {};
  let accounts = {};
  let registrations = {};
  if (!legacy) {
    const symbolic = {};
    for (const port of [1, 2]) {
      for (const field of PORT_FIELDS) symbolic[`profile.${port}.${field}`] = null;
    }
    ports = await device.getValues(Object.keys(symbolic));
    // The account side: credentials and the pointer at a profile.
    const accountNames = [];
    for (const port of [1, 2]) for (const field of ACCOUNT_FIELDS) accountNames.push(`account.${port}.${field}`);
    accounts = await device.getValues(accountNames);
    registrations = await device.getValues(Object.values(REGISTRATION_STATUS));
  }

  const status = await device.deviceStatus().catch(() => ({}));
  const tls = device.certificate;

  // This firmware publishes no registration status on any page, so the switch is
  // asked instead: a port is up when its SIP user is registered on the platform,
  // which is the same answer every other screen shows. With no platform link the
  // value stays null and the page says "not reported" — an unknown port is not a
  // dead port, and drawing it as one is what made a working fax line read 0 of 2.
  if (legacy) {
    let live = { live: false, byExtension: new Map() };
    try {
      live = await estateClient.lines();
    } catch {
      /* the platform is optional; unknown stays unknown */
    }
    for (const entry of legacy.ports) {
      const user = String(entry.sipUser || '').trim();
      const verdict = user ? live.byExtension.get(user) : undefined;
      entry.registered = live.live && verdict !== undefined && verdict !== null ? Boolean(verdict) : null;
    }
  }

  return {
    device: {
      host: deviceConfig.host,
      reachable: true,
      mac: identity[IDENTITY.mac] || '',
      model: identity[IDENTITY.model] || '',
      // Whether this is the product this console fronts. `ok: false` is a mismatch
      // the console refuses to write through and the hub shows as not reachable.
      identity: verdict,
      firmware: identity[IDENTITY.firmware] || identity[IDENTITY.firmwareAlt] || '',
      ip: identity[IDENTITY.ip] || deviceConfig.host,
      hostname: identity[IDENTITY.dhcpHost] || '',
      uptime: identity[IDENTITY.uptime] || '',
      ntp: identity[IDENTITY.ntp] || '',
      timezone: identity[IDENTITY.timezone] || '',
      core: status.core ?? '',
      subscription: status.subscription_open ?? '',
      tls: tls
        ? {
            subject: tls.subject?.CN ?? '',
            issuer: tls.subject?.O ?? '',
            validTo: tls.validTo,
            fingerprint256: tls.fingerprint256,
            selfSigned: true,
          }
        : null,
    },
    // This firmware publishes no registration status on its status page, so a port
    // read this way says `null` (not reported) rather than guessing "registered".
    ports: legacy ? legacy.ports.map((entry) => ({
      port: entry.port,
      enable: '',
      name: entry.name,
      sipUser: entry.sipUser,
      authId: entry.authId,
      display: '',
      profile: entry.port,
      profileId: '',
      server: entry.server,
      proxy: entry.proxy,
      voicemail: '',
      registered: entry.registered === undefined ? null : entry.registered,
      statusCode: '',
    })) : [1, 2].map((port) => {
      // Resolve the profile this account actually uses, not the one with its number.
      const profileId = accounts[`account.${port}.sip.profile_id`] ?? '';
      const profileNo = profileId === '' ? port : Number(profileId) + 1;
      const statusCode = registrations[REGISTRATION_STATUS[port]] ?? '';
      return {
        port,
        enable: accounts[`account.${port}.enable`] ?? '',
        name: ports[`profile.${profileNo}.name`] ?? '',
        sipUser: accounts[`account.${port}.sip.user_id`] ?? '',
        authId: accounts[`account.${port}.sip.subscriber.user_id`] ?? '',
        display: accounts[`account.${port}.sip.subscriber.name`] ?? '',
        profile: profileNo,
        profileId,
        server: ports[`profile.${profileNo}.sip.server.1.address`] ?? '',
        proxy: ports[`profile.${profileNo}.outbound_proxy.1.address`] ?? '',
        voicemail: ports[`profile.${profileNo}.voicemail.number`] ?? '',
        registered: statusCode === '1',
        statusCode,
      };
    }),
    voice: {
      backends: voice.backends,
      registrar: voice.registrar,
      port: voice.port,
      transport: voice.transport,
      usesCantus: voice.usesCantus,
      cantus: {
        relay: voice.cantusRelay,
        node: voice.cantusNode,
        gateway: voice.cantusGateway,
      },
    },
    brand,
    hub: { url: hub.url },
    // The platform's row for this box: site, extension, status, last contact.
    // `summary` never throws, so an unreachable platform is a state here rather
    // than a console that cannot report its own ATA.
    estate: await estateClient.summary(identity[IDENTITY.mac], { ip: identity[IDENTITY.ip] || deviceConfig.host }),
    provisioning: provisionInfo(identity[IDENTITY.mac]),
    at: new Date().toISOString(),
  };
}

/**
 * The state report a console sends when it could not read the unit at all.
 *
 * Kept in one place because a failed background refresh and a failed request have
 * to say exactly the same thing — two spellings of "unreachable" on one page is
 * how an operator ends up debugging the status board instead of the ATA.
 */
function unreachableState(error) {
  return {
    device: { host: deviceConfig.host, reachable: false, error: error.message },
    ports: [],
    voice: { backends: voice.backends, registrar: voice.registrar, usesCantus: voice.usesCantus },
    // The URL is most useful precisely when the handset cannot be read.
    provisioning: provisionInfo(),
    brand,
    estate: {
      configured: telno.configured,
      url: telno.url,
      linked: false,
      device: null,
      // Unread, not unlinked: the device could not be read, so this console
      // has no MAC to look up and says so instead of guessing.
      error: null,
      heartbeat: estateClient.lastHeartbeat,
    },
    at: new Date().toISOString(),
  };
}

/**
 * The state the page draws, with a slow unit's read kept off the request path.
 *
 * A cold read of this ATA's configuration pages takes longer than the family page
 * is willing to wait, so a blocking `/api/state` made a healthy unit flap between
 * "online" and "no answer" every time the page cache expired. The console now
 * answers with the last state it read and refreshes it in the background; only a
 * console with nothing cached waits, and only for `STATE_WAIT_MS`.
 */
const stateCache = { at: 0, value: null };
let stateRead = null;
const stateStore = createStateStore();

// The first poll after a restart: answer it from the last state this console read,
// while the warm read that follows replaces it. `at: 0` makes the restored state stale
// on purpose, so the next snapshot starts a real read and still returns at once
// instead of making the page wait for the ATA's slow pages.
const restored = stateStore.load();
if (restored) stateCache.value = restored.state;

function startStateRead() {
  if (stateRead) return stateRead;
  stateRead = readState()
    .then((value) => {
      stateCache.at = Date.now();
      stateCache.value = value;
      // Written down only when it is a real read, so a restart cannot resurrect an
      // unreachable state as if it were the unit's own answer.
      stateStore.save(value);
      return value;
    })
    .catch((error) => {
      // A refresh that fails is itself the answer: a unit that stopped answering
      // must not keep rendering its last good state as if it were live. Written
      // here so the next poll tells the truth instead of waiting for a timeout.
      stateCache.at = Date.now();
      stateCache.value = unreachableState(error);
      throw error;
    })
    .finally(() => {
      stateRead = null;
    });
  return stateRead;
}

const STILL_READING = Symbol('still reading');

async function snapshot({ waitMs = stateConfig.waitMs } = {}) {
  if (stateCache.value && Date.now() - stateCache.at < stateConfig.reuseMs) {
    return { ...stateCache.value, cached: true };
  }

  const read = startStateRead();
  if (stateCache.value) {
    // Answer now; the read lands in the cache for the next poll.
    read.catch(() => {});
    return { ...stateCache.value, cached: true };
  }

  // Nothing cached yet: wait within the caller's patience, then say the read is
  // still running instead of holding the request open past the hub's budget.
  let timer;
  const patience = new Promise((resolve) => {
    timer = setTimeout(() => resolve(STILL_READING), waitMs);
  });
  try {
    const result = await Promise.race([read, patience]);
    if (result !== STILL_READING) return result;
    read.catch(() => {});
    throw new DeviceError('The device is still being read; this console has no state to show yet.', { code: 'reading', status: 503 });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Push this console's check-in, with the identity it read from the device — not
 * what an operator typed. A failed read still checks in: the row is about the
 * console reaching the platform, and a stale IP is worse than none.
 */
async function beat() {
  if (!estateClient.configured) {
    return { ok: false, skipped: true, reason: 'TELNO_URL and TELNO_API_KEY are not set' };
  }
  let ip = deviceConfig.host;
  let firmware = '';
  try {
    const values = await device.getValues(Object.values(IDENTITY));
    ip = values[IDENTITY.ip] || ip;
    firmware = values[IDENTITY.firmware] || values[IDENTITY.firmwareAlt] || '';
  } catch {
    /* the check-in is still worth sending */
  }
  return estateClient.heartbeat({ ip, firmware });
}

/* ── API ───────────────────────────────────────────────────────────────── */

async function handleApi(req, res, url) {
  const path = url.pathname;

  // Liveness only: no device I/O, so a status board can ask every console this
  // cheap question without queueing behind a slow read of the hardware.
  if (path === '/api/health' && req.method === 'GET') {
    return ok(res, { at: new Date().toISOString(), uptimeSec: Math.round(process.uptime()), brand });
  }

  if (path === '/api/state' && req.method === 'GET') {
    try {
      return ok(res, { state: await snapshot() });
    } catch (error) {
      return ok(res, { state: unreachableState(error) });
    }
  }

  if (path === '/api/telno/heartbeat' && req.method === 'POST') {
    return ok(res, await beat());
  }

  if (path === '/api/plan' && req.method === 'GET') {
    const { plan, source, missing } = await loadPlan();
    const mac = provisioning.deviceMac || (await macForPath());
    const where = provisionInfo(mac);
    return ok(res, {
      plan: describe(plan),
      problems: plan.problems,
      disabled: plan.disabled ?? [],
      source,
      missing,
      xmlPath: where.path,
      // Where a handset can actually fetch the file. Empty means loopback only:
      // nothing off this machine can read it, which is what the LAN listener is for.
      lanUrl: where.url,
      tokenRequired: where.tokenRequired,
      tokenRedacted: where.tokenRedacted,
      lastFetch,
      // Straight from the one ledger, so the preview cannot claim more than the file
      // served to the handset does.
      verified: evidenceSummary(),
      fax: (() => {
        const discovered = loadDiscovered();
        return {
          fields: discovered.fields.length,
          source: discovered.source,
          missing: discovered.missing,
          error: discovered.error,
        };
      })(),
    });
  }

  // The one route that returns the real token, on purpose and only on a deliberate
  // POST from the console's own page. The page is loopback-only and opened through
  // the hub's password; the LAN provisioning socket serves `/provision/` and nothing
  // else, so this route is not reachable from it. No-store, and never logged: the
  // value exists to be copied into a reset ATA, not to sit in a page or a log line.
  if (path === '/api/provision/reveal' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return send(res, 400, { ok: false, error: { message: 'Revealing the provisioning URL needs `{"confirm": true}`.', code: 'confirm' } });
    }
    const url = provisionUrlFor(provisioning.deviceMac || (await macForPath()));
    if (!url) {
      return send(res, 409, {
        ok: false,
        error: { message: 'This console has no URL an ATA can reach: set PROVISION_HOST and PROVISION_TOKEN.', code: 'no_url' },
      });
    }
    return send(res, 200, { ok: true, url, expiresInSec: 30 }, { 'Cache-Control': 'no-store' });
  }

  // The console's own preview of the file. It goes through here rather than the
  // provisioning route so the browser never needs the token that guards what the
  // handset fetches.
  if (path === '/api/provision.xml' && req.method === 'GET') {
    const { plan } = await loadPlan();
    const mac = provisioning.deviceMac || (await macForPath());
    if (!/^[0-9a-f]{12}$/i.test(mac)) {
      return send(res, 409, {
        ok: false,
        error: { message: 'The handset MAC is not known yet; read the handset or set PROVISION_DEVICE_MAC.', code: 'no_mac' },
      });
    }
    return send(res, 200, buildXml(plan, { mac, product: brand.product, extra: provisioningValues() }), {
      'Content-Type': 'application/xml; charset=utf-8',
    });
  }

  if (path === '/api/apply' && req.method === 'POST') {
    await assertIdentity();
    const { plan } = await loadPlan();
    const blocking = plan.problems.filter((p) => p.severity !== 'skip');
    if (blocking.length) {
      return send(res, 409, { ok: false, error: { message: 'The line plan has problems; nothing was written.', code: 'plan', problems: blocking } });
    }
    const { values: planned, applied } = valuesForPlan(plan);
    // Fax parameters come from the unit's own discovery file, not from a guess.
    const fax = faxValues(plan);
    Object.assign(planned, fax.values);
    // Delivery is not part of the line plan: P237 is where this console's file is
    // fetched from, and P212/P145/P1414 are the switches that let that happen. They
    // ride on an apply so rotating the token is one operator action, not a manual
    // write through the ATA's own web form.
    const delivery = provisioningValues();
    const deliveryNames = Object.keys(delivery);
    if (!plan.lines.length && !(plan.disabled?.length) && !deliveryNames.length) {
      return send(res, 409, { ok: false, error: { message: 'The line plan is empty; nothing was written.', code: 'plan' } });
    }

    let result = { changed: [] };
    if (Object.keys(planned).length) {
      result = await device.setValues(planned);
    }
    if (deliveryNames.length) {
      if (device.valuesUnsupported) {
        // This firmware keeps P237 and its switches on its own configuration page;
        // the same partial post that leaves the neighbours alone.
        await device.legacyUpdate('/cgi-bin/config', delivery);
      } else {
        await device.setValues(delivery);
      }
      result = { changed: [...new Set([...(result.changed ?? []), ...deliveryNames])] };
    }

    // Read back what the handset actually holds, so "applied" is observed, not assumed.
    const values = { ...planned, ...delivery };
    const check = device.valuesUnsupported && deliveryNames.length
      ? await device.legacyFields('/cgi-bin/config', deliveryNames)
      : await device.getValues(Object.keys(values));
    const observed = Object.entries(values).map(([pvalue, wanted]) => {
      const read = check[pvalue] ?? '';
      const secret = read.startsWith('*');
      return {
        pvalue,
        matches: secret ? read.length > 0 : read === wanted,
        secret,
        read: secret ? '••••••' : read,
      };
    });

    return ok(res, { written: result.changed, applied, observed, fax: { applied: fax.applied, notes: fax.notes } });
  }

  if (path === '/api/diagnose/registration' && req.method === 'POST') {
    const body = await readBody(req);
    const wanted = Number(body.port);
    if (![1, 2].includes(wanted)) {
      return send(res, 400, { ok: false, error: { message: 'Name the port to test: {"port": 1} or {"port": 2}.', code: 'port' } });
    }
    const { plan } = await loadPlan();
    const line = plan.lines.find((candidate) => candidate.port === wanted);
    if (!line) {
      return send(res, 404, { ok: false, error: { message: `The plan has no line for port ${wanted}.`, code: 'no_line' } });
    }
    // Test what the handset holds, not what the plan wants, whenever the plan's copy
    // is unavailable — but prefer the plan, which is what an apply would push.
    const result = await probeRegistration({
      user: line.user,
      authId: line.authId,
      password: line.password,
      server: line.server,
      port: line.sipPort,
      transport: line.transport,
    });
    return ok(res, { port: wanted, label: line.label, result });
  }

  if (path === '/api/ports' && req.method === 'POST') {
    return addPort(res, await readBody(req));
  }

  const removePortRoute = path.match(/^\/api\/ports\/(\d+)\/remove$/);
  if (removePortRoute && req.method === 'POST') {
    return removePort(res, Number(removePortRoute[1]));
  }

  const portRoute = path.match(/^\/api\/ports\/(\d+)$/);
  if (portRoute && req.method === 'POST') {
    return renamePort(res, Number(portRoute[1]), await readBody(req));
  }

  if (path === '/api/reboot' && req.method === 'POST') {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return send(res, 400, { ok: false, error: { message: 'Rebooting the handset needs `{"confirm": true}`.', code: 'confirm' } });
    }
    await assertIdentity();
    const result = await device.setValues({ P2: undefined }).then(() => device.deviceStatus());
    return ok(res, { rebooted: true, status: result });
  }

  return send(res, 404, { ok: false, error: { message: `No such API route: ${path}`, code: 'not_found' } });
}

/* ── names and caller IDs ──────────────────────────────────────────────── */

/** A name is shown as written; newlines and angle brackets are not part of a name. */
function cleanName(value, field) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (text.length > 64) throw new DeviceError(`${field} is limited to 64 characters.`, { code: 'bad_request', status: 400 });
  if (/["<>]/.test(text)) throw new DeviceError(`${field} cannot contain quotes or angle brackets.`, { code: 'bad_request', status: 400 });
  return text;
}

/** A SIP user ID is dialled and matched as written, so it cannot contain spaces. */
function cleanId(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new DeviceError(`${field} cannot be empty.`, { code: 'bad_request', status: 400 });
  if (text.length > 64) throw new DeviceError(`${field} is limited to 64 characters.`, { code: 'bad_request', status: 400 });
  if (/[\s"<>]/.test(text)) throw new DeviceError(`${field} cannot contain spaces, quotes or angle brackets.`, { code: 'bad_request', status: 400 });
  return text;
}

/**
 * The pvalues one port's name and caller ID live on — this ATA's own numbers, read
 * from its two FXS pages, not the DP750 base's account family.
 */
const NAME_PARAMS = (port) => ({
  userId: port === 1 ? 'P35' : 'P735',
  authId: port === 1 ? 'P36' : 'P736',
  displayName: port === 1 ? 'P3' : 'P703',
});

/**
 * Rename one port: the caller ID (SIP user), the authenticate ID and the name the
 * handset shows. Written to the device, read straight back, and carried into the
 * line plan in the same step so the two cannot disagree.
 *
 * Safe on a line that is in service, which on this unit is the fax on port 1:
 *   - the password parameter is never written (it cannot even be read back here);
 *   - the authenticate ID is only rewritten when it actually changes, so editing a
 *     display name cannot silently replace a credential the plan never carried;
 *   - a port that already holds a SIP server needs `confirmLivePort: true`, because
 *     changing a live caller ID can deregister the line until the next fetch.
 */
async function renamePort(res, port, body) {
  if (!PORTS.includes(port)) {
    return send(res, 404, { ok: false, error: { message: `An HT802 has ${PORTS.length} ports; ${port} is not one of them.`, code: 'port' } });
  }

  const userId = cleanId(body.userId ?? body.user, 'The caller ID (SIP user)');
  const displayName = cleanName(body.displayName ?? body.name, 'The display name');
  // The label is the console's own name for the line — it is written in the plan
  // and never on the handset, so it is a separate field from the display name.
  const label = cleanName(body.label, 'The label') || displayName;

  await assertIdentity();
  const params = NAME_PARAMS(port);
  const serverParam = port === 1 ? 'P47' : 'P747';
  const page = port === 1 ? '/cgi-bin/config_a1' : '/cgi-bin/config_a2';
  // The live HT802 does not serve the DP750-style values API; its settings live on
  // its own port pages. Same names either way (`P35`, `P47`, ...), so one reader
  // covers both web layers and the console writes with whichever the unit has.
  const read = async (names) => {
    if (device.valuesUnsupported) return device.legacyPortFields(port, names);
    try {
      return await device.getValues(names);
    } catch (error) {
      if (error?.code !== 'legacy') throw error;
      return device.legacyPortFields(port, names);
    }
  };
  // What the port holds now, so "nothing changed" is a read and not an assumption.
  const current = await read([params.userId, params.authId, params.displayName, serverParam]);
  const held = {
    userId: String(current[params.userId] ?? ''),
    authId: String(current[params.authId] ?? ''),
    displayName: String(current[params.displayName] ?? ''),
    server: String(current[serverParam] ?? ''),
  };

  const changesLine = userId !== held.userId || displayName !== held.displayName;
  if (held.server && changesLine && body.confirmLivePort !== true) {
    return send(res, 409, {
      ok: false,
      error: {
        message: `Port ${port} is in service on ${held.server}. Changing its caller ID or display name can deregister that line until its next fetch; send {"confirmLivePort": true} to write it.`,
        code: 'confirm_live',
        live: { port, server: held.server, name: held.displayName, userId: held.userId },
      },
    });
  }

  // An explicitly supplied auth ID wins; otherwise it follows the caller ID only when
  // that changed. Equal to what the port already holds means "leave it alone".
  const authId = body.authId === undefined || body.authId === ''
    ? (userId === held.userId ? held.authId : userId)
    : cleanId(body.authId, 'The authenticate ID');

  const values = { [params.userId]: userId, [params.displayName]: displayName };
  if (authId !== held.authId) values[params.authId] = authId;

  if (device.valuesUnsupported) {
    await device.legacyUpdate(page, values);
  } else {
    try {
      await device.setValues(values);
    } catch (error) {
      if (error?.code !== 'legacy') throw error;
      await device.legacyUpdate(page, values);
    }
  }
  const check = await read(Object.keys(values));
  const observed = Object.entries(values).map(([pvalue, wanted]) => {
    const read = String(check[pvalue] ?? '');
    const secret = pvalue === params.authId && read.startsWith('*');
    return { pvalue, matches: secret ? read.length > 0 : read === wanted, secret, read: secret ? '••••••' : read };
  });
  const failed = observed.filter((entry) => !entry.matches);
  const planUpdated = updatePlanLine(port, { user: userId, authId, label });

  return ok(res, {
    port,
    observed,
    failed,
    planUpdated,
    saved: { label, displayName, userId, authId },
    // Named rather than implied: the fax line's secret is the one field this route
    // must never touch, and the caller can see that it did not.
    untouched: ['sipPassword'],
  });
}

/** Keep lines.json in step with a rename, when there is a line for that port. */
function updatePlanLine(port, { user, authId, label }) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(provisioning.file, 'utf8'));
  } catch {
    return false; // no plan on disk: the device is still the source of truth
  }
  if (!Array.isArray(raw?.lines)) return false;
  const entry = raw.lines.find((candidate, index) => Number(candidate.port ?? index + 1) === port);
  if (!entry) return false;
  entry.user = user;
  entry.authId = authId;
  entry.label = label;
  // Editing a removed port is putting it back, so the removal marker goes with it.
  if (Array.isArray(raw.disabledPorts)) {
    raw.disabledPorts = raw.disabledPorts.map(Number).filter((candidate) => candidate !== port);
  }
  writeFileSync(provisioning.file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  planCache = { at: 0, value: null };
  return true;
}

/* ── adding and removing a port in the plan ────────────────────────────── */

/**
 * These routes change the plan, never the handset. The Product already separates
 * the plan from what the ATA holds and `Apply to handset` is the one action that
 * crosses between them; an add or remove that wrote the device would make the
 * screen's own distinction untrue.
 */

function readRawPlan() {
  try {
    const raw = JSON.parse(readFileSync(provisioning.file, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw new DeviceError(`The plan file cannot be read: ${error.message}`, { code: 'plan_unreadable', status: 500 });
  }
}

function writeRawPlan(raw) {
  if (Array.isArray(raw.lines)) {
    raw.lines = raw.lines.slice().sort((a, b) => Number(a.port) - Number(b.port));
  }
  writeFileSync(provisioning.file, `${JSON.stringify(raw, null, 2)}\n`, 'utf8');
  planCache = { at: 0, value: null };
}

/** Read one port's name and server through whichever web layer this unit has. */
async function readPortIdentity(port) {
  const names = port === 1 ? ['P35', 'P47'] : ['P735', 'P747'];
  if (device.valuesUnsupported) return device.legacyPortFields(port, names);
  try {
    return await device.getValues(names);
  } catch (error) {
    if (error?.code !== 'legacy') throw error;
    return device.legacyPortFields(port, names);
  }
}

async function addPort(res, body) {
  const userId = cleanId(body.userId ?? body.user, 'The caller ID (SIP user)');
  const authId = body.authId === undefined || body.authId === '' ? userId : cleanId(body.authId, 'The authenticate ID');
  const label = cleanName(body.label, 'The label') || userId;
  const server = cleanName(body.server ?? voice.registrar, 'The SIP server');
  const proxy = cleanName(body.proxy ?? '', 'The outbound proxy');
  const voicemail = cleanName(body.voicemail ?? '*97', 'The voicemail number');
  const password = String(body.password ?? '');
  if (password.length < 4 || password.length > 64 || /[\r\n]/.test(password)) {
    return send(res, 400, { ok: false, error: { message: 'A SIP password must be 4–64 characters on one line.', code: 'bad_request' } });
  }
  if (!server) {
    return send(res, 400, { ok: false, error: { message: 'A SIP server is required: set SIP_REGISTRAR or send one with the line.', code: 'bad_request' } });
  }
  if (/\s/.test(server) || /\s/.test(proxy)) {
    return send(res, 400, { ok: false, error: { message: 'A SIP server or proxy cannot contain spaces.', code: 'bad_request' } });
  }

  const { plan } = await loadPlan();
  const planned = new Set(plan.lines.map((line) => line.port));
  const disabled = new Set(plan.disabled ?? []);

  // A port the plan has never seen can still hold a live account on the ATA. Add is
  // the one moment to notice that, before the plan is allowed to overwrite it — so a
  // handset that cannot be read must stop the add rather than look empty.
  await assertIdentity();
  const inBase = new Set();
  for (const port of PORTS) {
    const values = await readPortIdentity(port);
    const userParam = port === 1 ? 'P35' : 'P735';
    const serverParam = port === 1 ? 'P47' : 'P747';
    if (String(values[userParam] ?? '').trim() || String(values[serverParam] ?? '').trim()) inBase.add(port);
  }

  const requested = body.port === undefined || body.port === '' ? null : Number(body.port);
  if (requested !== null && !PORTS.includes(requested)) {
    return send(res, 404, { ok: false, error: { message: `An HT802 has ${PORTS.length} ports; ${requested} is not one of them.`, code: 'port' } });
  }

  let port = requested;
  if (port !== null) {
    if (planned.has(port)) {
      return send(res, 409, { ok: false, error: { message: `Port ${port} is already in the plan.`, code: 'line_exists' } });
    }
    if (inBase.has(port) && !disabled.has(port)) {
      return send(res, 409, {
        ok: false,
        error: {
          message: `Port ${port} already holds an account on the handset that this plan has never seen. Remove it first if you mean to replace it.`,
          code: 'line_in_use',
        },
      });
    }
  } else {
    port = PORTS.find((candidate) => !planned.has(candidate) && (!inBase.has(candidate) || disabled.has(candidate))) ?? null;
    if (port === null) {
      return send(res, 409, {
        ok: false,
        error: { message: 'Both ports already hold a line, in the plan or on the handset. Remove one first.', code: 'no_free_line' },
      });
    }
  }

  const raw = readRawPlan();
  if (!Array.isArray(raw.lines)) raw.lines = [];
  raw.lines = raw.lines.filter((entry, index) => Number(entry.port ?? index + 1) !== port);
  raw.lines.push({
    port,
    label,
    user: userId,
    authId,
    password,
    server,
    proxy,
    voicemail,
    transport: voice.transport,
    sipPort: voice.port,
  });
  if (Array.isArray(raw.disabledPorts)) {
    raw.disabledPorts = raw.disabledPorts.map(Number).filter((candidate) => candidate !== port);
  }
  writeRawPlan(raw);

  return ok(res, {
    port,
    added: true,
    appliedToDevice: false,
    note: `Port ${port} is in the plan. Apply to handset writes it to the ATA.`,
  });
}

async function removePort(res, port) {
  if (!PORTS.includes(port)) {
    return send(res, 404, { ok: false, error: { message: `An HT802 has ${PORTS.length} ports; ${port} is not one of them.`, code: 'port' } });
  }

  const raw = readRawPlan();
  if (!Array.isArray(raw.lines)) raw.lines = [];
  const before = raw.lines.length;
  raw.lines = raw.lines.filter((entry, index) => Number(entry.port ?? index + 1) !== port);
  const disabled = new Set((Array.isArray(raw.disabledPorts) ? raw.disabledPorts : []).map(Number));
  disabled.add(port);
  raw.disabledPorts = [...disabled].filter((candidate) => PORTS.includes(candidate)).sort((a, b) => a - b);
  writeRawPlan(raw);

  return ok(res, {
    port,
    removedFromPlan: raw.lines.length !== before,
    disabled: true,
    appliedToDevice: false,
    note: `Port ${port} is marked removed. Apply to handset writes its enable parameter as 0; no credential is written.`,
  });
}

/* ── provisioning file ──────────────────────────────────────────────────── */

async function macForPath() {
  try {
    const values = await device.getValues(['P67']);
    return String(values.P67 || 'unknown').replace(/[:.-]/g, '').toLowerCase();
  } catch {
    return 'unknown';
  }
}

/**
 * The MAC a provisioning request is for.
 *
 * Three shapes reach this route: ours (`<mac>.xml`), the shape a stock HT802 asks
 * for (`cfg<mac>.xml`), and the generic `cfg.xml` it falls back to when its server
 * path carries no MAC. `undefined` means the path named something that is not a
 * MAC; `null` means "this unit's own MAC", resolved by the caller.
 */
function macFromProvisionPath(pathname) {
  let bare;
  try {
    bare = decodeURIComponent(pathname.slice('/provision/'.length));
  } catch {
    return undefined;
  }
  bare = bare.replace(/\.xml$/i, '').toLowerCase();
  if (bare === 'cfg') return null;
  const hex = bare.replace(/^cfg/, '');
  return /^[0-9a-f]{12}$/.test(hex) ? hex : undefined;
}

async function serveProvisioning(req, res, url) {
  // A Grandstream ATA is configured with a directory, and appends `cfg<mac>.xml`
  // to it — there is no query string in that URL. So the token is also accepted as
  // a path segment: /provision/t/<token>/<file>. Same secret, a place the unit can
  // actually put it.
  const pathToken = (url.pathname.match(/^\/provision\/t\/([^/]+)\//) ?? [])[1] ?? '';
  if (provisioning.token) {
    const supplied = url.searchParams.get('t')
      ?? req.headers['x-provision-token']
      ?? (pathToken ? decodeURIComponent(pathToken) : '');
    if (supplied !== provisioning.token) {
      return send(res, 401, 'Provisioning token required.', { 'Content-Type': 'text/plain; charset=utf-8' });
    }
  }
  const requested = macFromProvisionPath(url.pathname.replace(/^\/provision\/t\/[^/]+/, '/provision'));
  if (requested === undefined) {
    return send(res, 404, 'A provisioning file is addressed by the handset MAC.', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  // `cfg.xml` names no MAC: answer with this unit's own, from the environment when
  // the handset cannot be read — a factory-reset unit answers nothing yet.
  let mac = requested;
  if (!mac) mac = provisioning.deviceMac || (await macForPath());
  if (!/^[0-9a-f]{12}$/i.test(mac)) {
    return send(res, 404, 'This console does not know the handset MAC; name it in the path or set PROVISION_DEVICE_MAC.', { 'Content-Type': 'text/plain; charset=utf-8' });
  }
  const { plan } = await loadPlan();
  // A half-mapped plan would half-configure the handset, so say so instead of serving it.
  if (plan.problems.some((p) => p.severity !== 'skip')) {
    return send(res, 409, {
      ok: false,
      error: {
        message: 'This plan is incomplete; the handset was not given a configuration file.',
        code: 'plan',
        problems: plan.problems,
      },
    });
  }
  const xml = buildXml(plan, {
    mac,
    product: brand.product,
    extra: { ...faxValues(plan).values, ...provisioningValues() },
  });
  // The one record that proves a unit pulled its file rather than merely being told
  // there is one; same line and same record the other two consoles keep. The health
  // timer's probe is served and logged, but not recorded: it would overwrite the
  // unit's own fetch with this machine's address.
  const remote = req.socket?.remoteAddress ?? '';
  const agent = String(req.headers['user-agent'] ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200);
  const probe = isProbeFetch(req);
  console.log(`[provision] ${mac.toUpperCase()} ${probe ? 'probe' : 'fetched'} by ${remote || 'unknown'} ua=${agent || '-'}`);
  if (!probe) {
    lastFetch = { mac: mac.toUpperCase(), at: new Date().toISOString(), remote };
    fetchRecord.save(lastFetch);
  }
  return send(res, 200, xml, { 'Content-Type': 'application/xml; charset=utf-8' });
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

const instance = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (!isAllowedHost(req.headers.host)) {
    return send(res, 421, { ok: false, error: { message: 'Host not allowed. Set ALLOWED_HOSTS to serve this console on another name.', code: 'host_rejected' } });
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
  console.log(`  handset   ${deviceConfig.scheme}://${deviceConfig.host}:${deviceConfig.port} (${deviceConfig.user})`);
  console.log(`  voice     ${voice.backends}${voice.registrar ? ` -> ${voice.registrar}:${voice.port}/${voice.transport}` : ' (no registrar)'}`);
  console.log(
    `  estate    ${estateClient.configured ? `${telno.url}, reads with ${estateAuthPath(telno)}${telno.heartbeat && telno.deviceToken ? ', check-in on' : ''}` : 'not linked'}`
  );
  const estateWarning = estateKeyWarning(telno);
  if (estateWarning) console.warn(`  estate    ${estateWarning}`);
  // Warm the page cache now, not when the first poll arrives. The family page gives
  // a console 8 s and polls every 10 s; this unit's cold read is longer than that,
  // so a restart used to hand the first poll "still being read" even though the
  // hardware was fine. Starting the read here means it is already in flight (or
  // finished) by the time anyone looks, and no request waits on it.
  if (stateConfig.warm) startStateRead().catch(() => {});
});

/**
 * The LAN listener: provisioning files, nothing else.
 *
 * Provisioning is the one thing a handset fetches by itself, and it cannot fetch
 * from 127.0.0.1. So this socket is opened on request, answers only
 * `/provision/...`, and refuses every other path — the console's API and static
 * assets stay on loopback, where they are. It is not opened without a token: the
 * file it serves carries the SIP credentials.
 */
let provisionServer = null;
if (provisioning.lan.host) {
  if (!provisioning.token) {
    console.warn('  provision  off: PROVISION_HOST is set but PROVISION_TOKEN is empty, and the file carries SIP credentials');
  } else {
    provisionServer = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://localhost');
      // No Host allowlist here: the client is an ATA, which sends whatever name it
      // was given. The token, not the Host header, is what gates this socket.
      if (!url.pathname.startsWith('/provision/')) return send(res, 404, 'Not found.');
      try {
        return await serveProvisioning(req, res, url);
      } catch (error) {
        return fail(res, error);
      }
    });
    provisionServer.on('error', (error) => {
      console.warn(`  provision  could not listen on ${provisioning.lan.host}:${provisioning.lan.port}: ${error.message}`);
    });
    provisionServer.listen(provisioning.lan.port, provisioning.lan.host, () => {
      // The whole URL, token included: this is the console's own terminal, and it is
      // what an operator types into a factory-reset unit.
      console.log(`  provision  ${lanBase()}/provision/t/${provisioning.token}/${provisioning.deviceMac || '<mac>'}.xml`);
    });
  }
}

// A check-in on a timer, not on a page load: the estate should show this box as
// present whether or not anyone has the console open.
if (estateClient.configured && telno.heartbeat && telno.deviceToken) {
  const push = () => beat().catch(() => {});
  setTimeout(push, 5000).unref?.();
  setInterval(push, Math.max(60, Number(telno.heartbeatSec) || 300) * 1000).unref?.();
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    provisionServer?.close();
    instance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
