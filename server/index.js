/**
 * Asterisk Console — HTTP API + static host.
 *
 * One process serves the SPA, the JSON API and the live event stream, so the
 * container is a single moving part.
 */
import express from 'express';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ENTITIES, NAV_GROUPS, SETTINGS_GROUPS, MODULES, SECRET_TYPES
} from './schema.js';
import {
  getDb, ensureSchema, getSettings, setSetting, getSetting, audit, isEmpty, qi
} from './db.js';
import {
  hashPassword, hashToken, verifyPassword, sessionFromRequest, setSessionCookies,
  clearSessionCookies, clientAddress, csrfOk, hasRole, normaliseAddress, throttleKey, tooManyAttempts,
  recordFailure, clearFailures, tokenFromRequest
} from './auth.js';
import { corsFor, parseOrigins } from './cors.js';
import {
  generateConfigs, testDialplan, hostStats, startAmi, restartAmi, getAmiState, amiConfigured,
  reloadMusicOnHold, testAmiConnection
} from './asterisk.js';
import { recordInboundFax, deliverFax } from './fax.js';
import { faxPreflight, resolveFaxProbe } from './fax-preflight.js';
import { buildAdapterPanels, normaliseMac } from './adapters.js';
import { buildProvisioningFile, macFromFilename } from './provisioning.js';
import { setupSettingUpdates } from './setup.js';
import {
  CARRIER_PRESETS, applyCarrierPlan, buildCarrierPlan, carrierSettings, forgetCarrierSecret,
  saveCarrierSettings
} from './carrier-setup.js';
import { RESET_TABLES, resetSystem, resetTable } from './system-reset.js';
import {
  engineStatus, startEngineInstall, engineCommand, engineCompose, engineBuildCommand, engineVersion,
  engineSourceImage, prepareEngineConfig, ENGINE_VERSIONS, ENGINE_CONTAINER,
  startEngineContainer, stopEngineContainer,
  ENGINES, engineKind, runningEngine, engineSnapshot, startCantusInstall, cantusCommand, cantusCompose
} from './pbx-engine.js';
import {
  aiInfo, aiConfigured, buildRecording, buildJingle, transcribe, saveMedia, mediaPath, slugify,
  jingleDir, migrateJingleAudio, removeJingleAudio, removeRecordingFile, replaceClassAudio,
  saveClassAudio, ensureMusicAudio, recordingAudioPath, classAudioFile, hasReadableAudio,
  isManagedMohPath
} from './ai.js';
import { MAX_AUDIO_BYTES, toAsteriskWav } from './audio.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8080);
const HOST = process.env.HOST || '0.0.0.0';
const WEB_DIST = join(__dirname, '..', 'web', 'dist');

ensureSchema();

// A device has no session to present, so the only thing standing between its
// config file and the internet is this token in the URL. Generated once, on first
// start, and kept: rotating it invalidates every unit's provisioning URL, which is
// exactly what a rotation should do.
if (!getSetting('provision_token')) setSetting('provision_token', randomBytes(18).toString('base64url'));

// The carrier password belongs on the trunk record, which is the row that
// registers. Older builds wrote a second copy into settings, where it was not
// part of the settings schema and so was never redacted; drop it on boot.
forgetCarrierSecret();

const SCHEMA_VERSION = '1.0.0';

// What this process is serving, so a deploy can be identified with one request
// instead of a shell inside the container. The SPA's entry file carries a
// content hash and changes whenever the frontend does, which is the name the
// deploy notes already record; SOURCE_COMMIT is what Coolify gives the running
// container, so an API-only change still has an identity. Neither is a secret —
// the bundles are served publicly and the repository is public.
const BUILD_BUNDLE = bundleName();
const BUILD_COMMIT =
  String(process.env.SOURCE_COMMIT || process.env.GIT_COMMIT || '').trim() || null;

/** The built entry bundle, or null in a checkout that has not run `npm run build`. */
function bundleName() {
  try {
    const html = readFileSync(join(WEB_DIST, 'index.html'), 'utf8');
    const match = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    if (match) return match[1];
  } catch {
    // No built SPA here; fall through to the assets directory itself.
  }
  try {
    return readdirSync(join(WEB_DIST, 'assets')).find((name) => /^index-.+\.js$/.test(name)) || null;
  } catch {
    return null;
  }
}

const app = express();
app.disable('x-powered-by');

// Credentialed CORS for the origins in APP_ORIGINS, empty for the usual
// same-origin deployment. See cors.js for what a named origin gets and why.
app.use(corsFor(parseOrigins(process.env.APP_ORIGINS)));

// Which hops may be believed when they report a client address. The login
// throttle keys on that address, so this is what decides whether two clients
// behind one proxy are two buckets or one shared bucket.
//
// The default is the addresses a proxy in front of this container actually has:
// loopback, link-local and the private ranges. Express then walks
// X-Forwarded-For from the right and stops at the first address it does not
// trust, so a prefix a client invented is ignored and the address the proxy
// appended is the one that counts. A single trusted hop is therefore enough to
// tell clients apart and not enough for a client to choose its own bucket.
//
// TRUST_PROXY=0 turns it off, which is right for a directly exposed console:
// nothing appends a header there, so nothing may be believed. A number is a hop
// count, a list of addresses or subnets is used as given, and `all` trusts every
// hop — safe only where every path goes through a proxy that rewrites rather
// than appends the header.
function trustProxyFromEnv(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  if (!value) return 'loopback, linklocal, uniquelocal';
  if (['0', 'false', 'off', 'no'].includes(value)) return false;
  if (['true', 'all', 'yes', 'on'].includes(value)) return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

/** The resolved mode in words, so a deployment can be read from its first log line. */
function trustProxyMode(value) {
  if (value === true) return 'every hop (the leftmost X-Forwarded-For entry is taken as the client)';
  if (value === false) return 'none (socket address only — behind a proxy every client looks like the proxy)';
  if (typeof value === 'number') return `${value} hop${value === 1 ? '' : 's'}`;
  return `${value} (the rightmost X-Forwarded-For entry that is not one of these)`;
}

const TRUST_PROXY = trustProxyFromEnv(process.env.TRUST_PROXY);
app.set('trust proxy', TRUST_PROXY);
const TRUST_PROXY_MODE = trustProxyMode(TRUST_PROXY);

app.use(express.json({ limit: '2mb' }));
app.use(express.text({ type: ['text/csv', 'text/plain'], limit: '4mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(self), camera=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; frame-ancestors 'self'"
  );
  next();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// Derived from the schema so a new password field is protected automatically.
const SECRET_KEYS = new Set(
  Object.values(ENTITIES).flatMap((entity) =>
    entity.fields.filter((f) => SECRET_TYPES.has(f.type)).map((f) => f.key)
  )
);

/**
 * Settings whose value is a secret: every password-typed item the settings page
 * declares, plus the key older builds kept the carrier password in. A read-only
 * account reads the settings page, so it must not be handed any of them.
 */
const SECRET_SETTING_KEYS = new Set([
  ...SETTINGS_GROUPS.flatMap((group) =>
    group.items.filter((item) => item.type === 'password').map((item) => item.key)
  ),
  'carrier_secret'
]);

function redactSettings(values, session) {
  if (session?.role !== 'readonly') return values;
  const out = { ...values };
  for (const key of SECRET_SETTING_KEYS) delete out[key];
  return out;
}

function coerce(field, value) {
  if (value === undefined) return undefined;
  if (field.type === 'toggle') return value === true || value === 1 || value === '1' || value === 'true' ? 1 : 0;
  if (value === null || value === '') return null;
  if (field.type === 'number') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  if (field.type === 'json') {
    if (typeof value === 'object') return JSON.stringify(value);
    try {
      JSON.parse(value);
      return String(value);
    } catch {
      throw Object.assign(new Error(`${field.label} must be valid JSON`), { status: 400 });
    }
  }
  if (field.type === 'tags') {
    if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(',');
    return String(value).split(/[,\n]/).map((v) => v.trim()).filter(Boolean).join(',');
  }
  if (field.type === 'relation') return String(value);
  return String(value);
}

function redact(entityName, row, session) {
  if (!row) return row;
  const out = { ...row };
  for (const f of ENTITIES[entityName].fields) {
    if (SECRET_KEYS.has(f.key) && session?.role === 'readonly') delete out[f.key];
  }
  if (entityName === 'users') delete out.password_hash;
  if (entityName === 'extensions') delete out.password_hash;
  if (entityName === 'api_keys') delete out.token_hash;
  return out;
}

async function publicMeta() {
  const engine = await runningEngine();
  const entities = {};
  for (const [name, entity] of Object.entries(ENTITIES)) {
    entities[name] = {
      ...entity,
      fields: entity.fields.map((f) => ({
        ...f,
        secret: SECRET_TYPES.has(f.type)
      }))
    };
  }
  return {
    app: {
      name: getSetting('pbx_name', 'Asterisk Console'),
      version: SCHEMA_VERSION,
      asteriskConfigDir: getSetting('ast_config_dir', '/etc/asterisk'),
      amiConfigured: amiConfigured(),
      // Which engine is actually running, read from container state. `kind` is
      // null when nothing is up, and `requested` is what was chosen — the two
      // differ exactly when the switch is down, which is when it matters.
      engine: {
        state: engine.state,
        kind: engine.kind,
        label: engine.label,
        detail: engine.detail,
        // Read live, not from the probe cache: the choice can change between
        // probes, and this is the half of the pair that is always known.
        requested: engineKind()
      },
      seeded: !isEmpty(),
      setupCompleted: getSetting('setup_completed') === '1'
    },
    nav: NAV_GROUPS,
    entities,
    settingsGroups: SETTINGS_GROUPS,
    modules: MODULES,
    destinations: destinationCatalog()
  };
}

function destinationCatalog() {
  const db = getDb();
  const pick = (table, valueCol, labelCol) =>
    db.prepare(`SELECT ${valueCol} AS value, ${labelCol} AS label FROM ${table} WHERE enabled = 1 ORDER BY ${valueCol}`).all();
  return {
    extension: pick('extensions', 'extension', 'name'),
    ring_group: pick('ring_groups', 'number', 'name'),
    queue: pick('queues', 'number', 'name'),
    ivr: pick('ivrs', 'number', 'name'),
    time_condition: pick('time_conditions', 'number', 'name'),
    announcement: pick('announcements', 'number', 'name'),
    voicemail: pick('voicemail', 'mailbox', 'name'),
    conference: pick('conferences', 'number', 'name'),
    parking: pick('parking', 'number', 'name'),
    disa: pick('disa', 'number', 'name'),
    misc: pick('misc_destinations', 'number', 'name'),
    terminate: []
  };
}

// ---------------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------------
// /api/fax/inbound is public because a fax receiver has no session: it presents
// the inbound token in x-fax-token, and the route refuses everything when none
// is configured.
const PUBLIC_PATHS = [
  '/api/auth/login', '/api/auth/me', '/api/auth/setup', '/api/health',
  '/api/fax/inbound', '/api/fax/probe'
];

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    version: SCHEMA_VERSION,
    bundle: BUILD_BUNDLE,
    commit: BUILD_COMMIT,
    needsSetup: !adminExists()
  });
});

