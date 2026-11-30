/**
 * Vendor provisioning files, in the schema each vendor actually parses.
 *
 * Every parameter id here comes from a source that documents it for that model
 * family, and the source is named in the comment beside it. Nothing is inferred
 * from a neighbouring model: Grandstream's own generator guide warns that DP models
 * use different parameters for the same option, and the DP750 turns out to be the
 * clearest case — the SIP server lives on a profile (P47) while the credentials
 * live on a DECT account (P4060/P4090/P4120/P4180), which is nothing like the
 * HT802's per-port blocks.
 *
 * Sources
 *  - FusionPBX `resources/templates/provision/grandstream/ht802/{$mac}.xml`, whose
 *    every element is labelled with its meaning, for the HT802 port 1 and port 2
 *    codes below; and the matching `dp750/{$mac}.xml` for the DP750.
 *  - Grandstream "XML Configuration File Generator User Guide", which lists the
 *    basic account set as P271/P270/P47/P35/P36/P34/P3 and shows the
 *    `<gs_provision version="1"><config version="2">` envelope.
 *  - Grandstream "SIP Device Provisioning Guide" for the envelope, the `<mac>`
 *    element and the file naming `cfgxxxxxxxxxxxx.xml`.
 *  - Yealink "Administrator's Guide for SIP-T2/T3/T4/T5/CP920", whose MAC-Oriented
 *    CFG example is exactly the account.1.* block written below, with the
 *    `#!version:1.0.0.1` first line and a `<mac>.cfg` filename.
 *
 * Deliberately absent: anything not confirmed for the model. That is why there is
 * no transport selector or outbound-proxy switch in the Yealink file and no codec
 * list anywhere — the units' own defaults apply instead of a guess.
 */
import { SIP_ADDRESS_SETTING, adapterModel, isLoopbackHost, normaliseMac, resolvedLines } from './adapters.js';

const escapeXml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const serverValue = (host, port) => (port ? `${host}:${port}` : host);

function grandstreamEnvelope(mac, parameters) {
  const body = parameters
    .map(([code, value, comment]) => `${comment ? `    <!-- ${comment} -->\n` : ''}    <${code}>${escapeXml(value)}</${code}>`)
    .join('\n');
  return [
    '<?xml version="1.0" encoding="UTF-8" ?>',
    '<gs_provision version="1">',
    `  <mac>${escapeXml(mac)}</mac>`,
    '  <config version="1">',
    body,
    '  </config>',
    '</gs_provision>',
    ''
  ].join('\n');
}

/**
 * HT802: one block per FXS port, port 1 on the P271 family and port 2 on P401's.
 * A port with no extension is switched off rather than left pointing at whatever
 * the unit had before.
 */
function ht802File({ mac, lines, sipHost, sipPort }) {
  const parameters = [];
  const ports = [
    { line: lines[0], codes: { active: 'P271', name: 'P270', server: 'P47', user: 'P35', auth: 'P36', password: 'P34', display: 'P3' } },
    { line: lines[1], codes: { active: 'P401', server: 'P747', user: 'P735', auth: 'P736', password: 'P734', display: 'P703' } }
  ];

  for (const { line, codes } of ports) {
    const port = line.index + 1;
    if (!line.extension) {
      parameters.push([codes.active, '0', `FXS port ${port}: no extension, so the port stays off`]);
      continue;
    }
    parameters.push([codes.active, '1', `FXS port ${port}: account active`]);
    if (codes.name) parameters.push([codes.name, line.name || line.extension, `FXS port ${port}: account name`]);
    parameters.push([codes.server, serverValue(sipHost, sipPort), `FXS port ${port}: primary SIP server`]);
    parameters.push([codes.user, line.extension, `FXS port ${port}: SIP user ID`]);
    parameters.push([codes.auth, line.extension, `FXS port ${port}: authenticate ID`]);
    parameters.push([codes.password, line.secret, `FXS port ${port}: authenticate password`]);
    parameters.push([codes.display, line.name || line.extension, `FXS port ${port}: display name`]);
  }

  return grandstreamEnvelope(mac, parameters);
}

