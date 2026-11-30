/**
 * The models this console can hand a SIP line to, and what each one needs.
 *
 * These are boxes on a shelf, not softphones: an HT802 answers two analogue
 * ports, a DP750 is a DECT base whose handsets carry no settings of their own,
 * and a T54W is a desk phone with one account. What differs per model is how many
 * lines a unit has, which row field fills each one, and the vendor's own schema —
 * so this file holds the model table and the line resolution, and provisioning.js
 * holds the file formats.
 */

export const ADAPTER_MODELS = [
  {
    id: 'ht802',
    label: 'HT802',
    vendor: 'Grandstream',
    kind: 'Analogue telephone adapter',
    lines: 2,
    lineLabels: ['FXS port 1', 'FXS port 2'],
    provisioning: { extension: 'xml', filename: (mac) => `cfg${mac.toLowerCase()}.xml`, contentType: 'application/xml' },
    blurb:
      'Two FXS ports, and each port is its own SIP account: a fax machine on port 1 and a desk phone on port 2 are two unrelated extensions on one box.',
    setup: [
      'Give the unit a fixed address, open its web UI, and set Account 1 under FXS Port 1 and Account 2 under FXS Port 2.',
      'Both ports register to the switch on the port shown here; leave the transport on UDP unless the switch was set up with TLS.'
    ]
  },
  {
    id: 'dp750',
    label: 'DP750',
    vendor: 'Grandstream',
    kind: 'DECT base station',
    lines: 1,
    lineLabels: ['Handset line'],
    provisioning: { extension: 'xml', filename: (mac) => `cfg${mac.toLowerCase()}.xml`, contentType: 'application/xml' },
    blurb:
      'One SIP account on the base, shared by the handsets paired to it. Every handset on that account rings together — a handset gets its own line only from a second base.',
    setup: [
      'Set the base’s SIP account first, then pair each DP720 handset: the handsets carry no SIP settings of their own.',
      'The base is the thing that registers, so its address is the one that has to reach the switch.'
    ]
  },
  {
    id: 't54w',
    label: 'T54W',
    vendor: 'Yealink',
    kind: 'Desk phone',
    lines: 1,
    lineLabels: ['Account 1'],
    provisioning: { extension: 'cfg', filename: (mac) => `${mac.toLowerCase()}.cfg`, contentType: 'text/plain' },
    blurb:
      'A single-account desk phone. Its settings are the Yealink account.1.* keys, so the same values describe it whether they are typed into the phone or pushed to it.',
    setup: [
      'On the phone: Account → Register → Account 1, or let it fetch the .cfg from the provisioning URL.',
      'Put this file where the phone’s Config Server Path points, named after its MAC in lowercase.'
    ]
  }
];

const MODEL_BY_ID = new Map(ADAPTER_MODELS.map((model) => [model.id, model]));

export function adapterModel(id) {
  return MODEL_BY_ID.get(String(id || '')) || null;
}

/**
 * MACs get typed with colons, dashes or nothing at all; every vendor prints hex.
 *
 * Returns '' for anything that is not twelve hex digits, so a mistyped address is
 * reported as missing rather than stored as a device that will never match its
 * own provisioning file.
 */
