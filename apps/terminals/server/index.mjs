/**
 * Telno T54W2026 — console server.
 *
 * Serves the console UI and a small JSON API over the handset. The browser
 * never talks to the phone directly: the phone serves a self-signed certificate
 * and its API has no CORS, so every call is proxied here, and the phone's
 * password never leaves this process.
 *
 * Hardening that matters for a box holding device credentials:
 *  - binds to loopback unless HOST says otherwise;
 *  - a Host allowlist, so a DNS-rebinding page cannot reach the API;
 *  - same-origin mutations only, no CORS headers, no-store on /api;
 *  - the provisioning endpoint is token-gated when PROVISION_TOKEN is set.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { brand, hub as hubConfig, loadProvisioningFile, localTime, paths, phone as phoneConfig, phoneIdentity, provisioning, publicConfig, server, telno as telnoConfig, voice } from './config.mjs';
import { identityVerdict } from '../shared/identity.mjs';
import { PhoneError, phone } from './phone.mjs';
import { estateAuthPath, estateKeyWarning, Telno } from './telno.mjs';
import { buildConfig, maskSecrets, provisionUrl } from './provisioning.mjs';
import { calls, device, lines, memory, network, stats, usedLines, voicePath } from './view.mjs';
import { buildCatalogue, validateChanges } from '../shared/settings/catalog.mjs';
import { isProbeFetch } from '../shared/provisioning/fetch.mjs';
import { createFetchRecord } from '../shared/provisioning/fetch-record.mjs';
import { redactToken } from '../shared/provisioning/url.mjs';

const estate = new Telno(telnoConfig);
const startedAt = Date.now();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const health = { lastOkAt: 0, lastError: null, latencyMs: null };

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

const fail = (res, error) => {
  const status =
    error?.code === 'auth'
      ? 401
      : error?.code === 'unreachable' || error?.code === 'timeout' || error?.code === 'api'
        ? 502
        : error?.code === 'line_unavailable'
          ? 409
          : error?.code === 'locked'
            ? 423
            : 400;
  json(res, status, {
    ok: false,
    error: { message: error?.message ?? 'Unexpected error', code: error?.code ?? 'error', detail: error?.detail ?? '' },
  });
};

/* ── lines: names and caller IDs ───────────────────────────────────────── */