/**
 * DP750: the base registers through a profile, and each DECT account carries the
 * credentials that profile dials out with. Both halves are required — a profile
 * with no account is a base that comes up and never registers.
 */
function dp750File({ mac, lines, sipHost, sipPort, unitName }) {
  const line = lines[0];
  const parameters = [
    ['P27001', unitName || `DP750-${mac}`, 'base station name']
  ];

  if (!line.extension) {
    parameters.push(['P271', '0', 'profile 1 active: no extension, so nothing is registered']);
    return grandstreamEnvelope(mac, parameters);
  }

  parameters.push(
    ['P271', '1', 'profile 1 active'],
    ['P47', serverValue(sipHost, sipPort), 'profile 1: primary SIP server'],
    // DECT SIP account 1. The handset settings are inherited from here, which is
    // why a handset never needs its own file.
    ['P4060', line.extension, 'DECT SIP account 1: SIP user ID'],
    ['P4090', line.extension, 'DECT SIP account 1: authenticate ID'],
    ['P4120', line.secret, 'DECT SIP account 1: password'],
    ['P4180', line.name || line.extension, 'DECT SIP account 1: SIP name'],
    ['P4595', '1', 'DECT SIP account 1: active'],
    ['P27020', line.name || line.extension, 'handset 1: name on the display']
  );

  return grandstreamEnvelope(mac, parameters);
}

/** T54W: the MAC-Oriented CFG file, one account block, Yealink's own key names. */
function t54wFile({ lines, sipHost, sipPort }) {
  const line = lines[0];
  const rows = ['#!version:1.0.0.1'];
  if (!line.extension) {
    rows.push('# No extension on this adapter, so account 1 is left disabled.', 'account.1.enable = 0', '');
    return rows.join('\n');
  }
  rows.push(
    `# Provisioned by the Asterisk console for ${line.name || line.extension}.`,
    'account.1.enable = 1',
    `account.1.label = ${line.extension}`,
    `account.1.display_name = ${line.name || line.extension}`,
    `account.1.user_name = ${line.extension}`,
    `account.1.auth_name = ${line.extension}`,
    `account.1.password = ${line.secret}`,
    `account.1.sip_server.1.address = ${sipHost}`,
    `account.1.sip_server.1.port = ${sipPort}`,
    ''
  );
  return rows.join('\n');
}

/**
 * The file one unit should fetch, or a refusal that says why not.
 *
 * A file is never produced for a row whose MAC cannot be parsed, because the
 * filename is how a device recognises its own config.
 */
export function buildProvisioningFile({ modelId, row, extensions = [], sipHost = '', sipPort = 5060 }) {
  const model = adapterModel(modelId || row?.model);
  if (!model) return { ok: false, error: `No provisioning format for model '${modelId || row?.model}'` };
  const mac = normaliseMac(row?.mac);
  if (!mac) return { ok: false, error: 'This adapter has no usable MAC address, so no file can be named after it' };
  if (!sipHost) {
    return { ok: false, error: `No SIP address to write: set ${SIP_ADDRESS_SETTING}, or reach the console by its LAN address` };
  }
  // A file naming 127.0.0.1 is worse than no file: the unit accepts it, registers
  // nowhere, and the fault looks like the switch rather than the address.
  if (isLoopbackHost(sipHost)) {
    return {
      ok: false,
      error: `${sipHost} is this machine, not an address a device can reach — set ${SIP_ADDRESS_SETTING}`
    };
  }

  const lines = resolvedLines(model.id, row, extensions);
  const context = { mac, lines, sipHost, sipPort: Number(sipPort) || 5060, unitName: row.name || '' };

  const body =
    model.id === 'ht802' ? ht802File(context) : model.id === 'dp750' ? dp750File(context) : t54wFile(context);

  return {
    ok: true,
    model: model.id,
    filename: model.provisioning.filename(mac),
    contentType: model.provisioning.contentType,
    body
  };
}

/** Look an adapter up by the name a device asks for: cfg<mac>.xml or <mac>.cfg. */
export function macFromFilename(filename) {
  const name = String(filename || '').toLowerCase();
  const match = name.match(/^(?:cfg)?([0-9a-f]{12})\.(xml|cfg)$/);
  return match ? match[1].toUpperCase() : '';
}