export function normaliseMac(value) {
  const hex = String(value ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase();
  return hex.length === 12 ? hex : '';
}

/**
 * Whether an address can only ever mean "this machine".
 *
 * The panel falls back to the host the console was asked on when no public
 * address is configured, which is right for a LAN deployment and useless from a
 * phone: 127.0.0.1 on a desk phone means the phone. So a loopback answer is not an
 * address to copy, it is a missing setting.
 */
export function isLoopbackHost(host) {
  const value = String(host || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!value) return true;
  if (value === 'localhost' || value.endsWith('.localhost')) return true;
  if (value === '::' || value === '::1' || value === '0.0.0.0') return true;
  return /^127\./.test(value);
}

/** The setting that fixes a loopback address, named once so both surfaces agree. */
export const SIP_ADDRESS_SETTING = 'Advanced Settings → Asterisk → Public address for NAT';

/** Display form: C0:74:AD:12:34:56, which is how the label on the unit reads. */
export function prettyMac(value) {
  const hex = normaliseMac(value);
  return hex ? hex.match(/.{2}/g).join(':') : String(value ?? '');
}

/**
 * The values that go into one unit, per slot, straight from the extension rows.
 *
 * Provisioning and the panel read the same resolution so a file can never say a
 * different extension than the sheet beside it.
 */
export function resolvedLines(modelId, row, extensions = []) {
  const model = adapterModel(modelId);
  if (!model || !row) return [];
  const byId = new Map(extensions.map((extension) => [String(extension.id), extension]));
  return Array.from({ length: model.lines }, (_, index) => {
    const ref = index === 0 ? row.line1 : row.line2;
    const extension = ref ? byId.get(String(ref)) : null;
    return {
      index,
      label: model.lineLabels[index] || `Line ${index + 1}`,
      account: model.id === 'ht802' ? `Account ${index + 1}` : 'Account 1',
      extension: extension ? String(extension.extension ?? '') : '',
      name: extension?.name || '',
      // The secret is needed to write a working file; callers that must not see it
      // simply do not ask for a file.
      secret: String(extension?.secret || ''),
      enabled: extension ? extension.enabled !== 0 && extension.enabled !== false : false
    };
  });
}

/**
 * The exact values to put into the unit for one line, as the panel shows them.
 *
 * The Yealink keys are the phone's own schema. The Grandstream pairs are what the
 * unit's web UI calls those same settings — firmware varies the wording, so the
 * labels are the stable part and the values are the load-bearing part. The P-codes
 * those values become are in provisioning.js.
 */
export function registrationFields(modelId, line) {
  if (!line) return [];
  const model = adapterModel(modelId);
  if (model?.id === 't54w') {
    return [
      ['account.1.enable', '1'],
      ['account.1.label', line.extension],
      ['account.1.display_name', line.name || line.extension],
      ['account.1.user_name', line.extension],
      ['account.1.auth_name', line.extension],
      ['account.1.password', line.secret],
      ['account.1.sip_server.1.address', line.server || 'NOT SET'],
      ['account.1.sip_server.1.port', String(line.port)]
    ].map(([key, value]) => ({ key, value }));
  }
  return [
    { key: 'Account active', value: 'Yes' },
    { key: 'SIP Server', value: line.server || 'NOT SET' },
    { key: 'SIP Server Port', value: String(line.port) },
    { key: 'SIP User ID', value: line.extension },
    { key: 'Authenticate ID', value: line.extension },
    { key: 'Authenticate Password', value: line.secret },
    { key: 'Name', value: line.name || line.extension }
  ];
}

function slotOf(model, line, opts) {
  const label = line.label;
  if (!line.extension) return { label, line: null };
  const resolved = {
    ...line,
    // A loopback host is written as nothing at all rather than as an address the
    // unit would try: whoever copies this block must see that it is missing, not
    // paste 127.0.0.1 into a phone.
    server: opts.sipHostMissing ? '' : opts.sipHost,
    port: opts.sipPort,
    serverMissing: opts.sipHostMissing,
    // Typing the secret into the device is the whole point of this panel, so a
    // session that can write gets it. A read-only session sees the line without it.
    secret: opts.includeSecrets ? line.secret : ''
  };
  resolved.fields = registrationFields(model.id, resolved);
  return { label, line: resolved };
}

function unitOf(model, row, extensions, opts) {
  const warnings = [];
  const mac = normaliseMac(row.mac);
  if (!mac) warnings.push('MAC is not twelve hex digits, so this row cannot be matched to a unit');
  if (row.enabled === 0 || row.enabled === false) warnings.push('Disabled: this unit is not expected to register');

  const slots = resolvedLines(model.id, row, extensions).map((line) => slotOf(model, line, opts));
  const configured = slots.filter((slot) => slot.line).length;
  if (!configured) warnings.push('No extension on this unit yet');
  if (model.lines === 1 && row.line2) warnings.push(`${model.label} has one line: the second extension is ignored`);
  if (model.id === 'ht802' && configured === 2 && String(row.line1) === String(row.line2)) {
    warnings.push('Both FXS ports point at the same extension, so one port will fight the other for the registration');
  }

  return {
    id: row.id,
    name: row.name || '',
    mac,
    displayMac: prettyMac(row.mac),
    enabled: !(row.enabled === 0 || row.enabled === false),
    location: row.location || '',
    notes: row.notes || '',
    slots,
    configured,
    warnings
  };
}

/**
 * Everything the three panels need, from rows and extensions.
 *
 * Pure on purpose: the route supplies the rows and the session's right to see
 * secrets, and the test supplies the same by hand.
 */
export function buildAdapterPanels({ rows = [], extensions = [], sipHost = '', sipPort = 5060, includeSecrets = true, provisioningToken = '' } = {}) {
  const opts = {
    sipHost,
    sipPort: Number(sipPort) || 5060,
    includeSecrets: Boolean(includeSecrets),
    sipHostMissing: isLoopbackHost(sipHost)
  };

  const models = ADAPTER_MODELS.map((model) => {
    const units = rows
      .filter((row) => String(row.model || '') === model.id)
      .map((row) => {
        const unit = unitOf(model, row, extensions, opts);
        const file = model.provisioning.filename(unit.mac || '');
        return {
          ...unit,
          file: unit.mac
            ? {
                name: file,
                downloadUrl: `/api/adapters/${unit.id}/provisioning`,
                // A unit can only fetch this when a provisioning token exists; the
                // path carries it because the device has no session to present.
                deviceUrl: provisioningToken ? `/provision/${provisioningToken}/${file}` : null
              }
            : null
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    return {
      id: model.id,
      label: model.label,
      vendor: model.vendor,
      kind: model.kind,
      lines: model.lines,
      lineLabels: model.lineLabels,
      blurb: model.blurb,
      setup: model.setup,
      format: model.provisioning.extension,
      count: units.length,
      units
    };
  });

  return {
    sipHost: opts.sipHost,
    sipPort: opts.sipPort,
    // The page cannot invent an address, so it is told the fallback is unusable and
    // which setting to change.
    sipHostMissing: opts.sipHostMissing,
    sipAddressSetting: SIP_ADDRESS_SETTING,
    models,
    unrecognisedModels: rows.filter((row) => !MODEL_BY_ID.has(String(row.model || ''))).length,
    units: models.reduce((sum, model) => sum + model.count, 0),
    provisioningTokenSet: Boolean(provisioningToken)
  };
}
