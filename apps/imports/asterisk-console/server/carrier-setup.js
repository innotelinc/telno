/**
 * The carrier records the setup wizard creates.
 *
 * One working switch needs four records that all describe the same carrier: a
 * trunk to send calls to, an outbound route that points at that trunk, a DID row
 * per number, and an inbound route that lands each number somewhere. Typing
 * those into four modules by hand is where a first install goes wrong, so the
 * wizard asks for the carrier once and writes the set.
 *
 * `buildCarrierPlan` is pure — it turns the form into rows, and is what the
 * tests pin down. `applyCarrierPlan` writes them idempotently: running setup
 * again, or the reset page's rebuild, keeps the numbers and routes it already
 * made, and updates the trunk it already made — a second run with a corrected
 * password has to reach the registration that uses it.
 *
 * The trunk password is stored once, on the trunk record. This module does not
 * keep a second copy in settings: a duplicate is one more place it can be read
 * from, and the trunk is the row that registers.
 */
import { getDb, getSetting, setSetting } from './db.js';

/**
 * The carriers the wizard offers. A preset only prefills the host and says what
 * to type; every field stays editable, because a carrier's server names differ
 * by region and account.
 */
export const CARRIER_PRESETS = [
  {
    id: 'voipms',
    label: 'VoIP.ms',
    host: 'atlanta.voip.ms',
    port: 5060,
    usernameHint: 'Main account or sub-account, e.g. 123456_sub',
    note: 'SIP/IAX password for that account. The numbers are the DIDs you own there.'
  },
  {
    id: 'twilio',
    label: 'Twilio SIP trunk',
    host: '',
    port: 5060,
    usernameHint: 'Trunk username',
    note: 'Host is the trunk domain, e.g. your-trunk.pstn.twilio.com.'
  },
  {
    id: 'custom',
    label: 'Any SIP carrier',
    host: '',
    port: 5060,
    usernameHint: 'SIP username',
    note: 'Host, port and credentials from the carrier; nothing here is specific to one.'
  }
];

export function carrierPreset(id) {
  return CARRIER_PRESETS.find((p) => p.id === String(id)) || null;
}

/**
 * Numbers as bare digits: spaces, dashes, parentheses and a leading + are
 * dropped, short entries are ignored, and the same number twice is one DID.
 */
export function normaliseNumbers(input) {
  // Split where one number ends and the next begins — a line, a comma, a
  // semicolon — and keep a number that is written with spaces inside it whole.
  const chunks = Array.isArray(input) ? input.map((v) => String(v ?? '')) : String(input || '').split(/[\n,;]+/);
  const seen = new Set();
  const out = [];
  const accept = (digits) => {
    if (digits.length < 7 || digits.length > 15 || seen.has(digits)) return;
    seen.add(digits);
    out.push(digits);
  };
  for (const chunk of chunks) {
    const digits = chunk.replace(/\D/g, '');
    // One well-formed number per chunk wins; otherwise the chunk held several
    // space-separated numbers and each is taken on its own.
    if (digits.length >= 7 && digits.length <= 15) accept(digits);
    else for (const part of chunk.split(/\s+/)) accept(part.replace(/\D/g, ''));
  }
  return out;
}

/** A trunk name the config generator accepts: letters, digits and underscores. */
export function trunkName(label, taken = []) {
  const base = String(label || 'carrier')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'carrier';
  if (!taken.includes(base)) return base;
  for (let i = 2; i < 100; i += 1) {
    if (!taken.includes(`${base}_${i}`)) return `${base}_${i}`;
  }
  return `${base}_${Date.now()}`;
}

/** The dial patterns an outbound route needs for North American dialling. */
export const DEFAULT_PATTERNS = ['_1NXXNXXXXXX', '_NXXNXXXXXX'];

/**
 * Turn the carrier form into the four record sets, or say what is missing.
 *
 * `destination` is where the numbers land; an empty one is left for
 * `applyCarrierPlan` to fill from the first extension, so a wizard that created
 * an extension in an earlier step does not have to pass it back.
 */
export function buildCarrierPlan(input = {}) {
  const preset = carrierPreset(input.preset);
  const label = String(input.label || preset?.label || 'Carrier').trim();
  const host = String(input.host || preset?.host || '').trim();
  const port = Number(input.port || preset?.port || 5060) || 5060;
  const username = String(input.username || '').trim();
  const secret = String(input.secret || '');
  const numbers = normaliseNumbers(input.numbers);

  if (!host) return { error: 'The carrier host is required: it is the SIP server calls are sent to.' };
  if (!username) return { error: 'The carrier username is required: the trunk registers with it.' };
  if (!numbers.length) return { error: 'At least one number is required: an inbound route is written per number.' };

  const name = String(input.name || '').trim() || trunkName(label);
  return {
    plan: {
      trunk: {
        name,
        tech: 'pjsip',
        host,
        port,
        username,
        secret,
        auth: 'both',
        registration: 1,
        from_user: String(input.fromUser || username),
        from_domain: String(input.fromDomain || host),
        context: 'from-trunk',
        codecs: 'ulaw,alaw',
        enabled: 1
      },
      outbound: {
        name: `${label} outbound`,
        patterns: Array.isArray(input.patterns) && input.patterns.length ? input.patterns : DEFAULT_PATTERNS,
        trunks: [name],
        emergency: input.emergency ? 1 : 0,
        enabled: 1
      },
      dids: numbers.map((number) => ({
        number,
        description: `${label} DID`,
        carrier: name,
        country: String(input.country || 'US'),
        enabled: 1
      })),
      inbound: numbers.map((number) => ({
        description: `${label} ${number}`,
        did: number,
        destination_type: 'extension',
        destination: String(input.destination || '').trim(),
        enabled: 1
      }))
    }
  };
}