/** A label is shown as written; newlines and angle brackets are not part of a name. */
function cleanText(value, field) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  if (text.length > 64) throw new PhoneError(`${field} is limited to 64 characters.`, { code: 'bad_request' });
  if (/["<>]/.test(text)) throw new PhoneError(`${field} cannot contain quotes or angle brackets.`, { code: 'bad_request' });
  return text;
}

/** A SIP user ID is dialled and matched as written, so it cannot contain spaces. */
function cleanId(value, field) {
  const text = String(value ?? '').trim();
  if (!text) throw new PhoneError(`${field} cannot be empty.`, { code: 'bad_request' });
  if (text.length > 64) throw new PhoneError(`${field} is limited to 64 characters.`, { code: 'bad_request' });
  if (/[\s"<>]/.test(text)) throw new PhoneError(`${field} cannot contain spaces, quotes or angle brackets.`, { code: 'bad_request' });
  return text;
}

/** The provisioning file, ready to be changed. A malformed one is refused, not replaced. */
function readPlanFile() {
  const file = path.resolve(paths.root, provisioning.file);
  if (!fs.existsSync(file)) return { file, plan: { accounts: [] }, existed: false };
  try {
    return { file, plan: JSON.parse(fs.readFileSync(file, 'utf8')), existed: true };
  } catch (error) {
    throw new PhoneError(`The provisioning file is not valid JSON (${error.message}); nothing was changed.`, { code: 'plan', status: 409 });
  }
}

/** Write the plan back; the only file a line change writes. */
function writePlan(file, plan) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
}

/** A SIP server address is written verbatim into `key = value`, so one line only. */
function cleanHost(value, field) {
  const text = String(value ?? '').trim();
  if (text.length > 253) throw new PhoneError(`${field} is limited to 253 characters.`, { code: 'bad_request' });
  if (/[\s"<>/,#;]/.test(text)) throw new PhoneError(`${field} cannot contain spaces, quotes, brackets, slashes or punctuation.`, { code: 'bad_request' });
  return text;
}

/** A SIP password may contain spaces; it may not contain a line break. */
function cleanPassword(value) {
  const text = String(value ?? '');
  if (!text) return '';
  if (text.length > 128) throw new PhoneError('A SIP password is limited to 128 characters.', { code: 'bad_request' });
  if (/[\r\n]/.test(text)) throw new PhoneError('A SIP password must be one line.', { code: 'bad_request' });
  return text;
}

const TRANSPORTS = ['udp', 'tcp', 'tls', 'dns_srv'];

/**
 * Add a line to the provisioning plan.
 *
 * The slot is chosen here, not by the browser: the plan alone is half the
 * picture, and a slot the handset is using but the plan has never seen belongs
 * to somebody else. A slot this console removed may be filled again — it is
 * ours to reuse — but a live account that is not in this plan is never
 * overwritten by an add.
 */
async function addLine(res, body) {
  const extension = cleanId(body.extension ?? body.user, 'The caller ID (extension)');
  const label = cleanText(body.label ?? extension, 'The label') || extension;
  const displayName = cleanText(body.displayName ?? label, 'The display name') || label;
  const registrar = body.registrar === undefined || body.registrar === null
    ? ''
    : cleanHost(body.registrar, 'The SIP server');
  const password = cleanPassword(body.password);

  let port = null;
  if (body.port !== undefined && body.port !== null && String(body.port).trim() !== '') {
    port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return json(res, 400, { ok: false, error: { message: 'A SIP port is a whole number from 1 to 65535.', code: 'bad_request' } });
    }
  }
  const transport = String(body.transport ?? '').trim().toLowerCase();
  if (transport && !TRANSPORTS.includes(transport)) {
    return json(res, 400, { ok: false, error: { message: 'A transport is udp, tcp, tls or dns_srv.', code: 'bad_request' } });
  }

  const { file, plan, existed } = readPlanFile();
  if (!Array.isArray(plan.accounts)) plan.accounts = [];
  const disabled = new Set((Array.isArray(plan.disabledAccounts) ? plan.disabledAccounts : []).map(Number));
  const planned = new Set(plan.accounts.map((entry) => Number(entry.account)));
  // Read the handset rather than trusting the plan's silence: a line this
  // console has never been told about is still a live line on the phone.
  const info = await phone.info(['account']);
  const inUse = new Set(usedLines(lines(info)).map((line) => Number(line.id)));

  let id = null;
  if (body.account !== undefined && body.account !== null && String(body.account).trim() !== '') {
    id = Number(body.account);
    if (!Number.isInteger(id) || id < 1 || id > 16) {
      return json(res, 404, { ok: false, error: { message: 'A T54W has 16 account slots; that line is not one of them.', code: 'line' } });
    }
    if (planned.has(id)) {
      return json(res, 409, { ok: false, error: { message: `Line ${id} already has a plan entry. Edit it instead of adding it again.`, code: 'line_exists' } });
    }
    if (inUse.has(id) && !disabled.has(id)) {
      return json(res, 409, { ok: false, error: { message: `Line ${id} is configured on the handset but not in this plan. Adding over it would replace a live account, so nothing was changed.`, code: 'line_in_use' } });
    }
  } else {
    // Prefer a slot nobody uses; a slot this console removed is the next best,
    // because reusing our own former account is safe and never overwrites one
    // the plan has not seen.
    for (let n = 1; n <= 16; n += 1) {
      if (planned.has(n)) continue;
      if (!inUse.has(n) || disabled.has(n)) { id = n; break; }
    }
    if (!id) {
      return json(res, 409, { ok: false, error: { message: 'No account slot is free: all 16 are either in the plan or in use on the handset.', code: 'no_slot' } });
    }
  }

  const entry = { account: id, label, displayName, extension, authName: extension };
  if (password) entry.password = password;
  if (registrar) entry.registrar = registrar;
  if (port !== null) entry.port = port;
  if (transport) entry.transport = transport;
  plan.accounts.push(entry);
  plan.accounts.sort((a, b) => Number(a.account) - Number(b.account));
  disabled.delete(id);
  plan.disabledAccounts = [...disabled].filter((n) => n !== id).sort((a, b) => a - b);
  if (!plan.disabledAccounts.length) delete plan.disabledAccounts;

  writePlan(file, plan);
  return json(res, 200, {
    ok: true,
    account: id,
    created: !existed,
    appliedToDevice: false,
    note: `Line ${id} added to the provisioning plan. The handset has it after its next fetch; “Send to handset” asks it to fetch now.`,
  });
}

/**
 * Remove one line from the plan.
 *
 * The plan entry (and the password in it) is deleted. The slot is recorded as
 * disabled so the generated file carries `account.N.enable = 0`; omitting the
 * keys alone would leave the handset running the account it already has.
 */
function removeLine(res, id) {
  if (!Number.isInteger(id) || id < 1 || id > 16) {
    return json(res, 404, { ok: false, error: { message: 'A T54W has 16 account slots; that line is not one of them.', code: 'line' } });
  }
  const { file, plan, existed } = readPlanFile();
  if (!Array.isArray(plan.accounts)) plan.accounts = [];
  const before = plan.accounts.length;
  plan.accounts = plan.accounts.filter((entry) => Number(entry.account) !== id);
  const disabled = new Set((Array.isArray(plan.disabledAccounts) ? plan.disabledAccounts : []).map(Number));
  disabled.add(id);
  plan.disabledAccounts = [...disabled].filter((n) => Number.isInteger(n) && n >= 1 && n <= 16).sort((a, b) => a - b);

  writePlan(file, plan);
  return json(res, 200, {
    ok: true,
    account: id,
    removedFromPlan: plan.accounts.length !== before,
    created: !existed,
    appliedToDevice: false,
    note: `Line ${id} removed from the provisioning plan. The file now carries account.${id}.enable = 0.`,
  });
}

/**
 * Rename one line on the T54W.
 *
 * The handset has no config-write route this console was able to establish, so the
 * edit lands where the name actually comes from: the provisioning file. The phone
 * shows it after its next fetch, and `/api/provision/now` is the way to ask for one
 * immediately — the console never claims the handset has already changed.
 */
async function updateLine(req, res, id) {
  if (!Number.isInteger(id) || id < 1 || id > 16) {
    return json(res, 404, { ok: false, error: { message: 'A T54W has 16 account slots; that line is not one of them.', code: 'line' } });
  }

  const body = await readBody(req);
  const extension = cleanId(body.extension ?? body.user, 'The caller ID (extension)');
  const label = cleanText(body.label ?? extension, 'The label') || extension;
  const displayName = cleanText(body.displayName ?? label, 'The display name') || label;

  const { file, plan, existed } = readPlanFile();
  if (!Array.isArray(plan.accounts)) plan.accounts = [];

  let entry = plan.accounts.find((candidate) => Number(candidate.account) === id);
  if (!entry) {
    entry = { account: id };
    plan.accounts.push(entry);
    plan.accounts.sort((a, b) => Number(a.account) - Number(b.account));
  }

  const previousExtension = String(entry.extension ?? '');
  entry.label = label;
  entry.displayName = displayName;
  entry.extension = extension;
  // The authenticate name follows the extension unless this account already had one
  // of its own — renaming a line must not quietly change a shared credential.
  if (!entry.authName || entry.authName === previousExtension) entry.authName = extension;
  // Editing a slot this console had removed makes it a configured line again,
  // so the disable marker has to go with it.
  if (Array.isArray(plan.disabledAccounts)) {
    plan.disabledAccounts = plan.disabledAccounts.map(Number).filter((n) => n !== id);
    if (!plan.disabledAccounts.length) delete plan.disabledAccounts;
  }

  writePlan(file, plan);

  return json(res, 200, {
    ok: true,
    id,
    saved: { label, displayName, extension },
    file,
    created: !existed,
    appliedToDevice: false,
    note: 'Saved to the provisioning file. The handset shows this after its next fetch; “Send to handset” asks it to fetch now.',
  });
}

function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new PhoneError('Request body too large.', { code: 'bad_request' }));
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
        reject(new PhoneError('Body must be JSON.', { code: 'bad_request' }));
      }
    });
    req.on('error', reject);
  });
}