function adminExists() {
  const row = getDb().prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin'").get();
  return Number(row.c) > 0;
}

app.post('/api/auth/setup', (req, res) => {
  if (adminExists()) return res.status(409).json({ error: 'Setup already completed' });
  const { username, password, name, email } = req.body || {};
  if (!username || !password || String(password).length < 8) {
    return res.status(400).json({ error: 'Username and a password of at least 8 characters are required' });
  }
  const db = getDb();
  const info = db.prepare(
    'INSERT INTO users (username, name, email, role, enabled, password_hash) VALUES (?, ?, ?, ?, 1, ?)'
  ).run(String(username), name || 'Administrator', email || null, 'admin', hashPassword(password));
  const user = db.prepare('SELECT * FROM users WHERE id = ?').get(Number(info.lastInsertRowid));
  const csrf = setSessionCookies(req, res, user);
  audit({ actor: user.username, action: 'setup', entity: 'users', entityId: user.id, ip: req.ip });
  res.json({ user: { id: user.id, username: user.username, name: user.name, role: user.role }, csrf });
});

app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  const configured = Number.parseInt(getSetting('login_max_attempts', '8'), 10);
  // 0 means "no lock", not "fall back to 8": an operator who turns the lock off
  // gets it off, and anything that is not a number falls back to the default.
  const max = Number.isFinite(configured) && configured >= 0 ? configured : 8;
  const key = throttleKey(req, username);
  const client = clientAddress(req);
  const peer = normaliseAddress(req.socket?.remoteAddress);
  // The pair is the point: with a trusted proxy `client` is the caller and `peer`
  // is the proxy, so a log where they differ is a proxied instance keying on the
  // client. A log where they are equal behind a proxy means the trust setting
  // does not cover the hop, and everyone is sharing one bucket.
  const origin = peer && peer !== client ? `from ${client} via ${peer}` : `from ${client}`;
  if (max > 0 && tooManyAttempts(key, max)) {
    console.log(`[auth] login throttled for "${username || ''}" ${origin}`);
    return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  }
  const db = getDb();
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username || ''));
  if (!user || !user.enabled || !verifyPassword(password, user.password_hash)) {
    // Nothing counts against a lock that is switched off — otherwise the map
    // would grow for a limit nobody enforces.
    if (max > 0) recordFailure(key);
    console.log(`[auth] login failed for "${username || ''}" ${origin}`);
    // Both addresses go into the entry, not just the console: the audit page is
    // where an operator looks, and it is the difference between them that shows
    // whether the hop was trusted.
    audit({
      actor: username || 'unknown',
      action: 'login_failed',
      entity: 'users',
      ip: req.ip,
      detail: peer && peer !== client ? { client, via: peer } : { client }
    });
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  clearFailures(key);
  db.prepare("UPDATE users SET last_login = datetime('now') WHERE id = ?").run(user.id);
  const csrf = setSessionCookies(req, res, user);
  audit({ actor: user.username, action: 'login', entity: 'users', entityId: user.id, ip: req.ip });
  res.json({ user: { id: user.id, username: user.username, name: user.name, role: user.role }, csrf });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookies(req, res);
  res.json({ ok: true });
});

app.get('/api/auth/me', (req, res) => {
  const session = sessionFromRequest(req);
  if (!session) return res.json({ user: null, needsSetup: !adminExists() });
  // The token travels in the body as well as the cookie: a cross-origin client
  // can send it back in x-csrf but cannot read the cookie to get it.
  res.json({ user: session, needsSetup: false, csrf: session.csrf });
});

// API tokens authenticate automation. They carry their own scope, need no CSRF
// token (nothing is cookie-bound) and are recorded in api_requests.
function apiKeyFromToken(token) {
  const row = getDb().prepare('SELECT * FROM api_keys WHERE prefix = ? AND revoked = 0').get(token.slice(0, 10));
  if (!row?.token_hash) return null;
  const presented = Buffer.from(hashToken(token), 'hex');
  const stored = Buffer.from(row.token_hash, 'hex');
  if (presented.length !== stored.length || !timingSafeEqual(presented, stored)) return null;
  return row;
}

// Everything below requires a session or an API token. Static assets and the
// SPA shell are public: they contain no data and the client redirects to login.
app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();
  if (PUBLIC_PATHS.includes(req.path)) return next();
  // Provisioning files are fetched by the unit itself, which cannot hold a
  // session; the token in the path is the credential and the route checks it.
  if (req.path.startsWith('/provision/')) return next();

  const token = tokenFromRequest(req);
  if (token) {
    const key = apiKeyFromToken(token);
    if (!key) return res.status(401).json({ error: 'Invalid or revoked API token' });
    const db = getDb();
    db.prepare("UPDATE api_keys SET last_used = datetime('now') WHERE id = ?").run(key.id);
    res.on('finish', () => {
      db.prepare('INSERT INTO api_requests (token_name, method, path, status) VALUES (?, ?, ?, ?)')
        .run(key.name, req.method, req.originalUrl, res.statusCode);
    });
    req.session = { sub: null, username: key.name, name: key.name, role: key.role, via: 'token' };
    return next();
  }

  const session = sessionFromRequest(req);
  if (!session) return res.status(401).json({ error: 'Authentication required' });
  if (!csrfOk(req)) return res.status(403).json({ error: 'CSRF token missing or invalid' });
  req.session = session;
  next();
});

const requireRole = (role) => (req, res, next) => {
  if (!hasRole(req.session, role)) return res.status(403).json({ error: `Requires ${role} privileges` });
  next();
};

// ---------------------------------------------------------------------------
// Asterisk-only surface
//
// Generated configuration, the dialplan tester and AMI only mean something when
// Asterisk is the running engine. Under Cantus these answer 409 with the reason,
// so no stale tab can report a success that never reached a PBX.
// ---------------------------------------------------------------------------
const ASTERISK_ONLY = ['/api/config', '/api/tools/dialplan-test', '/api/moh/reload', '/api/setup/ami-test'];

/**
 * Why an Asterisk-only route refused, in the same five-state words the pages
 * use. "Nothing is running" is true of exactly one of them: with both engines
 * up the refusal is the opposite problem.
 */
