/**
 * Telno HT8022026 — provisioning, ours.
 *
 * The platform's Asterisk-era templates are not used here. A line plan (Cantus
 * aware) is turned into the handset's own configuration, in two forms:
 *
 *   - an HT802 XML file the device can fetch and apply by itself, and
 *   - a set of parameters the console can push over the device API and then
 *     read back to prove what landed.
 *
 * Every parameter carries `verified`: true only when this console has observed
 * the number and the field it drives on a live HT802 (firmware 1.0.21.4).
 * `false` means the number is recorded but not proven — the console says so
 * instead of implying certainty.
 */

import { evidenceFor } from './evidence.mjs';

/** The two analogue ports on the HT802. */
export const PORTS = [1, 2];

/**
 * Field table. `pvalue` is a function of the port because mapping is per-port;
 * returning null means "no number established for this port yet".
 */
export const FIELDS = [
  {
    // This ATA's two FXS pages name their own account fields: port 1 uses P35/P36/P34/P3
    // and port 2 uses P735/P736/P734/P703. The DP750's account family (P4060, P4090,
    // P4150 …) does not exist here, and neither does a profile pointer — the server is
    // held per port (P47/P747).
    key: 'server',
    label: 'Primary SIP server',
    pvalue: (port) => (port === 1 ? 'P47' : 'P747'),
    evidence: 'Primary SIP Server on each FXS port page',
    secret: false,
  },
  {
    key: 'proxy',
    label: 'Outbound proxy',
    pvalue: (port) => (port === 1 ? 'P48' : 'P748'),
    evidence: 'Outbound Proxy on each FXS port page',
    secret: false,
  },
  {
    key: 'userId',
    label: 'SIP user ID',
    pvalue: (port) => (port === 1 ? 'P35' : 'P735'),
    evidence: 'SIP User ID on each FXS port page',
    secret: false,
  },
  {
    key: 'authId',
    label: 'Authenticate ID',
    pvalue: (port) => (port === 1 ? 'P36' : 'P736'),
    evidence: 'Authenticate ID on each FXS port page',
    secret: false,
  },
  {
    key: 'password',
    label: 'Authenticate password',
    pvalue: (port) => (port === 1 ? 'P34' : 'P734'),
    evidence: 'Authenticate Password on each FXS port page; this firmware masks it on read',
    secret: true,
  },
  {
    key: 'displayName',
    label: 'Display name',
    pvalue: (port) => (port === 1 ? 'P3' : 'P703'),
    evidence: 'Name on each FXS port page',
    secret: false,
  },
  {
    key: 'enable',
    label: 'Port enabled',
    pvalue: (port) => (port === 1 ? 'P271' : 'P401'),
    evidence: 'Account Active on each FXS port page; the console reads it but does not write it',
    secret: false,
  },
];

/** Where the console pushes each field, for a given port. */
/**
 * Where the console pushes each field, for a given port.
 *
 * `verified` and its evidence come from the one ledger in `evidence.mjs`, never from
 * this table: a parameter can only be called proven in one place, or the plan preview
 * and the file handed to the handset end up disagreeing about it.
 */
export function parameterMap(port) {
  const out = {};
  for (const field of FIELDS) {
    const pvalue = field.pvalue(port);
    if (!pvalue) continue;
    const record = evidenceFor(pvalue);
    out[field.key] = {
      pvalue,
      verified: record.verified,
      evidence: record.evidence,
      label: field.label,
      secret: field.secret,
    };
  }
  return out;
}

const TRANSPORTS = new Set(['udp', 'tcp', 'tls']);

/** A line plan: the accounts this product is willing to put on an ATA. */
export function normalisePlan(raw, { registrar, port, transport } = {}) {
  const problems = [];
  const lines = [];
  const block = (entry) => problems.push({ severity: 'block', ...entry });

  // Ports removed from this console. They are not lines, but an apply still has to
  // act on them: the port's own enable parameter is what takes it out of service
  // without touching a credential this console cannot read back.
  const disabled = [...new Set((Array.isArray(raw?.disabledPorts) ? raw.disabledPorts : []).map(Number))]
    .filter((entry) => PORTS.includes(entry))
    .sort((a, b) => a - b);

  const input = Array.isArray(raw?.lines) ? raw.lines : [];
  if (input.length > PORTS.length) {
    block({ field: 'lines', message: `The HT802 has ${PORTS.length} analogue ports; the plan has ${input.length} lines.` });
  }

  for (const [index, line] of input.entries()) {
    const port2 = Number(line.port ?? index + 1);
    if (!PORTS.includes(port2)) {
      block({ field: `lines[${index}].port`, message: `Port ${line.port} does not exist on an HT802 (1–${PORTS.length}).` });
      continue;
    }
    const user = String(line.user ?? line.userId ?? '').trim();
    if (!user) {
      block({ field: `lines[${index}].user`, message: 'A line needs a SIP user ID.' });
      continue;
    }
    const linePort = Number(line.sipPort ?? port ?? 5060);
    const lineTransport = String(line.transport ?? transport ?? 'udp').toLowerCase();
    if (!TRANSPORTS.has(lineTransport)) {
      block({ field: `lines[${index}].transport`, message: `Unknown transport "${line.transport}".` });
      continue;
    }
    lines.push({
      port: port2,
      label: String(line.label ?? line.name ?? user).slice(0, 64),
      server: String(line.server ?? registrar ?? '').trim(),
      proxy: String(line.proxy ?? '').trim(),
      user,
      authId: String(line.authId ?? user).trim(),
      password: String(line.password ?? ''),
      transport: lineTransport,
      sipPort: linePort,
      voicemail: String(line.voicemail ?? '*97').trim(),
      // What the port is for. `fax` is the only value the console acts on: it adds the
      // fax parameters discovered from the unit (see fax.mjs) and nothing else.
      uses: String(line.uses ?? '').trim().toLowerCase(),
    });
  }

  const duplicated = lines.map((l) => l.port).filter((p, i, all) => all.indexOf(p) !== i);
  if (duplicated.length) {
    block({ field: 'lines', message: `Port ${duplicated[0]} appears more than once in the plan.` });
  }
  if (lines.length && !lines.every((l) => l.server)) {
    block({ field: 'server', message: 'No SIP server: set SIP_REGISTRAR or a server per line.' });
  }
  for (const line of lines) {
    if (!line.password) {
      problems.push({ severity: 'block', field: `port ${line.port}.password`, message: 'No SIP password on this line.' });
    }
    // The console only writes what it can address on this firmware. A field it
    // cannot address is skipped and reported, not guessed at.
    const map = parameterMap(line.port);
    for (const [key, label] of [['server', 'SIP server'], ['userId', 'SIP user ID']]) {
      if (map[key]) continue;
      problems.push({
        severity: 'skip',
        field: `port ${line.port}.${key}`,
        message: `No ${label} parameter is established for port ${line.port} on this firmware; that field is skipped rather than guessed.`,
      });
    }
  }

  // A configured line always wins over a stale removal marker, so re-adding a port
  // needs one write to `lines` and no second write to forget the marker.
  const configured = new Set(lines.map((line) => line.port));
  return { lines, problems, disabled: disabled.filter((entry) => !configured.has(entry)) };
}