/** One snapshot of the handset, shaped for the console. */
async function snapshot() {
  const started = Date.now();
  const info = await phone.info(['wui', 'system', 'network', 'account']);
  const [wifi, memText, talking] = await Promise.all([phone.wifi(), phone.memory(), phone.talking().catch(() => false)]);
  health.lastOkAt = Date.now();
  health.lastError = null;
  health.latencyMs = Date.now() - started;

  const lineList = lines(info);
  const activeLines = usedLines(lineList);
  // A line added here is in the plan, not on the phone, until the next fetch. It
  // belongs on the Lines page anyway: otherwise an operator who just added it sees
  // no trace of the change and adds it a second time.
  const plan = loadProvisioningFile();
  const onHandset = new Set(activeLines.map((line) => String(line.id)));
  const planned = (plan.accounts ?? [])
    .map((entry) => ({
      id: String(entry.account ?? ''),
      label: String(entry.label ?? '').trim(),
      displayName: String(entry.displayName ?? '').trim(),
      extension: String(entry.extension ?? '').trim(),
      server: String(entry.registrar ?? '').trim(),
      type: 'sip',
      statusKey: 'pending',
      statusLabel: 'Pending fetch',
      registered: false,
      failed: false,
      used: true,
      pending: true,
    }))
    .filter((entry) => entry.id && !onHandset.has(entry.id))
    .sort((a, b) => Number(a.id) - Number(b.id));
  const deviceInfo = device(info);
  // Is the phone at PHONE_HOST the product this console fronts? A T54W console
  // pointed at another Grandstream unit must say so, not report its lines as ours.
  deviceInfo.identity = identityVerdict({
    product: brand.product,
    expectedModel: phoneIdentity.model,
    expectedMac: phoneIdentity.mac,
    model: deviceInfo.model,
    mac: deviceInfo.mac,
  });
  // The address travels with the MAC so the platform's row is still found when it
  // carries the MAC of the unit that held this address before this one, and `macs`
  // carries every interface MAC this unit reports (the phone is on Wi-Fi, so the
  // platform's row is keyed on the Wi-Fi MAC while the phone calls the wired one
  // its own).
  const estateSummary = await estate.summary(deviceInfo.mac, { ip: network(info).ip, macs: deviceInfo.macs });

  return {
    ok: true,
    brand,
    product: {
      name: brand.product,
      version: '1.0.0',
      startedAt: new Date(startedAt).toISOString(),
    },
    device: deviceInfo,
    network: network(info),
    memory: memory(memText),
    wifi,
    talking,
    lines: {
      all: lineList,
      planned,
      active: activeLines,
      registered: activeLines.filter((line) => line.registered).length,
      failed: activeLines.filter((line) => line.failed).length,
      registering: activeLines.filter((line) => line.statusKey === 'registering').length,
    },
    voice: voicePath(voice),
    telno: estateSummary,
    // The string a reset handset needs, and the proof it ever asked for the file.
    provision: provisionStatus(deviceInfo.mac),
    // Where the other consoles are listed. A header link, not a second console.
    hub: { url: hubConfig.url },
    config: publicConfig(),
    health: { ...health, checkedAt: new Date().toISOString() },
  };
}