function asteriskOnlyReason(engine) {
  switch (engine.state) {
    case 'cantus':
      return 'Asterisk-only: this switch is running Cantus, which keeps its own routes and has no AMI.';
    case 'both':
      return 'Asterisk-only: Asterisk and Cantus are both running, so there is no single voice plane to write configuration into. Stop one engine first.';
    case 'none':
      return `Asterisk-only, and nothing is running: ${engine.detail}`;
    default:
      return `Asterisk-only, and the running engine cannot be confirmed: ${engine.detail}`;
  }
}

app.use(ASTERISK_ONLY, async (req, res, next) => {
  const engine = await runningEngine();
  if (engine.kind === 'asterisk') return next();
  res.status(409).json({
    engine: engine.kind,
    engineState: engine.state,
    error: asteriskOnlyReason(engine)
  });
});

// ---------------------------------------------------------------------------
// Meta
// ---------------------------------------------------------------------------
app.get('/api/meta', async (req, res, next) => {
  try {
    res.json(await publicMeta());
  } catch (err) {
    next(err);
  }
});

/**
 * The three adapter panels: each unit, its lines, and what to type into it.
 *
 * The address shown is what a device on the LAN has to reach — the configured
 * public address when there is one, otherwise the host this console was asked on,
 * which is right for the common case and wrong for a console behind a proxy, so it
 * is stated in the panel rather than assumed.
 */
app.get('/api/adapters', (req, res) => {
  const db = getDb();
  const rows = db.prepare('SELECT * FROM adapters ORDER BY name').all();
  const extensions = db.prepare('SELECT id, extension, name, secret, enabled FROM extensions').all();
  const settings = getSettings();
  res.json(
    buildAdapterPanels({
      rows,
      extensions,
      sipHost: String(settings.pbx_external_address || '').trim() || req.hostname,
      sipPort: Number(settings.pbx_sip_port) || 5060,
      includeSecrets: req.session.role !== 'readonly',
      provisioningToken: getSetting('provision_token')
    })
  );
});

/**
 * Build one unit's vendor file from the rows as they are now.
 *
 * The address written is the same one the panel shows, so a file and the sheet
 * beside it cannot disagree about where the unit should register.
 */
function provisioningFor(row, req) {
  const settings = getSettings();
  return buildProvisioningFile({
    modelId: row.model,
    row,
    extensions: getDb().prepare('SELECT id, extension, name, secret, enabled FROM extensions').all(),
    sipHost: String(settings.pbx_external_address || '').trim() || req.hostname,
    sipPort: Number(settings.pbx_sip_port) || 5060
  });
}

/** The same file, downloaded by an operator who is signed in. */
app.get('/api/adapters/:id/provisioning', (req, res) => {
  const row = getDb().prepare('SELECT * FROM adapters WHERE id = ?').get(Number(req.params.id) || 0);
  if (!row) return res.status(404).json({ error: 'No adapter with that id' });
  const file = provisioningFor(row, req);
  if (!file.ok) return res.status(422).json({ error: file.error });
  res.setHeader('Content-Type', `${file.contentType}; charset=utf-8`);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.body);
});

/**
 * What a device fetches: /provision/<token>/cfg<mac>.xml or /provision/<token>/<mac>.cfg.
 *
 * A wrong token and an unknown MAC both answer 404 with the same body, so the URL
 * cannot be used to find out which MACs exist. Nothing is served for a disabled
 * adapter: an operator switching a unit off has to also stop it fetching config.
 */
app.get('/provision/:token/:file', (req, res) => {
  const expected = getSetting('provision_token');
  const presented = String(req.params.token || '');
  const same =
    expected &&
    presented.length === expected.length &&
    timingSafeEqual(Buffer.from(presented), Buffer.from(expected));
  if (!same) return res.status(404).type('text/plain').send('Not found');

  const mac = macFromFilename(req.params.file);
  const row = mac
    ? getDb()
        .prepare('SELECT * FROM adapters')
        .all()
        .find((adapter) => normaliseMac(adapter.mac) === mac)
    : null;
  if (!row || row.enabled === 0 || row.enabled === false) return res.status(404).type('text/plain').send('Not found');

  const file = provisioningFor(row, req);
  if (!file.ok) return res.status(422).type('text/plain').send(file.error);
  res.setHeader('Content-Type', `${file.contentType}; charset=utf-8`);
  res.setHeader('Cache-Control', 'no-store');
  res.send(file.body);
});

// ---------------------------------------------------------------------------
// Generic entity CRUD
// ---------------------------------------------------------------------------
function entityOr404(req, res) {
  const entity = ENTITIES[req.params.entity];
  if (!entity) {
    res.status(404).json({ error: `Unknown module: ${req.params.entity}` });
    return null;
  }
  return entity;
}

function listRows(name, entity, query, session) {
  const db = getDb();
  const where = [];
  const params = [];
  if (query.q) {
    const cols = entity.searchable?.length ? entity.searchable : ['name'];
    where.push(`(${cols.map((c) => `${qi(c)} LIKE ?`).join(' OR ')})`);
    for (const _ of cols) params.push(`%${query.q}%`);
  }
  const limit = Math.min(Number(query.limit) || 500, 2000);
  const offset = Math.max(Number(query.offset) || 0, 0);
  const sql = `SELECT * FROM ${name}${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY ${qi(entity.order || 'id')} LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...params, limit, offset);
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${name}${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`).get(...params).c);
  return { rows: rows.map((r) => redact(name, r, session)), total };
}

app.get('/api/entities/:entity', (req, res) => {
  const entity = entityOr404(req, res);
  if (!entity) return;
  res.json(listRows(req.params.entity, entity, req.query, req.session));
});

function prepareBody(entity, body, { creating = false } = {}) {
  const values = {};
  for (const field of entity.fields) {
    const supplied = body[field.key] !== undefined;
    if (supplied) {
      const coerced = coerce(field, body[field.key]);
      if (coerced !== undefined) values[field.key] = coerced;
    } else if (creating && field.default !== undefined && field.type !== 'password') {
      // Fall back to the declared default so a partial payload still produces
      // a complete, valid row.
      values[field.key] = coerce(field, field.default);
    }
    if (!field.required || field.type === 'toggle') continue;
    const value = values[field.key];
    const blank = value === undefined || value === null || value === '';
    // On update, omitting a field means "keep it"; supplying a blank one is an error.
    if (creating ? blank : supplied && (value === null || value === '')) {
      throw Object.assign(new Error(`${field.label} is required`), { status: 400 });
    }
  }
  return values;
}