/**
 * A plan value in the shape the entity layer stores: a tag list joined, a toggle
 * as 1/0. A plan is built with arrays (`trunks`, `patterns`) because that is how
 * the caller thinks, and node:sqlite will not bind an array.
 */
function sqlValue(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(',');
  if (typeof value === 'boolean') return value ? 1 : 0;
  return value === undefined ? null : value;
}

function insert(db, table, row) {
  const cols = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`
  ).run(...cols.map((c) => sqlValue(row[c])));
}

/**
 * Bring an existing trunk up to the form. Every carrier field moves, because a
 * re-run is how a changed host, username or password is meant to arrive; the
 * password alone is left as stored when the form did not carry one, so
 * re-running setup without retyping it does not unregister the trunk.
 */
function updateTrunk(db, trunk) {
  const cols = Object.keys(trunk).filter(
    (key) => key !== 'name' && !(key === 'secret' && !trunk.secret)
  );
  db.prepare(
    `UPDATE trunks SET ${cols.map((c) => `${c} = ?`).join(', ')}, updated_at = datetime('now') WHERE name = ?`
  ).run(...cols.map((c) => sqlValue(trunk[c])), trunk.name);
}

/** The password stored on the trunk a carrier plan names, or '' when there is none. */
export function storedTrunkSecret(name, { db = getDb() } = {}) {
  const row = db.prepare('SELECT secret FROM trunks WHERE name = ?').get(String(name));
  return String(row?.secret || '');
}

/**
 * Write the plan, never twice: each record is matched on the value that makes it
 * that record (trunk name, DID number, inbound DID), so a second pass reports
 * `kept` where it would otherwise have created a duplicate.
 */
export function applyCarrierPlan(plan, { db = getDb() } = {}) {
  const done = { trunk: '', outbound: '', dids: [], inbound: [], destination: '', inboundSkipped: 0 };

  const existingTrunk = db.prepare('SELECT id FROM trunks WHERE name = ?').get(plan.trunk.name);
  if (existingTrunk) { updateTrunk(db, plan.trunk); done.trunk = 'updated'; }
  else { insert(db, 'trunks', plan.trunk); done.trunk = 'created'; }

  const existingRoute = db.prepare('SELECT id FROM outbound_routes WHERE name = ?').get(plan.outbound.name);
  if (existingRoute) done.outbound = 'kept';
  else { insert(db, 'outbound_routes', plan.outbound); done.outbound = 'created'; }

  for (const did of plan.dids) {
    const existing = db.prepare('SELECT id FROM dids WHERE number = ?').get(did.number);
    if (existing) { done.dids.push({ number: did.number, state: 'kept' }); continue; }
    insert(db, 'dids', did);
    done.dids.push({ number: did.number, state: 'created' });
  }

  // Where the numbers land: the form's choice, else the first enabled extension,
  // which is what a wizard that just created one means.
  const firstExtension = db.prepare('SELECT extension FROM extensions WHERE enabled = 1 ORDER BY extension LIMIT 1').get();
  const destination = String(plan.inbound[0]?.destination || firstExtension?.extension || '');
  done.destination = destination;

  for (const route of plan.inbound) {
    if (!destination) { done.inboundSkipped += 1; continue; }
    const existing = db.prepare('SELECT id FROM inbound_routes WHERE did = ?').get(route.did);
    if (existing) { done.inbound.push({ did: route.did, state: 'kept' }); continue; }
    insert(db, 'inbound_routes', { ...route, destination });
    done.inbound.push({ did: route.did, state: 'created' });
  }
  return done;
}

/**
 * The settings key an older build wrote the carrier password to. It is not in
 * SETTINGS_GROUPS, so nothing edits or redacts it by name — dropping the row is
 * what makes the trunk the only copy.
 */
export const CARRIER_SECRET_SETTING = 'carrier_secret';

/** Remove that duplicated password, if a previous build left one behind. */
export function forgetCarrierSecret({ db = getDb() } = {}) {
  db.prepare('DELETE FROM settings WHERE key = ?').run(CARRIER_SECRET_SETTING);
}

/**
 * Keep the carrier form, so a reset can rebuild the records it made — except the
 * password, which belongs to the trunk record and nowhere else.
 */
export function saveCarrierSettings(input = {}) {
  setSetting('carrier_preset', String(input.preset || ''));
  setSetting('carrier_label', String(input.label || ''));
  setSetting('carrier_host', String(input.host || ''));
  setSetting('carrier_port', String(input.port || 5060));
  setSetting('carrier_username', String(input.username || ''));
  setSetting('carrier_numbers', normaliseNumbers(input.numbers).join(','));
  setSetting('carrier_destination', String(input.destination || ''));
  forgetCarrierSecret();
}

/**
 * The saved carrier form, in the shape buildCarrierPlan takes. `secret` is always
 * empty: it is not stored here, so an empty value in a rebuild means "keep the
 * password the trunk already has".
 */
export function carrierSettings() {
  return {
    preset: getSetting('carrier_preset', ''),
    label: getSetting('carrier_label', ''),
    host: getSetting('carrier_host', ''),
    port: getSetting('carrier_port', '5060'),
    username: getSetting('carrier_username', ''),
    secret: '',
    numbers: normaliseNumbers(getSetting('carrier_numbers', '')),
    destination: getSetting('carrier_destination', '')
  };
}