/**
 * Refuse a configuration write when the phone at PHONE_HOST is not this product.
 * The status dot is the cheap half of the check; a line and its credential on the
 * wrong handset is the expensive one.
 */
async function assertIdentity() {
  const info = await phone.info(['wui', 'system', 'network']);
  const state = device(info);
  const verdict = identityVerdict({
    product: brand.product,
    expectedModel: phoneIdentity.model,
    expectedMac: phoneIdentity.mac,
    model: state.model,
    mac: state.mac,
  });
  if (!verdict.ok) throw new PhoneError(`${verdict.note} Nothing was written.`, { code: 'identity', status: 409 });
  return verdict;
}

async function callLogPayload() {
  const [{ calls: rawCalls, contacts }, info] = await Promise.all([
    phone.callLog(),
    phone.info(['account']).catch(() => ({})),
  ]);
  const lineList = usedLines(lines(info));
  const rows = calls(rawCalls, contacts, lineList);
  return { rows, stats: stats(rows), lineList };
}

/** A handset on the LAN cannot fetch a file from this machine's loopback. */
function reachabilityWarnings(base) {
  const loopback = /\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(base);
  if (!loopback) return [];
  return [{
    level: 'warn',
    text: 'The provisioning URL is loopback, so no handset can reach it. Set PROVISION_PUBLIC_URL (or HOST=0.0.0.0 with this machine\'s LAN address) before pointing a phone at it.',
  }];
}

function provisioningPayload() {
  const file = loadProvisioningFile();
  const base = provisioning.publicUrl || `http://${server.host === '0.0.0.0' ? 'console.local' : server.host}:${server.port}`;
  return { file, base };
}

/**
 * The provisioning string a factory-reset handset needs, and whether this console
 * has ever seen the handset fetch that file.
 *
 * It takes the MAC the caller has already read, so a landing page can still show the
 * string while the handset is down — the moment it is most needed. `canFetch` is
 * about the public URL, not the loopback fallback: a path on 127.0.0.1 is a string no
 * phone on the LAN can reach, and saying so is more useful than printing it.
 */
function provisionStatus(mac = '') {
  const { base } = provisioningPayload();
  const hex = String(mac ?? '').replace(/[^0-9A-Fa-f]/g, '').toLowerCase() || '<mac>';
  const reachable = Boolean(provisioning.publicUrl);
  const url = reachable ? provisionUrl(base, mac, provisioning.token) : '';
  return {
    // This object is part of `/api/state`, which is served through the published
    // hub: masked here so the console's own answer cannot carry the token even when
    // the hub's redaction is not in the path. The Provisioning page has the real
    // URL through `/api/provisioning`, behind the hub's password, because that is
    // the screen an operator copies it from.
    url: redactToken(url),
    path: `/provision/${hex}.cfg`,
    tokenRequired: Boolean(provisioning.token),
    tokenRedacted: Boolean(url && provisioning.token),
    canFetch: reachable,
    lastFetch: lastProvisionFetch,
    // How often this handset is told to check, so the hub can say a fetch is overdue
    // rather than comparing every product against one invented number.
    repeatMinutes: provisioning.repeatMinutes,
    hint: reachable ? '' : 'loopback only — set PROVISION_PUBLIC_URL to a URL this handset can reach',
  };
}

/* ── settings ──────────────────────────────────────────────────────────── */

/**
 * The handset's configuration, as its own web interface reads it.
 *
 * `/api/common/info` takes config ids and answers with a flat map; an id this
 * firmware does not have comes back as `error_invalid_cfg_info` and is dropped, so
 * this list is a superset rather than something that has to be exactly right.
 */
const SETTINGS_IDS = [
  'wui', 'system', 'network', 'account', 'features', 'audio', 'time', 'phone_setting',
  'directory', 'provision', 'security', 'call', 'sip', 'ring', 'softkey', 'dsskey',
  'language', 'phone', 'bluetooth', 'wireless', 'qos', 'dialplan', 'contacts', 'forward',
  'voice', 'media', 'nat', 'vlan', 'tr069', 'log', 'upgrade', 'admin', 'config',
];

/** This firmware only accepts the `wui.config.*` switches on a write. */
const writableKey = (key) => key.startsWith('wui.config.');

/** `wui.config.BSFTActive` -> `BSFTActive`, the id `writeconfig` takes. */
const configId = (key) => (writableKey(key) ? key.slice('wui.config.'.length) : key);

async function settingsCatalogue() {
  const flat = await phone.info(SETTINGS_IDS);
  // Read-only on purpose, and for a measured reason: this firmware answers
  // `writeconfig` with "change" and `applycacheconfig` with true, then keeps the old
  // value. Verified on the live handset with three call shapes and with the vendor's
  // own language write — the readback never moved. An editor that saved here would
  // be an interface that lies, so the console shows every setting and says which
  // surfaces can actually change them (Provisioning, and the handset's own UI).
  return {
    flat,
    // No `secrets` here on purpose: every key is read-only, and the session token is
    // no exception — marking it secret would make it look editable to the catalogue.
    catalogue: buildCatalogue(flat, { readOnly: Object.keys(flat) }),
  };
}