app.post('/api/entities/:entity', requireRole('operator'), (req, res) => {
  const name = req.params.entity;
  const entity = entityOr404(req, res);
  if (!entity) return;
  if (name === 'api_keys' || name === 'users') {
    if (!hasRole(req.session, 'admin')) return res.status(403).json({ error: 'Requires admin privileges' });
  }
  const db = getDb();
  try {
    const values = prepareBody(entity, req.body || {}, { creating: true });
    // A new class must have audio on the media volume, or musiconhold.conf would
    // name a directory that holds nothing.
    if (name === 'music' && values.path) {
      values.path = ensureMusicAudio(values.path, values.name) || values.path;
    }
    if (name === 'users') {
      const pw = req.body?.password;
      if (!pw || String(pw).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      values.password_hash = hashPassword(pw);
    }
    if (name === 'extensions' && !values.secret) values.secret = randomBytes(6).toString('hex');
    delete values.password;
    const keys = Object.keys(values);
    if (keys.length === 0) return res.status(400).json({ error: 'No values supplied' });
    const info = db.prepare(
      `INSERT INTO ${name} (${keys.map(qi).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`
    ).run(...keys.map((k) => values[k]));
    const id = Number(info.lastInsertRowid);

    let extra = {};
    if (name === 'api_keys') {
      const token = `ac_${randomBytes(24).toString('base64url')}`;
      db.prepare('UPDATE api_keys SET token_hash = ?, prefix = ?, created_by = ? WHERE id = ?')
        .run(hashToken(token), token.slice(0, 10), req.session.username, id);
      extra = { token };
    }
    audit({ actor: req.session.username, action: 'create', entity: name, entityId: id, ip: req.ip, detail: values });
    const row = db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id);
    res.status(201).json({ row: redact(name, row, req.session), ...extra });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'A record with that value already exists' });
    }
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.put('/api/entities/:entity/:id', requireRole('operator'), (req, res) => {
  const name = req.params.entity;
  const entity = entityOr404(req, res);
  if (!entity) return;
  if (name === 'api_keys' || name === 'users') {
    if (!hasRole(req.session, 'admin')) return res.status(403).json({ error: 'Requires admin privileges' });
  }
  const db = getDb();
  try {
    const id = Number(req.params.id);
    const existing = db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id);
    if (!existing) return res.status(404).json({ error: 'Record not found' });

    const values = prepareBody(entity, req.body || {});
    if (name === 'music') {
      const path = values.path ?? existing.path;
      values.path = ensureMusicAudio(path, values.name ?? existing.name) || path;
    }
    if (name === 'users' && req.body?.password) {
      if (String(req.body.password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      values.password_hash = hashPassword(req.body.password);
    }
    if (name === 'users' && existing.role === 'admin' && values.role && values.role !== 'admin') {
      const admins = Number(db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND enabled = 1").get().c);
      if (admins <= 1) return res.status(400).json({ error: 'At least one enabled administrator is required' });
    }
    delete values.password;
    const keys = Object.keys(values);
    if (keys.length) {
      db.prepare(
        `UPDATE ${name} SET ${keys.map((k) => `${qi(k)} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`
      ).run(...keys.map((k) => values[k]), id);
    }
    audit({ actor: req.session.username, action: 'update', entity: name, entityId: id, ip: req.ip, detail: values });
    res.json({ row: redact(name, db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id), req.session) });
  } catch (err) {
    if (String(err.message).includes('UNIQUE')) {
      return res.status(409).json({ error: 'A record with that value already exists' });
    }
    res.status(err.status || 500).json({ error: err.message });
  }
});

app.delete('/api/entities/:entity/:id', requireRole('operator'), async (req, res) => {
  const name = req.params.entity;
  if (name === 'users' && !hasRole(req.session, 'admin')) return res.status(403).json({ error: 'Requires admin privileges' });
  if (!entityOr404(req, res)) return;
  const db = getDb();
  const id = Number(req.params.id);
  if (name === 'users' && id === req.session.sub) {
    return res.status(400).json({ error: 'You cannot delete your own account' });
  }
  if (name === 'users') {
    const admins = db.prepare("SELECT COUNT(*) AS c FROM users WHERE role = 'admin' AND enabled = 1").get();
    const target = db.prepare('SELECT role FROM users WHERE id = ?').get(id);
    if (target?.role === 'admin' && Number(admins.c) <= 1) {
      return res.status(400).json({ error: 'At least one enabled administrator is required' });
    }
  }
  try {
    // Read the row first: recordings and music classes own a generated WAV that
    // has to go with them.
    const doomed = db.prepare(`SELECT * FROM ${name} WHERE id = ?`).get(id);
    db.prepare(`DELETE FROM ${name} WHERE id = ?`).run(id);
    if (name === 'recordings' && doomed) removeRecordingFile(doomed.filename);
    // Asterisk only notices the files are gone once the module re-reads the
    // directory, so report whether that reload actually happened.
    const removed = name === 'music' && doomed ? removeJingleAudio(doomed.path, doomed.name) : false;
    const reload = removed ? await reloadMusicOnHold() : null;
    audit({ actor: req.session.username, action: 'delete', entity: name, entityId: id, detail: reload ? { reloaded: reload.reloaded } : undefined, ip: req.ip });
    res.json({ ok: true, ...(reload ? { reload } : {}) });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

// CSV export / import -------------------------------------------------------
app.get('/api/entities/:entity/export.csv', (req, res) => {
  const name = req.params.entity;
  const entity = entityOr404(req, res);
  if (!entity) return;
  const cols = entity.fields.filter((f) => !SECRET_TYPES.has(f.type)).map((f) => f.key);
  const rows = getDb().prepare(`SELECT ${cols.map(qi).join(', ')} FROM ${name} ORDER BY ${qi(entity.order || 'id')}`).all();
  const esc = (v) => {
    if (v === null || v === undefined) return '';
    const s = String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => esc(r[c])).join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
  res.send(csv);
});

app.post('/api/entities/:entity/import', requireRole('operator'), (req, res) => {
  const name = req.params.entity;
  const entity = entityOr404(req, res);
  if (!entity) return;
  const text = typeof req.body === 'string' ? req.body : String(req.body?.csv || '');
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return res.status(400).json({ error: 'CSV needs a header row and at least one data row' });

  const parseLine = (line) => {
    const out = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') { cur += '"'; i += 1; }
        else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };

  const header = parseLine(lines[0]).map((h) => h.trim());
  const byKey = new Map(entity.fields.map((f) => [f.key, f]));
  let created = 0;
  const errors = [];
  const db = getDb();

  for (let i = 1; i < lines.length; i += 1) {
    const cells = parseLine(lines[i]);
    const values = {};
    header.forEach((h, idx) => {
      const field = byKey.get(h);
      if (!field || SECRET_TYPES.has(field.type)) return;
      const raw = cells[idx];
      if (raw === undefined || raw === '') return;
      try {
        values[h] = coerce(field, raw);
      } catch (err) {
        errors.push(`Row ${i + 1}: ${err.message}`);
      }
    });
    try {
      const keys = Object.keys(values);
      if (!keys.length) continue;
      if (name === 'extensions') {
        const existing = db.prepare('SELECT id FROM extensions WHERE extension = ?').get(values.extension);
        if (existing) {
          db.prepare(`UPDATE extensions SET ${keys.map((k) => `${qi(k)} = ?`).join(', ')}, updated_at = datetime('now') WHERE id = ?`)
            .run(...keys.map((k) => values[k]), existing.id);
          created += 1;
          continue;
        }
        if (!values.secret) values.secret = randomBytes(6).toString('hex');
      }
      db.prepare(`INSERT INTO ${name} (${keys.map(qi).join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
        .run(...keys.map((k) => values[k]));
      created += 1;
    } catch (err) {
      errors.push(`Row ${i + 1}: ${err.message}`);
    }
  }
  audit({ actor: req.session.username, action: 'import', entity: name, detail: { created, errors: errors.length }, ip: req.ip });
  res.json({ imported: created, errors });
});

// ---------------------------------------------------------------------------
// First-run setup wizard
// ---------------------------------------------------------------------------
// The wizard writes the same settings the Advanced Settings page edits, then
// records that setup is done so it does not reappear at every sign-in. Nothing
// here seeds sample data: a fresh install starts empty on purpose.
app.get('/api/setup', (req, res) => {
  const db = getDb();
  const counts = {};
  for (const table of ['extensions', 'trunks', 'dids', 'queues', 'ivrs']) {
    counts[table] = Number(db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c);
  }
  const values = redactSettings(getSettings(), req.session);
  const carrier = carrierSettings();
  res.json({
    completed: getSetting('setup_completed') === '1',
    adminExists: adminExists(),
    counts,
    // The carrier the wizard created, so re-running setup can show what it made
    // instead of an empty form. It carries no password: that is only on the
    // trunk record.
    carrier: { presets: CARRIER_PRESETS, saved: carrier },
    settings: {
      pbx_name: values.pbx_name || '',
      pbx_timezone: values.pbx_timezone || 'UTC',
      pbx_language: values.pbx_language || 'en',
      ami_host: values.ami_host || '',
      ami_port: values.ami_port || '5038',
      ami_user: values.ami_user || '',
      ami_secret: values.ami_secret || '',
      ast_config_dir: values.ast_config_dir || '/etc/asterisk'
    }
  });
});

// Test the credentials the operator typed before saving them: a wrong secret
// should be a message in the wizard, not a broken AMI link afterwards.
app.post('/api/setup/ami-test', requireRole('admin'), async (req, res) => {
  const { host, port, user, secret } = req.body || {};
  if (!host || !user) return res.status(400).json({ error: 'AMI host and user are required' });
  const result = await testAmiConnection({
    host: String(host),
    port: Number(port) || 5038,
    user: String(user),
    secret: String(secret || '')
  });
  res.json(result);
});

// ---------------------------------------------------------------------------
// Fax: the receiver posts here, the inbox records the fax, delivery follows.
// ---------------------------------------------------------------------------
// The generated fax-post.sh sends the pages as the request body rather than
// base64 in JSON: a four-page TIFF overruns the JSON cap and has to be escaped.
const faxBytes = express.raw({
  type: ['application/octet-stream', 'image/tiff', 'image/tif', 'application/pdf'],
  limit: '12mb'
});

app.post('/api/fax/inbound', faxBytes, async (req, res, next) => {
  try {
    const binary = Buffer.isBuffer(req.body);
    // The generated script sends the number, caller and pages as headers: a
    // caller ID with a plus, spaces or brackets cannot corrupt a header, while
    // it breaks or silently changes a query string.
    const fields = binary
      ? {
          number: req.headers['x-fax-number'] || req.query.number,
          from: req.headers['x-fax-from'] || req.query.from,
          pages: req.headers['x-fax-pages'] || req.query.pages
        }
      : req.body || {};
    const expected = String(getSetting('fax_inbound_token', '') || '');
    const presented = String(req.headers['x-fax-token'] || (binary ? '' : req.body?.token) || '');
    const bySession = Boolean(req.session && hasRole(req.session, 'operator'));
    if (!bySession) {
      if (!expected) {
        return res.status(401).json({ error: 'Set a fax inbound token in Settings → Fax before a receiver posts here.' });
      }
      if (presented !== expected) return res.status(401).json({ error: 'Bad fax inbound token' });
    }
    const fax = recordInboundFax({
      number: fields.number || fields.did,
      from: fields.from || fields.from_number,
      pages: fields.pages,
      subject: fields.subject,
      document: binary ? req.body.toString('base64') : fields.document
    });
    // The row is written first, so a destination that is down costs a delivery,
    // not the fax itself.
    const delivery = await deliverFax(fax.id);
    audit({
      actor: bySession ? req.session.username : 'fax-receiver',
      action: 'fax_received',
      entity: 'faxes',
      entityId: fax.id,
      detail: JSON.stringify(delivery),
      ip: req.ip
    });
    res.status(201).json({
      fax: getDb().prepare('SELECT * FROM faxes WHERE id = ?').get(fax.id),
      delivery
    });
  } catch (err) {
    next(err);
  }
});

/**
 * What the switch is missing before a real fax is sent. Runs on the switch, not
 * on the console: module state, file modes and reachability there are the things
 * that decide whether a fax arrives.
 */
/** Where the switch's preflight probe lands: it has the token, not a session. */
app.post('/api/fax/probe', (req, res) => {
  const expected = String(getSetting('fax_inbound_token', '') || '');
  const presented = String(req.headers['x-fax-token'] || req.body?.token || '');
  const bySession = Boolean(req.session && hasRole(req.session, 'operator'));
  if (!bySession && (!expected || presented !== expected)) {
    return res.status(401).json({ error: 'Bad fax inbound token' });
  }
  const accepted = resolveFaxProbe(req.body || {});
  res.status(accepted ? 200 : 202).json({ accepted });
});

app.get('/api/fax/preflight', requireRole('operator'), async (req, res, next) => {
  try {
    const dids = getDb().prepare('SELECT number FROM dids WHERE fax_enabled = 1').all().map((row) => row.number);
    res.json(await faxPreflight({ dids }));
  } catch (err) {
    next(err);
  }
});

/** Retry a delivery after the destination or relay has been fixed. */
app.post('/api/fax/:id/deliver', requireRole('operator'), async (req, res, next) => {
  try {
    const delivery = await deliverFax(Number(req.params.id));
    audit({
      actor: req.session.username,
      action: 'fax_redelivered',
      entity: 'faxes',
      entityId: Number(req.params.id),
      detail: JSON.stringify(delivery),
      ip: req.ip
    });
    res.json({ delivery });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Asterisk engine: install a PBX of the chosen version, or hand the operator
// the exact command when this console has no Docker socket to install with.
// ---------------------------------------------------------------------------
app.get('/api/setup/engine', requireRole('admin'), async (req, res, next) => {
  try {
    res.json(await engineStatus());
  } catch (err) { next(err); }
});

// Two engines, one voice plane: the console starts whichever is chosen and stops
// the other, so a switch is never answered by both at once.
app.post('/api/setup/engine/install', requireRole('admin'), (req, res) => {
  const engine = String(req.body?.engine || engineKind());
  if (!ENGINES.some((e) => e.id === engine)) {
    return res.status(400).json({ error: `Unknown engine "${engine}"`, engines: ENGINES });
  }
  const version = String(req.body?.version || '');

  if (engine === 'cantus') {
    const result = startCantusInstall();
    if (!result.started) {
      return res.status(409).json({
        ...result,
        engines: ENGINES,
        command: result.command || cantusCommand(),
        compose: result.compose || cantusCompose()
      });
    }
    audit({ actor: req.session.username, action: 'engine_install', entity: 'settings', detail: { engine, container: 'cantus' }, ip: req.ip });
    return res.status(202).json(result);
  }

  const result = startEngineInstall(version);
  if (!result.started) {
    return res.status(result.needsDocker ? 409 : 400).json({
      ...result,
      engines: ENGINES,
      versions: ENGINE_VERSIONS,
      command: engineVersion(version) ? engineCommand(version) : null,
      compose: engineVersion(version) ? engineCompose(version) : null
    });
  }
  audit({ actor: req.session.username, action: 'engine_install', entity: 'settings', detail: { engine, version, container: ENGINE_CONTAINER }, ip: req.ip });
  res.status(202).json(result);
});

app.get('/api/setup/engine/command', requireRole('admin'), (req, res) => {
  const version = String(req.query.version || '');
  if (!engineVersion(version)) return res.status(400).json({ error: `Unknown Asterisk version "${version}"` });
  // The command mounts this console's configuration directory, so write the AMI
  // account and the base files first: the Asterisk it starts is then usable.
  const written = prepareEngineConfig();
  audit({ actor: req.session.username, action: 'engine_command', entity: 'settings', detail: { version, written }, ip: req.ip });
  res.json({ version, command: engineCommand(version), compose: engineCompose(version) });
});

// The from-source build for a line, for when the rolling registry tag is behind
// the upstream release the wizard names.
app.get('/api/setup/engine/build', requireRole('admin'), (req, res) => {
  const version = String(req.query.version || '');
  if (!engineVersion(version)) return res.status(400).json({ error: `Unknown Asterisk version "${version}"` });
  res.json({ version, image: engineSourceImage(engineVersion(version)), command: engineBuildCommand(version) });
});

// Start and stop the engine the console installed. Install recreates the
// container; these two only power it, so the configuration and the AMI secret
// survive a stop and a start.
app.post('/api/setup/engine/start', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await startEngineContainer();
    audit({ actor: req.session.username, action: 'engine_start', entity: 'settings', detail: { container: ENGINE_CONTAINER, ...result }, ip: req.ip });
    res.status(result.error ? 409 : 200).json(result);
  } catch (err) { next(err); }
});

app.post('/api/setup/engine/stop', requireRole('admin'), async (req, res, next) => {
  try {
    const result = await stopEngineContainer();
    audit({ actor: req.session.username, action: 'engine_stop', entity: 'settings', detail: { container: ENGINE_CONTAINER, ...result }, ip: req.ip });
    res.status(result.error ? 409 : 200).json(result);
  } catch (err) { next(err); }
});

app.post('/api/setup/complete', requireRole('admin'), (req, res) => {
  const body = req.body || {};
  // The offered version ids are passed in so the stored line is always one the
  // picker can show again.
  const updates = setupSettingUpdates(body, {
    engineVersions: ENGINE_VERSIONS.map((v) => v.id)
  });

  // A carrier is validated before anything is written: a form the server
  // refuses must not leave the wizard half-saved.
  const carrier = body.carrier && String(body.carrier.host || '').trim() ? body.carrier : null;
  const carrierPlan = carrier ? buildCarrierPlan(carrier) : null;
  if (carrierPlan?.error) return res.status(400).json({ error: carrierPlan.error });

  const saved = Object.keys(updates);
  for (const [key, value] of Object.entries(updates)) setSetting(key, value);

  // One carrier choice becomes the trunk, the outbound route, the numbers and
  // an inbound route per number, so the switch can dial out and answer.
  let provisioned = null;
  if (carrierPlan) {
    saveCarrierSettings(carrier);
    provisioned = applyCarrierPlan(carrierPlan.plan);
  }

  setSetting('setup_completed', '1');
  // The AMI client holds a socket opened with the old credentials.
  if (saved.some((key) => key.startsWith('ami_'))) restartAmi();
  audit({ actor: req.session.username, action: 'setup_complete', entity: 'settings', detail: { saved, carrier: provisioned }, ip: req.ip });
  res.json({ ok: true, values: getSettings(), carrier: provisioned });
});

// Emptying the system: the operator names the record sets that go, and may ask
// for the carrier records to come back from the form the wizard saved. Users,
// settings and the audit log are not reachable from here.
app.get('/api/system/reset', requireRole('admin'), (req, res) => {
  res.json({ tables: RESET_TABLES, carrier: carrierSettings() });
});

app.post('/api/system/reset', requireRole('admin'), (req, res, next) => {
  try {
    const body = req.body || {};
    const clear = (Array.isArray(body.clear) ? body.clear : []).filter((id) => resetTable(id));
    if (!clear.length && !body.rebuild) {
      return res.status(400).json({ error: 'Choose at least one set of records to clear, or ask for the carrier records to be rebuilt.' });
    }
    const result = resetSystem({ clear, rebuild: Boolean(body.rebuild) });
    audit({ actor: req.session.username, action: 'system_reset', entity: 'settings', detail: { ...result }, ip: req.ip });
    res.json(result);
  } catch (err) { next(err); }
});

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------
app.get('/api/settings', (req, res) => {
  res.json({ values: redactSettings(getSettings(), req.session) });
});

app.put('/api/settings', requireRole('admin'), (req, res) => {
  const body = req.body || {};
  const db = getDb();
  const known = new Set(SETTINGS_GROUPS.flatMap((g) => g.items.map((i) => i.key)));
  for (const [key, value] of Object.entries(body)) {
    if (!known.has(key)) continue;
    if (value === undefined) continue;
    setSetting(key, value);
  }
  // AMI settings feed a long-lived socket, so a change must drop the old
  // session or the new credentials would only apply after a restart.
  if (Object.keys(body).some((key) => key.startsWith('ami_'))) restartAmi();
  audit({ actor: req.session.username, action: 'settings_update', entity: 'settings', detail: Object.keys(body), ip: req.ip });
  res.json({ values: getSettings() });
});

// ---------------------------------------------------------------------------
// AI audio — recordings from text or voice, music-on-hold jingles
// ---------------------------------------------------------------------------
app.get('/api/ai/status', (req, res) => {
  res.json(aiInfo());
});

app.post('/api/ai/transcribe', requireRole('operator'),
  express.raw({ type: ['audio/*', 'application/octet-stream'], limit: '15mb' }),
  async (req, res, next) => {
    try {
      if (!aiConfigured()) return res.status(503).json({ error: 'AI audio is not configured: set OMNIROUTE_API_KEY' });
      if (!Buffer.isBuffer(req.body) || !req.body.length) {
        return res.status(400).json({ error: 'Send the recorded audio as the raw request body' });
      }
      const format = String(req.query.format || 'wav').toLowerCase().replace(/^audio\//, '');
      const text = await transcribe(req.body, format);
      audit({ actor: req.session.username, action: 'ai_transcribe', entity: 'recordings', detail: { bytes: req.body.length }, ip: req.ip });
      res.json({ text });
    } catch (err) { next(err); }
  });

app.post('/api/ai/recordings', requireRole('operator'), async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const script = String(req.body?.text || '').trim();
    if (!name) return res.status(400).json({ error: 'Recording name is required' });
    if (!script) return res.status(400).json({ error: 'Script text is required' });
    const wav = await buildRecording({ text: script, voice: req.body?.voice });
    const file = saveMedia('recordings', name, wav);
    const db = getDb();
    try {
      const info = db.prepare(
        'INSERT INTO recordings (name, filename, language, description, enabled) VALUES (?, ?, ?, ?, 1)'
      ).run(
        name,
        `custom/${file.replace(/\.wav$/, '')}`,
        String(req.body?.language || 'en'),
        String(req.body?.description || `AI generated · ${script.slice(0, 90)}`)
      );
      const row = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(info.lastInsertRowid));
      audit({ actor: req.session.username, action: 'ai_recording', entity: 'recordings', entityId: row.id, detail: { name, voice: req.body?.voice, chars: script.length }, ip: req.ip });
      res.status(201).json({ row: redact('recordings', row, req.session), file: `/api/media/recordings/${file}`, text: script });
    } catch (err) {
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'A recording with that name already exists' });
      }
      throw err;
    }
  } catch (err) { next(err); }
});

// A recording from audio the operator already has: an uploaded file or a
// browser recording. Same conversion as the hold-music upload, so whatever the
// microphone or an MP3 produced becomes 8 kHz mono WAV that the PBX can play.
const RAW_AUDIO = express.raw({
  type: ['audio/*', 'application/octet-stream', 'video/*', 'application/ogg'],
  limit: MAX_AUDIO_BYTES
});

function recordingNameFrom(req) {
  const raw = req.get('x-name') || req.query.name || '';
  try { return String(decodeURIComponent(raw)).trim(); } catch { return String(raw).trim(); }
}

app.post('/api/recordings/audio', requireRole('operator'), RAW_AUDIO, async (req, res, next) => {
  try {
    const name = recordingNameFrom(req);
    if (!name) return res.status(400).json({ error: 'A recording name is required' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ error: 'The request body must be the audio file itself' });
    }
    const { wav, converted, source } = await toAsteriskWav(req.body);
    const file = saveMedia('recordings', name, wav);
    const db = getDb();
    try {
      const info = db.prepare(
        'INSERT INTO recordings (name, filename, language, description, enabled) VALUES (?, ?, ?, ?, 1)'
      ).run(
        name,
        `custom/${file.replace(/\.wav$/, '')}`,
        String(req.query.language || 'en'),
        String(req.query.description || (converted ? `Uploaded ${source} · converted to 8 kHz mono WAV` : 'Uploaded audio'))
      );
      const row = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(info.lastInsertRowid));
      audit({
        actor: req.session.username, action: 'upload_recording', entity: 'recordings', entityId: row.id,
        detail: { name, bytes: wav.length, converted, source, upload: req.get('x-filename') || null }, ip: req.ip
      });
      res.status(201).json({ row: redact('recordings', row, req.session), file: `/api/media/recordings/${file}`, converted, source });
    } catch (err) {
      removeRecordingFile(`custom/${file.replace(/\.wav$/, '')}`);
      if (String(err.message).includes('UNIQUE')) {
        return res.status(409).json({ error: 'A recording with that name already exists' });
      }
      throw err;
    }
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Replace one recording's audio without renaming it — re-recording a greeting
// should not mean deleting the record every destination already points at.
app.post('/api/entities/recordings/:id/audio', requireRole('operator'), RAW_AUDIO, async (req, res, next) => {
  try {
    const db = getDb();
    const row = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    if (!Buffer.isBuffer(req.body) || !req.body.length) {
      return res.status(400).json({ error: 'The request body must be the audio file itself' });
    }
    const { wav, converted, source } = await toAsteriskWav(req.body);
    // Write the new file before pointing the row at it, so the record never
    // references audio that does not exist yet.
    const file = saveMedia('recordings', row.name, wav);
    db.prepare("UPDATE recordings SET filename = ?, updated_at = datetime('now') WHERE id = ?")
      .run(`custom/${file.replace(/\.wav$/, '')}`, row.id);
    if (row.filename) removeRecordingFile(row.filename);
    const updated = db.prepare('SELECT * FROM recordings WHERE id = ?').get(row.id);
    audit({
      actor: req.session.username, action: 'replace_recording', entity: 'recordings', entityId: row.id,
      detail: { name: row.name, bytes: wav.length, converted, source, upload: req.get('x-filename') || null }, ip: req.ip
    });
    res.status(201).json({ row: redact('recordings', updated, req.session), file: `/api/media/recordings/${file}`, converted, source });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

// Generate speech into a recording that already exists. The row keeps its name,
// so every destination, IVR entry and announcement that points at it is repaired
// too — the operator does not have to delete and re-create the recording.
app.post('/api/entities/recordings/:id/audio/ai', requireRole('operator'), async (req, res, next) => {
  try {
    if (!aiConfigured()) return res.status(503).json({ error: 'AI audio is not configured: set OMNIROUTE_API_KEY' });
    const script = String(req.body?.text || '').trim();
    if (!script) return res.status(400).json({ error: 'Script text is required' });
    const db = getDb();
    const row = db.prepare('SELECT * FROM recordings WHERE id = ?').get(Number(req.params.id));
    if (!row) return res.status(404).json({ error: 'Recording not found' });
    const wav = await buildRecording({ text: script, voice: req.body?.voice });
    const file = saveMedia('recordings', row.name, wav);
    db.prepare("UPDATE recordings SET filename = ?, updated_at = datetime('now') WHERE id = ?")
      .run(`custom/${file.replace(/\.wav$/, '')}`, row.id);
    if (row.filename) removeRecordingFile(row.filename);
    const updated = db.prepare('SELECT * FROM recordings WHERE id = ?').get(row.id);
    audit({
      actor: req.session.username, action: 'ai_recording_audio', entity: 'recordings', entityId: row.id,
      detail: { name: row.name, voice: req.body?.voice, chars: script.length }, ip: req.ip
    });
    res.status(201).json({ row: redact('recordings', updated, req.session), file: `/api/media/recordings/${file}`, converted: true, source: 'AI speech' });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    next(err);
  }
});

app.post('/api/ai/jingle', requireRole('operator'), async (req, res, next) => {
  try {
    const brief = String(req.body?.prompt || '').trim();
    if (!brief) return res.status(400).json({ error: 'Describe the jingle you want' });
    const className = slugify(req.body?.name || 'jingle');
    const { wav, tagline, seconds } = await buildJingle({ prompt: brief, voice: req.body?.voice });
    // The class points at this exact directory, so the WAV has to live in it.
    // Generating again replaces the class's own audio instead of stacking a
    // second jingle in front of the first; hand-added files are left alone.
    const directory = jingleDir(className);
    const file = replaceClassAudio(directory, className, wav);
    const db = getDb();
    let row = db.prepare('SELECT * FROM music WHERE name = ?').get(className);
    if (row) {
      db.prepare("UPDATE music SET path = ?, mode = 'files', updated_at = datetime('now') WHERE id = ?").run(directory, row.id);
    } else {
      const info = db.prepare('INSERT INTO music (name, mode, path, sort, enabled) VALUES (?, ?, ?, ?, 1)')
        .run(className, 'files', directory, 'alpha');
      row = db.prepare('SELECT * FROM music WHERE id = ?').get(Number(info.lastInsertRowid));
    }
    const reload = await reloadMusicOnHold();
    audit({ actor: req.session.username, action: 'ai_jingle', entity: 'music', entityId: row.id, detail: { className, tagline, seconds, voice: req.body?.voice, reloaded: reload.reloaded }, ip: req.ip });
    res.status(201).json({
      row: redact('music', db.prepare('SELECT * FROM music WHERE id = ?').get(row.id), req.session),
      file: `/api/media/moh/${className}/${file}`,
      tagline,
      seconds,
      directory,
      reload
    });
  } catch (err) { next(err); }
});

// Upload hold music: the request body is the file itself. Anything that is not
// already 8 kHz mono PCM WAV is converted, so a class never points at audio the
// PBX cannot play.
app.post('/api/entities/music/:id/audio', requireRole('operator'),
  express.raw({ type: ['audio/*', 'application/octet-stream', 'video/*', 'application/ogg'], limit: MAX_AUDIO_BYTES }),
  async (req, res, next) => {
    try {
      const db = getDb();
      const row = db.prepare('SELECT * FROM music WHERE id = ?').get(Number(req.params.id));
      if (!row) return res.status(404).json({ error: 'Music class not found' });
      const { wav, converted, source } = await toAsteriskWav(req.body);
      // Uploads land in the console's own store; a custom directory belongs to
      // the operator and is never written into.
      const stored = String(row.path || '');
      const directory = isManagedMohPath(stored) ? stored : jingleDir(row.name);
      // An upload means "this is the music for this class", so it replaces the
      // console's own audio by default; ?append=1 keeps the existing tracks.
      // Replacing writes the new file before removing the old ones, so the
      // class always has audio to play.
      const replace = String(req.query.append || '') !== '1';
      const file = replace
        ? replaceClassAudio(directory, row.name, wav)
        : saveClassAudio(directory, row.name, wav);
      if (directory !== row.path || row.mode !== 'files') {
        db.prepare("UPDATE music SET path = ?, mode = 'files', updated_at = datetime('now') WHERE id = ?").run(directory, row.id);
      }
      const reload = await reloadMusicOnHold();
      audit({
        actor: req.session.username, action: 'upload_audio', entity: 'music', entityId: row.id,
        detail: { file, bytes: wav.length, converted, source, replace, reloaded: reload.reloaded, upload: req.get('x-filename') || null },
        ip: req.ip
      });
      res.status(201).json({
        row: redact('music', db.prepare('SELECT * FROM music WHERE id = ?').get(row.id), req.session),
        file: `/api/media/moh/${basename(directory)}/${file}`,
        directory, bytes: wav.length, converted, source, replace, reload
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      next(err);
    }
  });

// Reload music-on-hold on demand: an operator who dropped a file into a class
// directory can push it live without regenerating a Jingle. reloadMusicOnHold
// always resolves with an answer, so nothing here can reject.
app.post('/api/moh/reload', requireRole('operator'), async (req, res) => {
  const reload = await reloadMusicOnHold();
  audit({ actor: req.session.username, action: 'reload_music', entity: 'music', detail: { reloaded: reload.reloaded }, ip: req.ip });
  res.json({ reload });
});

// Preview for a record's audio: recordings play their stored WAV, a music class
// plays the first file in its directory.
app.get('/api/entities/:entity/:id/audio', (req, res) => {
  const name = req.params.entity;
  if (name !== 'recordings' && name !== 'music') {
    return res.status(404).json({ error: 'This module has no audio' });
  }
  const row = getDb().prepare(`SELECT * FROM ${name} WHERE id = ?`).get(Number(req.params.id));
  if (!row) return res.status(404).json({ error: 'Record not found' });
  const file = name === 'recordings' ? recordingAudioPath(row.filename) : classAudioFile(row.path);
  if (!file) return res.status(404).json({ error: 'No audio file for this record' });
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Cache-Control', 'private, no-store');
  res.sendFile(file);
});

function sendMedia(req, res, name) {
  const file = mediaPath(req.params.kind, name);
  if (!file || !existsSync(file)) return res.status(404).json({ error: 'Audio file not found' });
  res.setHeader('Content-Type', 'audio/wav');
  res.setHeader('Cache-Control', 'private, max-age=300');
  res.sendFile(file);
}

// Jingles live in their music class's own directory, so the path has a segment.
app.get('/api/media/:kind/:dir/:file', (req, res) => sendMedia(req, res, `${req.params.dir}/${req.params.file}`));
app.get('/api/media/:kind/:file', (req, res) => sendMedia(req, res, req.params.file));

// ---------------------------------------------------------------------------
// Config generation + dialplan test
// ---------------------------------------------------------------------------
app.get('/api/config', (req, res) => {
  const result = generateConfigs();
  if (req.query.write === '1') {
    const dir = getSetting('ast_config_dir', '/etc/asterisk');
    try {
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      for (const file of result.files) {
        const target = join(dir, file.name);
        writeFileSync(target, file.content, 'utf8');
        // The fax helper is executed from the dialplan, and the token it reads
        // must not be world-readable: plain 644 would break one and leak the other.
        if (file.name.endsWith('.sh')) chmodSync(target, 0o755);
        else if (file.name === 'fax-token') chmodSync(target, 0o600);
      }
      audit({ actor: req.session.username, action: 'config_write', entity: 'config', detail: dir, ip: req.ip });
      result.writtenTo = dir;
    } catch (err) {
      result.writeError = err.message;
    }
  }
  res.json(result);
});

app.get('/api/config/:file', (req, res) => {
  const result = generateConfigs();
  const file = result.files.find((f) => f.name === req.params.file);
  if (!file) return res.status(404).json({ error: 'Unknown config file' });
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.send(file.content);
});

app.post('/api/tools/dialplan-test', (req, res) => {
  const { number, callerId } = req.body || {};
  res.json(testDialplan(number, callerId));
});

// ---------------------------------------------------------------------------
// CDR
// ---------------------------------------------------------------------------
app.get('/api/cdr', (req, res) => {
  const db = getDb();
  const where = [];
  const params = [];
  for (const [param, column] of [['src', 'src'], ['dst', 'dst'], ['disposition', 'disposition'], ['direction', 'direction']]) {
    if (req.query[param]) { where.push(`${column} = ?`); params.push(req.query[param]); }
  }
  if (req.query.from) { where.push('calldate >= ?'); params.push(req.query.from); }
  if (req.query.to) { where.push('calldate <= ?'); params.push(req.query.to); }
  if (req.query.q) {
    where.push('(src LIKE ? OR dst LIKE ? OR clid LIKE ?)');
    const like = `%${req.query.q}%`;
    params.push(like, like, like);
  }
  const limit = Math.min(Number(req.query.limit) || 100, 1000);
  const rows = db.prepare(
    `SELECT * FROM cdr ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY calldate DESC LIMIT ?`
  ).all(...params, limit);
  const total = Number(db.prepare(`SELECT COUNT(*) AS c FROM cdr ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...params).c);
  res.json({ rows, total });
});

app.delete('/api/cdr', requireRole('admin'), (req, res) => {
  getDb().exec('DELETE FROM cdr');
  audit({ actor: req.session.username, action: 'cdr_clear', entity: 'cdr', ip: req.ip });
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------
app.get('/api/audit', (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const rows = getDb().prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(limit);
  res.json({ rows });
});

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------
function dashboardPayload(engine) {
  const db = getDb();
  const count = (sql, ...p) => Number(db.prepare(sql).get(...p).c);
  const today = new Date().toISOString().slice(0, 10);
  const answered = count("SELECT COUNT(*) AS c FROM cdr WHERE disposition = 'ANSWERED' AND calldate >= ?", today);
  const totalToday = count('SELECT COUNT(*) AS c FROM cdr WHERE calldate >= ?', today);
  const missed = count("SELECT COUNT(*) AS c FROM cdr WHERE disposition IN ('NO ANSWER','BUSY','FAILED') AND calldate >= ?", today);

  const hourly = db.prepare(
    `SELECT substr(calldate, 12, 2) AS hour, COUNT(*) AS calls,
            SUM(CASE WHEN disposition='ANSWERED' THEN 1 ELSE 0 END) AS answered
     FROM cdr WHERE calldate >= datetime('now','-24 hours') GROUP BY hour ORDER BY hour`
  ).all().map((r) => ({ hour: `${r.hour}:00`, calls: Number(r.calls), answered: Number(r.answered) }));

  const trend = db.prepare(
    `SELECT substr(calldate,1,10) AS day, COUNT(*) AS calls,
            SUM(CASE WHEN disposition='ANSWERED' THEN 1 ELSE 0 END) AS answered,
            SUM(billsec) AS seconds
     FROM cdr GROUP BY day ORDER BY day DESC LIMIT 7`
  ).all().reverse().map((r) => ({ day: r.day, calls: Number(r.calls), answered: Number(r.answered), minutes: Math.round(Number(r.seconds) / 60) }));

  const dispositions = db.prepare(
    'SELECT disposition, COUNT(*) AS c FROM cdr GROUP BY disposition ORDER BY c DESC'
  ).all().map((r) => ({ label: r.disposition, value: Number(r.c) }));

  const topDestinations = db.prepare(
    'SELECT dst, COUNT(*) AS c FROM cdr GROUP BY dst ORDER BY c DESC LIMIT 6'
  ).all().map((r) => ({ label: r.dst, value: Number(r.c) }));

  return {
    engine,
    kpis: {
      extensions: count('SELECT COUNT(*) AS c FROM extensions WHERE enabled = 1'),
      trunks: count('SELECT COUNT(*) AS c FROM trunks WHERE enabled = 1'),
      queues: count('SELECT COUNT(*) AS c FROM queues WHERE enabled = 1'),
      callsToday: totalToday,
      answeredToday: answered,
      missedToday: missed,
      answerRate: totalToday ? Math.round((answered / totalToday) * 100) : 0,
      avgTalkSeconds: Math.round(Number(db.prepare("SELECT AVG(billsec) AS a FROM cdr WHERE disposition='ANSWERED'").get().a || 0)),
      activeCalls: getAmiState().connected ? getAmiState().channels.length : 0
    },
    hourly,
    trend,
    dispositions,
    topDestinations,
    recent: db.prepare('SELECT * FROM cdr ORDER BY calldate DESC LIMIT 8').all(),
    queues: db.prepare('SELECT * FROM queues WHERE enabled = 1 ORDER BY number').all().map((q) => ({
      number: q.number, name: q.name, strategy: q.strategy, timeout: q.timeout,
      waiting: 0, agents: String(q.agents || '').split(',').filter(Boolean).length
    })),
    system: hostStats(),
    ami: getAmiState()
  };
}

app.get('/api/dashboard', async (req, res, next) => {
  try {
    const engine = await runningEngine();
    res.json({
      ...dashboardPayload(engine.kind),
      engineState: engine.state,
      engineLabel: engine.label,
      engineDetail: engine.detail
    });
  } catch (err) {
    next(err);
  }
});

// ---------------------------------------------------------------------------
// Live event stream (SSE)
// ---------------------------------------------------------------------------
const sseClients = new Set();

function broadcast() {
  const ami = getAmiState();
  const engine = engineSnapshot();
  // Keep the probe warm off the same beat that feeds the browsers.
  runningEngine().catch(() => {});
  // The channel list is what Asterisk reports. With no AMI link there is no
  // channel source at all, so an unconfigured console reports no active calls
  // rather than inventing any — and with no engine up, or under Cantus, there
  // never is one whatever a leftover AMI socket might still be saying.
  const calls = engine.kind === 'asterisk' && ami.connected ? ami.channels : [];
  const payload = JSON.stringify({
    type: 'tick',
    at: new Date().toISOString(),
    engine: engine.kind,
    engineState: engine.state,
    engineDetail: engine.detail,
    system: hostStats(),
    ami,
    calls,
    counters: {
      active: calls.length,
      waiting: calls.filter((c) => c.state === 'waiting').length,
      talking: calls.filter((c) => c.state === 'talking').length
    }
  });
  for (const client of sseClients) {
    try { client.write(`event: tick\ndata: ${payload}\n\n`); } catch { sseClients.delete(client); }
  }
}

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
  sseClients.add(res);
  req.on('close', () => sseClients.delete(res));
});

setInterval(() => {
  // Keeps the AMI session alive (and retries while the PBX is unreachable).
  startAmi();
  if (!sseClients.size) return;
  broadcast();
}, 4000);

startAmi();

// ---------------------------------------------------------------------------
// Static SPA
// ---------------------------------------------------------------------------
if (existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, {
    index: 'index.html',
    setHeaders: (res, path) => {
      if (path.includes('/assets/')) res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    }
  }));
  app.get(/^\/(?!api\/).*/, (req, res) => {
    res.sendFile(join(WEB_DIST, 'index.html'));
  });
} else {
  app.get('/', (req, res) => {
    res.status(503).send(
      '<!doctype html><meta charset="utf-8"><title>Asterisk Console</title>' +
      '<body style="font-family:system-ui;padding:2rem;background:#0f172a;color:#e2e8f0">' +
      '<h1>Asterisk Console API is running</h1>' +
      '<p>The web interface has not been built yet. Run <code>npm run build</code>, or use the Docker image.</p></body>'
    );
  });
}

app.use((err, req, res, next) => {
  console.error('[api error]', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal error' });
});

// ---------------------------------------------------------------------------
// Bootstrap administrator
// ---------------------------------------------------------------------------
// ADMIN_PASSWORD is the only source of the initial password: there is no
// default and no built-in test credential. Without it the app waits for the
// first-run setup screen instead of creating a guessable account.
function bootstrapAdmin() {
  if (adminExists()) return;
  const password = process.env.ADMIN_PASSWORD;
  if (!password) {
    console.log('No administrator yet: open the web interface for first-run setup, or set ADMIN_PASSWORD.');
    return;
  }
  if (String(password).length < 8) {
    throw new Error('ADMIN_PASSWORD must be at least 8 characters; no administrator was created.');
  }
  const username = process.env.ADMIN_USER || 'admin';
  getDb().prepare('INSERT INTO users (username, name, email, role, enabled, password_hash) VALUES (?, ?, ?, ?, 1, ?)')
    .run(username, 'Administrator', process.env.ADMIN_EMAIL || null, 'admin', hashPassword(password));
  audit({ actor: 'system', action: 'bootstrap_admin', entity: 'users', detail: username });
  console.log(`Bootstrapped administrator "${username}" from ADMIN_PASSWORD.`);
}

try {
  bootstrapAdmin();
} catch (err) {
  console.error(`[startup] ${err.message}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// One-time music-on-hold media migration
// ---------------------------------------------------------------------------
// Classes generated before jingles had their own directory point at an Asterisk
// path that holds no audio, while their WAV sits flat in the media volume. Move
// it into the class directory and store that path, so musiconhold.conf points at
// files that exist and the class actually plays.
function normalizeMusicClasses() {
  const db = getDb();
  const rows = db.prepare('SELECT id, name, path FROM music').all();

  // A freshly mounted hold-music volume hides audio that used to sit in the data
  // volume. Say exactly how to copy it once rather than silently replacing it.
  const shadowed = rows.filter((row) => isManagedMohPath(row.path) && !hasReadableAudio(row.path));
  if (shadowed.length) {
    console.warn('[startup] music classes point at the media volume but it holds no audio. If you upgraded to the '
      + 'pbx-moh volume, copy the old hold music once:\n'
      + '  docker run --rm --user root -v <data-volume>:/from:ro -v <moh-volume>:/to asterisk-console '
      + "sh -c 'cp -a /from/media/moh/. /to/'");
  }

  let migrated = 0;
  let filled = 0;
  for (const row of rows) {
    let path = row.path;
    let moved = false;
    try {
      const migratedTo = migrateJingleAudio(row.path, row.name);
      moved = Boolean(migratedTo);
      path = migratedTo || path;
      path = ensureMusicAudio(path, row.name) || path;
    } catch (err) {
      console.error(`[startup] could not prepare music class "${row.name}": ${err.message}`);
      continue;
    }
    if (!isManagedMohPath(path) && !hasReadableAudio(path)) {
      console.warn(`[startup] music class "${row.name}" points at ${path || '(empty)'}, which has no readable audio; calls will hear silence.`);
    }
    if (path === row.path) continue;
    db.prepare("UPDATE music SET path = ?, updated_at = datetime('now') WHERE id = ?").run(path, row.id);
    console.log(`[startup] music class "${row.name}" now uses ${path}`);
    if (moved) migrated += 1; else filled += 1;
  }
  if (migrated || filled) {
    audit({ actor: 'system', action: 'migrate', entity: 'music', detail: { migrated, filled } });
  }
}

try {
  normalizeMusicClasses();
} catch (err) {
  console.error(`[startup] music normalization failed: ${err.message}`);
}

const server = app.listen(PORT, HOST, () => {
  const mode = adminExists() ? 'ready' : 'awaiting first-run setup';
  console.log(`Asterisk Console v${SCHEMA_VERSION} listening on http://${HOST}:${PORT} (${mode})`);
  console.log(`[auth] client address trust: ${TRUST_PROXY_MODE}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    console.log(`\n${signal} received, shutting down.`);
    for (const client of sseClients) {
      try { client.end(); } catch {}
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