/** The value a plan field takes from a line. */
const lineValue = (line, key) => {
  if (key === 'userId') return line.user;
  if (key === 'displayName') return line.displayName ?? line.label;
  if (key === 'enable') return '1';
  return line[key];
};

/** The pvalues a line turns into, for one port. */
export function valuesForLine(line) {
  const map = parameterMap(line.port);
  const values = {};
  const applied = [];
  for (const [key, target] of Object.entries(map)) {
    const value = lineValue(line, key);
    if (value === undefined || value === '') continue;
    values[target.pvalue] = String(value);
    applied.push({ key, pvalue: target.pvalue, verified: target.verified, label: target.label, secret: target.secret });
  }
  return { values, applied };
}

/** Everything the plan writes, flattened for a single API call. */
export function valuesForPlan(plan) {
  const values = {};
  const applied = [];
  for (const line of plan.lines) {
    const one = valuesForLine(line);
    Object.assign(values, one.values);
    applied.push({ port: line.port, fields: one.applied });
  }
  // A removed port is switched off by its own enable parameter. Nothing else is
  // written: the password is not ours to blank, and the credentials stay on the
  // handset until someone puts a line back on that port.
  for (const port of plan.disabled ?? []) {
    if (plan.lines.some((line) => line.port === port)) continue;
    const enable = parameterMap(port).enable;
    if (!enable) continue;
    values[enable.pvalue] = '0';
    applied.push({
      port,
      cleared: true,
      fields: [{ key: 'enable', pvalue: enable.pvalue, verified: enable.verified, label: enable.label, secret: false, cleared: true }],
    });
  }
  return { values, applied };
}

const xmlEscape = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

/**
 * The HT802 XML provisioning document.
 *
 * Shape: <gs_provision><mac/><config><Pxx>value</Pxx></config></gs_provision>.
 * Parameters whose number is only conventional are still written — the handset
 * needs them to register — but they are listed in the header comment so nobody
 * mistakes the file for something that was validated field by field.
 */
export function buildXml(plan, { mac = '', product = 'Telno HT8022026', extra = {} } = {}) {
  const { values, applied } = valuesForPlan(plan);
  // Parameters a fax line adds (see fax.mjs) are merged here rather than in the plan,
  // because they come from the unit's own discovery file, not from the line table.
  Object.assign(values, extra ?? {});
  const unverified = applied.flatMap((entry) =>
    entry.fields.filter((f) => !f.verified).map((f) => `port ${entry.port} ${f.label} (${f.pvalue})`)
  );
  // Parameters passed in `extra` are in the file too — the provisioning-maintenance
  // values and any discovered fax fields — so they are named by the same rule rather
  // than hiding behind a header that only counted the plan.
  for (const key of Object.keys(extra ?? {})) {
    const record = evidenceFor(key);
    if (!record.verified) unverified.push(`${record.label} (${key})`);
  }
  const keys = Object.keys(values).sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)));
  const body = keys.map((key) => `    <${key}>${xmlEscape(values[key])}</${key}>`).join('\n');
  const header = [
    `Generated by ${product}.`,
    unverified.length
      ? `Conventional parameters (not individually verified on a live unit): ${unverified.join(', ')}.`
      : 'All parameters verified against a live unit.',
  ];

  return `<?xml version="1.0" encoding="UTF-8" ?>
<!--
  ${header.join('\n  ')}
-->
<gs_provision version="1">
  <mac>${xmlEscape(String(mac).replace(/[:.-]/g, '').toUpperCase())}</mac>
  <config version="1">
${body}
  </config>
</gs_provision>
`;
}

/** What a plan would change, with secrets masked, for a preview screen. */
export function describe(plan) {
  return plan.lines.map((line) => {
    const map = parameterMap(line.port);
    return {
      port: line.port,
      label: line.label,
      transport: line.transport,
      sipPort: line.sipPort,
      voicemail: line.voicemail,
      fields: FIELDS.map((field) => {
        const target = map[field.key];
        const value = lineValue(line, field.key);
        return {
          key: field.key,
          label: field.label,
          pvalue: target?.pvalue ?? 'unmapped',
          verified: Boolean(target?.verified),
          mapped: Boolean(target),
          value: field.secret ? (value ? '••••••' : '') : value ?? '',
        };
      }),
    };
  });
}