async function readSettings() {
  const { catalogue: reported, flat } = await settingsCatalogue();
  let plan = { settings: {} };
  let file = '';
  try {
    const read = readPlanFile();
    plan = read.plan;
    file = read.file;
  } catch {
    /* a malformed plan is reported by the Provisioning page; settings still load */
  }
  const settings = plan.settings && typeof plan.settings === 'object' ? plan.settings : {};
  return {
    ok: true,
    // What the operator can change: autoprovision keys, delivered by the file the
    // handset fetches. The handset's own API writes are discarded by this firmware.
    provisioned: buildCatalogue(settings),
    settings,
    reported,
    source: file,
    lastFetch: lastProvisionFetch,
    coverage: 'These are the values in this console\'s provisioning file. Saving writes them there and asks the handset to fetch the file immediately, and the handset applies them on that fetch. Values the handset reports but this file does not set are listed separately, read-only.',
  };
}

/** A config key this file may carry: no `=`, no line break, bounded. */
const CFG_KEY = /^[A-Za-z0-9_.\-\[\]]{1,80}$/;

async function saveSettings(res, body) {
  await assertIdentity();
  const changes = body.changes ?? {};
  const clean = {};
  const rejected = [];
  for (const [key, value] of Object.entries(changes)) {
    const text = String(value ?? '');
    if (!CFG_KEY.test(key)) {
      rejected.push({ key, reason: 'A config key may contain letters, digits, dots, dashes, underscores and brackets only.' });
      continue;
    }
    if (/[\r\n]/.test(text) || text.length > 512) {
      rejected.push({ key, reason: 'A config value must be one line of at most 512 characters.' });
      continue;
    }
    clean[key] = text;
  }
  if (rejected.length) {
    return json(res, 400, { ok: false, error: { message: 'Some settings were not saved.', code: 'bad_request', rejected } });
  }
  if (!Object.keys(clean).length) {
    return json(res, 409, { ok: false, error: { message: 'Nothing to save: no setting changed.', code: 'no_change' } });
  }

  const { file, plan, existed } = readPlanFile();
  plan.settings = {
    ...(plan.settings && typeof plan.settings === 'object' ? plan.settings : {}),
    ...clean,
  };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');

  // The submit *is* the fetch: the handset is asked now, not at its next interval.
  let autop;
  try {
    const result = await phone.call('/api/autop/now', { method: 'POST' });
    autop = { ok: true, result };
  } catch (error) {
    autop = { ok: false, error: error.message };
  }
  return json(res, 200, {
    ok: true,
    saved: Object.keys(clean),
    file,
    created: !existed,
    autop,
    note: autop.ok
      ? 'Saved to the provisioning file and the handset was asked to fetch it now.'
      : 'Saved to the provisioning file, but the handset did not accept the fetch request; it will pick the file up on its next check.',
  });
}

