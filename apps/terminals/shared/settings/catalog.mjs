/**
 * Turning a device's own configuration into something an operator can edit.
 *
 * Both products expose settings as a flat map of keys to strings — the handset as
 * dotted Yealink keys (`account.1.user_name`), the base as Grandstream parameter
 * numbers (`P4060`). Neither vendor ships machine-readable labels, so this module
 * does the three things both surfaces need, once:
 *
 *   - group a flat map into sections an operator can scan;
 *   - decide how a value is edited (toggle, number, choice, text, secret);
 *   - validate a change before it reaches a device that will happily store nonsense.
 *
 * Nothing here knows a device. It is pure functions over maps, so the decision table
 * is testable without a phone or a base station on the wire.
 */

/** Keys whose value is a credential: shown masked, and only written when retyped. */
const SECRET = /(^|\.|\b)(pass(word|wd)?|pwd|secret|pin|authpass|auth_password|api_?key|token)(\.|$)/i;

/** Keys the device owns: identity and runtime facts, not settings. */
const READ_ONLY = new Set([
  'wui.device.mac',
  'wui.device.firmware',
  'wui.device.hardware',
  'wui.device.phoneName',
  'wui.common.token',
  'wui.common.loginUser',
  'wui.common.langFileName',
  'wui.common.levelMap',
  'wui.common.resSizeLimit',
  'wui.common.modelName',
  'wui.device.phoneTimeYear',
  'wui.device.bTalking',
]);

/** Devices report booleans as "0"/"1"; these names are switches. */
const BOOLEAN_NAME = /(^|\.)(b[A-Z]\w*|enable|enabled|active|switch|forbidden|support\w*)$|enable|switch|forbid/i;

/** A group's order is the order an operator walks the device. */
const GROUP_ORDER = [
  'identity',
  'account',
  'network',
  'provisioning',
  'time',
  'audio',
  'features',
  'phone',
  'security',
  'directory',
  'wui',
  'other',
];

/** Friendly section names; the id is derived from the key, never invented. */
const GROUP_LABELS = {
  identity: 'Identity and status',
  account: 'SIP accounts',
  network: 'Network',
  provisioning: 'Auto provisioning',
  time: 'Time and date',
  audio: 'Audio and ringing',
  features: 'Features',
  phone: 'Handset behaviour',
  security: 'Security',
  directory: 'Directory and contacts',
  wui: 'Web interface',
  other: 'Other settings',
  device: 'Device',
  params: 'Parameters',
};

/** `account.1.user_name` -> `account`; `P4060` -> `params`. */
export function groupIdFor(key) {
  const text = String(key ?? '');
  if (/^P\d+$/.test(text)) return 'params';
  const parts = text.split('.');
  const head = parts[0].toLowerCase();
  if (head === 'wui' || head === 'device') return 'wui';
  // `account.2.user_name` belongs to account 2 and is edited there: two accounts'
  // fields in one list is how an operator changes the wrong line's password.
  if ((head === 'account' || head === 'accounts') && /^\d+$/.test(parts[1] ?? '')) return `account.${parts[1]}`;
  if (head === 'accounts' || head === 'account') return 'account';
  return GROUP_LABELS[head] ? head : 'other';
}

/** `user_name` -> `User name`; `P4060` -> `P4060`; keeps acronyms readable. */
export function labelFor(key) {
  const text = String(key ?? '');
  if (/^P\d+$/.test(text)) return text;
  const parts = text.split('.');
  const last = parts[parts.length - 1] || text;
  return last
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_.]+/g, ' ')
    .replace(/\bip\b/gi, 'IP')
    .replace(/\bsip\b/gi, 'SIP')
    .replace(/\bntp\b/gi, 'NTP')
    .replace(/\burl\b/gi, 'URL')
    .replace(/\bdns\b/gi, 'DNS')
    .replace(/\bvlan\b/gi, 'VLAN')
    .replace(/\bqos\b/gi, 'QoS')
    .replace(/\btls\b/gi, 'TLS')
    .replace(/\bsrtp\b/gi, 'SRTP')
    .replace(/\bdhcp\b/gi, 'DHCP')
    .replace(/\bmac\b/gi, 'MAC')
    .replace(/\bll?d?p\b/gi, (m) => m.toUpperCase())
    .replace(/^./, (c) => c.toUpperCase());
}

/**
 * How this value is edited.
 *
 * The order matters: a password field is a secret even when it also looks numeric,
 * and a MAC address looks like a hex number but is text.
 */
export function fieldTypeFor(key, value) {
  const text = String(value ?? '');
  if (SECRET.test(key)) return 'secret';
  if (/mac|firmware|hardware|serial|version|phoneName|model/i.test(key) && /[A-Za-z]/.test(text)) return 'readonly';
  if (/^(0|1)$/.test(text) && BOOLEAN_NAME.test(key)) return 'bool';
  if (/^-?\d{1,6}$/.test(text) && !/ip|port_?start|mask|gateway/i.test(key)) return 'number';
  if (text === '' && BOOLEAN_NAME.test(key)) return 'bool';
  return 'text';
}