async function handleApi(req, res, url) {
  const pathname = url.pathname;

  if (req.method === 'GET' && pathname === '/api/settings') {
    return json(res, 200, await readSettings());
  }

  if (req.method === 'POST' && pathname === '/api/settings') {
    return saveSettings(res, await readBody(req, 64 * 1024));
  }

  if (req.method === 'GET' && pathname === '/api/state') {
    return json(res, 200, await snapshot());
  }

  if (req.method === 'GET' && pathname === '/api/calls') {
    const { rows, stats: callStats } = await callLogPayload();
    const filter = url.searchParams.get('filter') || 'all';
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const page = Math.max(1, Number(url.searchParams.get('page') || 1));
    const perPage = Math.min(200, Math.max(10, Number(url.searchParams.get('perPage') || 50)));
    let filtered = rows;
    if (['dialed', 'received', 'missed', 'forwarded'].includes(filter)) {
      filtered = filtered.filter((row) => row.direction === filter);
    }
    if (q) {
      filtered = filtered.filter((row) => `${row.number} ${row.name} ${row.lineLabel}`.toLowerCase().includes(q));
    }
    const total = filtered.length;
    const slice = filtered.slice((page - 1) * perPage, page * perPage);
    return json(res, 200, { ok: true, calls: slice, stats: callStats, total, page, perPage, pages: Math.max(1, Math.ceil(total / perPage)) });
  }

  if (req.method === 'GET' && pathname === '/api/contacts') {
    const [book, { rows }] = await Promise.all([phone.contacts(), callLogPayload()]);
    // The phone's local book is often empty while the call log still carries a
    // number -> name map, so the dialer searches both.
    const known = new Map();
    for (const row of rows) if (row.name && row.number) known.set(row.number, row.name);
    const entries = [
      ...book.list.map((entry) => ({ number: String(entry.number ?? entry.phone ?? ''), name: String(entry.name ?? entry.display_name ?? '') })),
      ...[...known.entries()].map(([number, name]) => ({ number, name })),
    ].filter((entry) => entry.number);
    const unique = [...new Map(entries.map((entry) => [entry.number, entry])).values()];
    return json(res, 200, { ok: true, total: book.total, contacts: unique });
  }

  if (req.method === 'POST' && pathname === '/api/dial') {
    const body = await readBody(req);
    const number = String(body.number ?? '').trim();
    const account = String(body.account ?? '1');
    if (!number) throw new PhoneError('A number is required.', { code: 'bad_request' });
    if (!/^[0-9*#+().\-\s]{1,64}$/.test(number)) throw new PhoneError('That number contains characters a handset cannot dial.', { code: 'bad_request' });

    // The handset will not place a call on an account that has no registration —
    // its own web UI only offers registered accounts, and the API answers a bare
    // `ret: failed` with no reason. Check the line first so the console can name
    // the line and the server it cannot reach, instead of "refused".
    const info = await phone.info(['account']).catch(() => ({}));
    const line = lines(info).find((row) => row.id === account);
    if (!line) throw new PhoneError(`There is no line ${account} on this handset.`, { code: 'bad_request' });
    // The handset reports all 16 slots whether or not they are configured, so an
    // empty slot arrives looking like a line that has not registered yet. Say what
    // it is: an unused account has nothing to register, and calling it "still
    // registering" sends an operator to debug a registrar that was never involved.
    if (!line.used) {
      throw new PhoneError(`Line ${account} has no SIP account configured on this handset, so nothing was dialled.`, { code: 'bad_request', detail: 'empty' });
    }
    if (!line.registered) {
      const name = line.label || line.extension || `Line ${account}`;
      throw new PhoneError(
        line.statusKey === 'disabled'
          ? `${name} is disabled on the handset, so nothing was dialled. Enable the account or pick another line.`
          : line.failed
            ? `${name} cannot register with ${line.server || 'its server'}, so the handset refuses to dial on it. The phone keeps retrying; check that the registrar is reachable and accepts ${line.extension}.`
            : `${name} is still registering with ${line.server || 'its server'}, so the call was not placed. Try again once it is registered.`,
        { code: 'line_unavailable', detail: line.statusKey }
      );
    }

    try {
      await phone.dial(number, { account, type: String(body.type ?? '1') });
    } catch (error) {
      // A registered line plus a refused dial means the handset itself declined,
      // and it returns `ret: failed` with no message when it does.
      // Verified on a live T54W: the handset accepts the dial, hands it to its
      // call app and logs `[DONOW:NULL]` + `mk:no target`, then reports failure
      // with no reason. Its own web UI gets the same answer, so this is the
      // device, not the request.
      if (error?.code === 'api' && !error.detail) {
        throw new PhoneError(
          `The handset took the request but its call app never started the call, and it gives no reason. Its own web dial fails the same way; rebooting the handset is the usual fix.`,
          { code: 'dial_refused' }
        );
      }
      throw error;
    }
    return json(res, 200, { ok: true, number, account, line: line.label, at: new Date().toISOString() });
  }

  if (req.method === 'POST' && pathname === '/api/hangup') {
    await phone.hangup();
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && pathname === '/api/reboot') {
    const body = await readBody(req);
    if (body.confirm !== true) throw new PhoneError('Reboot needs an explicit confirmation.', { code: 'bad_request' });
    await assertIdentity();
    await phone.reboot();
    phone.session = null;
    return json(res, 200, { ok: true, note: 'The handset is restarting; the console reconnects on its own.' });
  }

  if (req.method === 'POST' && pathname === '/api/lines') {
    await assertIdentity();
    return addLine(res, await readBody(req));
  }

  const removeLineRoute = pathname.match(/^\/api\/lines\/(\d+)\/remove$/);
  if (req.method === 'POST' && removeLineRoute) {
    await assertIdentity();
    return removeLine(res, Number(removeLineRoute[1]));
  }

  const lineRoute = pathname.match(/^\/api\/lines\/(\d+)$/);
  if (req.method === 'POST' && lineRoute) {
    await assertIdentity();
    return updateLine(req, res, Number(lineRoute[1]));
  }

  if (req.method === 'POST' && pathname === '/api/provision/now') {
    // Ask the handset to fetch its configuration now, instead of waiting for its
    // next scheduled check. `ret: ok` only means the command was accepted, so the
    // route waits briefly for the file request itself and reports which happened.
    try {
      const before = lastProvisionFetch?.at ?? null;
      const result = await phone.call('/api/autop/now', { method: 'POST' });
      const deadline = Date.now() + 8000;
      while (lastProvisionFetch?.at === before && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      const fetched = Boolean(lastProvisionFetch?.at && lastProvisionFetch.at !== before);
      return json(res, 200, {
        ok: true,
        result,
        fetched,
        fetch: fetched ? lastProvisionFetch : null,
        note: fetched
          ? 'The handset fetched the file.'
          : 'The handset accepted the command but did not fetch the file — Auto Provision may be closed, or pointed elsewhere.',
      });
    } catch (error) {
      return fail(res, error);
    }
  }

  if (req.method === 'GET' && pathname === '/api/provisioning') {
    const state = await snapshot().catch(() => null);
    const { file, base } = provisioningPayload();
    const mac = state?.device?.mac ?? '';
    const config = buildConfig({
      device: { mac, model: state?.device?.model, firmware: state?.device?.firmware, name: file.device?.name },
      accounts: file.accounts,
      disabledAccounts: file.disabledAccounts,
      settings: file.settings,
      voice,
      localTime,
      provisioning,
      brand,
      publicUrl: `${base}/provision/${mac.replace(/[^0-9A-Fa-f]/g, '').toLowerCase()}.cfg`,
    });
    return json(res, 200, {
      ok: true,
      fileName: config.fileName,
      accounts: config.accounts,
      warnings: [...config.warnings, ...reachabilityWarnings(base)],
      preview: config.masked,
      source: file.source,
      fileError: file.error,
      // Masked like `/api/state`: a URL carrying `?t=` is a credential in whatever
      // page receives it. Reveal hands out the real string on a deliberate POST.
      url: redactToken(provisionUrl(base, mac, provisioning.token)),
      tokenSet: Boolean(provisioning.token),
      tokenRedacted: Boolean(provisioning.token),
      lastFetch: lastProvisionFetch,
    });
  }

  // The one route that returns the real token, on a deliberate POST from the
  // console's own Provisioning page. The page never receives it on load; this answer
  // is no-store like every other JSON response here, and the page keeps it on screen
  // for thirty seconds — long enough to copy into a reset handset.
  if (req.method === 'POST' && pathname === '/api/provision/reveal') {
    const body = await readBody(req);
    if (body.confirm !== true) {
      return json(res, 400, { ok: false, error: { message: 'Revealing the provisioning URL needs `{"confirm": true}`.', code: 'confirm' } });
    }
    const state = await snapshot().catch(() => null);
    const mac = String(state?.device?.mac ?? '').replace(/[^0-9A-Fa-f]/g, '').toLowerCase();
    if (!/^[0-9a-f]{12}$/.test(mac)) {
      return json(res, 409, { ok: false, error: { message: 'The handset MAC is not known yet; read the handset before revealing its URL.', code: 'no_mac' } });
    }
    const { base } = provisioningPayload();
    return json(res, 200, { ok: true, url: provisionUrl(base, mac, provisioning.token), expiresInSec: 30 });
  }

  if (req.method === 'GET' && pathname === '/api/provisioning/raw') {
    const state = await snapshot().catch(() => null);
    const { file, base } = provisioningPayload();
    const mac = state?.device?.mac ?? '';
    const config = buildConfig({
      device: { mac, model: state?.device?.model, firmware: state?.device?.firmware, name: file.device?.name },
      accounts: file.accounts,
      disabledAccounts: file.disabledAccounts,
      settings: file.settings,
      voice,
      localTime,
      provisioning,
      brand,
      publicUrl: `${base}/provision/${mac.replace(/[^0-9A-Fa-f]/g, '').toLowerCase()}.cfg`,
    });
    // The only endpoint that returns real secrets; it is an explicit download,
    // never cached, and never embedded in the console's own state.
    res.writeHead(200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="${config.fileName}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    return res.end(config.body);
  }

  if (req.method === 'POST' && pathname === '/api/telno/heartbeat') {
    const info = await phone.info(['wui', 'system', 'network']);
    const deviceInfo = device(info);
    const result = await estate.heartbeat({
      ip: network(info).ip,
      firmware: deviceInfo.firmware,
      status: 'online',
    });
    return json(res, result.ok ? 200 : 409, result);
  }

  if (req.method === 'GET' && pathname === '/api/health') {
    return json(res, 200, { ok: true, phone: health, telno: { configured: estate.configured, cached: Boolean(estate.cache.devices), error: estate.cache.error?.message ?? null }, uptimeSec: Math.round((Date.now() - startedAt) / 1000) });
  }

  return json(res, 404, { ok: false, error: { message: 'No such endpoint.', code: 'not_found' } });
}

function serveStatic(req, res, pathname) {
  // /ui/ is the design system shared with the HT802 console. Both products serve
  // the same bytes from one file, so the two consoles cannot become two styles.
  const shared = pathname.startsWith('/ui/');
  const base = shared ? paths.ui : paths.web;
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '').replace(/^ui\//, '');
  const file = path.resolve(base, rel);
  if (!file.startsWith(base + path.sep) && file !== path.join(base, 'index.html')) {
    return json(res, 403, { ok: false, error: { message: 'Forbidden', code: 'forbidden' } });
  }
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    // A validator, so "no-cache" means revalidate instead of "keep what you
    // have": without one the browser may serve a stale console after a deploy.
    const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const lastModified = new Date(stat.mtimeMs).toUTCString();
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    const type = MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': stat.size,
      'Cache-Control': 'no-cache',
      ETag: etag,
      'Last-Modified': lastModified,
      'X-Content-Type-Options': 'nosniff',
    });
    fs.createReadStream(file).pipe(res);
  });
}

/**
 * The last time a handset actually requested the file. `/api/autop/now` answering
 * ok only means the command was accepted — this is the proof of a fetch, and it
 * stays empty while Auto Provision is closed on the device.
 *
 * It is read back from disk at boot: a supervisor restart of this console must not
 * turn a recorded fetch into "never". See `fetch-record.mjs` for what the file does
 * and does not survive.
 */
const fetchRecord = createFetchRecord({ name: 't54w-last-fetch', label: 'T54W' });
let lastProvisionFetch = fetchRecord.load();

/** A handset fetching its config. Token-gated when PROVISION_TOKEN is set. */
function serveProvisioning(req, res, url) {
  const match = url.pathname.match(/^\/provision\/([0-9A-Fa-f]{12})\.cfg$/);
  if (!match) return json(res, 404, { ok: false, error: { message: 'Unknown provisioning path.', code: 'not_found' } });
  if (provisioning.token && url.searchParams.get('t') !== provisioning.token) {
    return json(res, 403, { ok: false, error: { message: 'Provisioning token required.', code: 'forbidden' } });
  }
  const mac = match[1].toUpperCase();
  const { file, base } = provisioningPayload();
  // The proof that a handset pulled this file is this line, not the `autop/now`
  // answer: that answer only says the command was accepted. Keep it in the journal.
  // The health timer requests this same file with a handset's user agent, so the
  // probe has to name itself or it becomes "the handset fetched" on every check.
  const probe = isProbeFetch(req);
  const remote = req.socket.remoteAddress ?? '';
  console.log(`[provision] ${mac} ${probe ? 'probe' : 'fetched'} by ${remote || 'unknown'} ua=${cleanText(req.headers['user-agent'], '') || '-'}`);
  if (!probe) {
    lastProvisionFetch = { mac, at: new Date().toISOString(), remote };
    fetchRecord.save(lastProvisionFetch);
  }
  const accounts = file.accounts;
  const config = buildConfig({
    device: { mac, model: 'T54W', name: file.device?.name },
    accounts,
    disabledAccounts: file.disabledAccounts,
    settings: file.settings,
    voice,
    localTime,
    provisioning,
    brand,
    publicUrl: `${base}/provision/${mac.toLowerCase()}.cfg`,
  });
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(config.body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(config.body);
}

const ALLOWED_HOSTS = (() => {
  const allow = new Set(['localhost', '127.0.0.1', '[::1]', '::1', phoneConfig.host]);
  if (process.env.ALLOWED_HOSTS) {
    for (const host of String(process.env.ALLOWED_HOSTS).split(',')) {
      if (host.trim()) allow.add(host.trim().toLowerCase());
    }
  }
  return allow;
})();

const isAllowedHost = (header) => {
  if (!header) return true; // HTTP/1.0 or a device client without a Host header
  const host = String(header).split(':')[0].toLowerCase();
  return ALLOWED_HOSTS.has(host) || ALLOWED_HOSTS.has(`[${host}]`);
};

const serverInstance = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (!isAllowedHost(req.headers.host)) {
    return json(res, 421, { ok: false, error: { message: 'Host not allowed. Set ALLOWED_HOSTS to serve this console on another name.', code: 'host_rejected' } });
  }

  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/provision/')) {
    try {
      if (url.pathname.startsWith('/provision/')) return serveProvisioning(req, res, url);
      return await handleApi(req, res, url);
    } catch (error) {
      if (error instanceof PhoneError) {
        if (error.code === 'unreachable' || error.code === 'timeout' || error.code === 'auth') {
          health.lastError = { message: error.message, code: error.code, at: new Date().toISOString() };
        }
        return fail(res, error);
      }
      health.lastError = { message: error.message, code: 'error', at: new Date().toISOString() };
      return fail(res, error);
    }
  }

  return serveStatic(req, res, url.pathname);
});