/** Human words for a category, used in the UI header of each section. */
export function groupLabel(groupId) {
  const account = /^account\.(\d+)$/.exec(groupId);
  if (account) return `Account ${account[1]}`;
  return GROUP_LABELS[groupId] ?? 'Settings';
}

/**
 * @param {Record<string, string>} flat — the device's own key/value map
 * @param {{ labels?: Record<string,string>, readOnly?: Iterable<string>,
 *   hidden?: (key: string) => boolean }} [options]
 * @returns {{ groups: Array<{ id: string, label: string, fields: Array<object> }>,
 *   count: number, editable: number, secrets: number }}
 */
export function buildCatalogue(flat, options = {}) {
  const labels = options.labels ?? {};
  const extraReadOnly = new Set(options.readOnly ?? []);
  // Some devices say which parameters are credentials only in their documentation
  // (a Grandstream password is `P4120`, not a key with "password" in it), so the
  // caller can name those rather than relying on the key looking like a secret.
  const extraSecret = new Set(options.secrets ?? []);
  // A device whose parameters carry no section in their names (a Grandstream `P4060`)
  // can still be grouped by a caller that knows the parameter map.
  const groupFor = options.groupFor ?? (() => null);
  const groupLabels = options.groupLabels ?? {};
  const hidden = options.hidden ?? (() => false);
  const groups = new Map();

  for (const key of Object.keys(flat).sort()) {
    if (hidden(key)) continue;
    const value = String(flat[key] ?? '');
    const id = groupFor(key, value) ?? groupIdFor(key);
    const type = extraSecret.has(key)
      ? 'secret'
      : READ_ONLY.has(key) || extraReadOnly.has(key)
        ? 'readonly'
        : fieldTypeFor(key, value);
    const field = {
      key,
      label: labels[key] ?? labelFor(key),
      value: type === 'secret' && value ? '' : value,
      type,
      // A secret is never echoed back, not even masked: the console knows only that
      // one is set, and an empty box means "leave it alone".
      set: type === 'secret' ? Boolean(value) : undefined,
      hint: type === 'secret' && value ? 'a value is stored; type to replace it' : '',
      readonly: type === 'readonly',
    };
    if (!groups.has(id)) groups.set(id, { id, label: groupLabels[id] ?? groupLabel(id), fields: [] });
    groups.get(id).fields.push(field);
  }

  // Accounts keep their own order (1, 2, …) and sit where "account" would.
  const orderFor = (id) => {
    if (id.startsWith('account.')) return GROUP_ORDER.indexOf('account') + 1;
    return GROUP_ORDER.indexOf(id) + 1 || 99;
  };
  const ordered = [...groups.values()].sort(
    (a, b) => orderFor(a.id) - orderFor(b.id) || a.label.localeCompare(b.label, undefined, { numeric: true }),
  );
  const fields = ordered.flatMap((group) => group.fields);
  return {
    groups: ordered,
    count: fields.length,
    editable: fields.filter((field) => !field.readonly).length,
    secrets: fields.filter((field) => field.type === 'secret').length,
  };
}

/**
 * Validate proposed changes against the catalogue.
 *
 * A blank secret is dropped rather than written: the device never returns its own
 * credentials, so an untouched password box reads as empty and writing that would
 * erase a working SIP password.
 *
 * @returns {{ clean: Record<string,string>, rejected: Array<{ key: string, reason: string }> }}
 */
export function validateChanges(changes, catalogue) {
  const index = new Map(catalogue.groups.flatMap((group) => group.fields.map((field) => [field.key, field])));
  const clean = {};
  const rejected = [];

  for (const [key, raw] of Object.entries(changes ?? {})) {
    const field = index.get(key);
    if (!field) {
      rejected.push({ key, reason: 'That setting is not in this device\'s catalogue.' });
      continue;
    }
    if (field.readonly) {
      rejected.push({ key, reason: 'That value is reported by the device, not set here.' });
      continue;
    }
    let value = String(raw ?? '');
    if (field.type === 'secret') {
      if (!value) continue;
      if (value.length > 128 || /[\r\n]/.test(value)) {
        rejected.push({ key, reason: 'A secret must be one line of at most 128 characters.' });
        continue;
      }
    } else {
      if (/[\r\n]/.test(value)) {
        rejected.push({ key, reason: 'A setting cannot contain a line break.' });
        continue;
      }
      if (value.length > 512) {
        rejected.push({ key, reason: 'That value is longer than a device setting may be (512 characters).' });
        continue;
      }
      if (field.type === 'bool' && !['0', '1', ''].includes(value)) {
        value = /^(true|on|yes|enabled?)$/i.test(value) ? '1' : '0';
      }
      if (field.type === 'number' && value !== '' && !Number.isFinite(Number(value))) {
        rejected.push({ key, reason: 'That field takes a number.' });
        continue;
      }
    }
    if (value === String(field.value ?? '')) continue; // unchanged
    clean[key] = value;
  }
  return { clean, rejected };
}