/** Keep the estate row alive while this console is running. */
function startHeartbeat() {
  if (!estate.configured || !telnoConfig.heartbeat || !telnoConfig.deviceToken) return;
  const beat = async () => {
    try {
      const info = await phone.info(['wui', 'system', 'network']);
      const deviceInfo = device(info);
      await estate.heartbeat({ ip: network(info).ip, firmware: deviceInfo.firmware, status: 'online' });
    } catch {
      /* a phone that is rebooting is not a console failure */
    }
  };
  setTimeout(beat, 5000).unref?.();
  setInterval(beat, Math.max(60, telnoConfig.heartbeatSec) * 1000).unref?.();
}

serverInstance.listen(server.port, server.host, () => {
  const shown = server.host === '0.0.0.0' ? '0.0.0.0' : server.host;
  console.log(`${brand.product} console  http://${shown}:${server.port}`);
  console.log(`  handset     ${phoneConfig.scheme}://${phoneConfig.host}:${phoneConfig.port} (${phoneConfig.user})`);
  console.log(`  estate      ${estate.configured ? `${telnoConfig.url}, reads with ${estateAuthPath(telnoConfig)}${telnoConfig.heartbeat && telnoConfig.deviceToken ? ', check-in on' : ', read-only'}` : 'not linked'}`);
  const estateWarning = estateKeyWarning(telnoConfig);
  if (estateWarning) console.warn(`  estate      ${estateWarning}`);
  console.log(`  voice       ${voice.backends}${voice.registrar ? ` -> ${voice.registrar}:${voice.port}/${voice.transport}` : ' (no registrar)'}`);
  startHeartbeat();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    serverInstance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
