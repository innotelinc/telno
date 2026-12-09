/**
 * Telno T54W2026 provisioning — ours, not the vendor's.
 *
 * The platform ships a Yealink template that writes a SIP account and a
 * heartbeat token; this replaces it. The differences are deliberate:
 *
 *  - the template is generated from this product's own configuration (voice
 *    path, branding, lines) so there is one source of truth, and the file we
 *    serve is the file the console shows;
 *  - it says out loud what it cannot do. The handset registers over SIP; the
 *    Cantus fields describe where that layer hands the call on, and the file
 *    names a gateway when one is configured instead of implying the phone can
 *    speak Cantus itself;
 *  - no inherited branding. Nothing here cites a distributor, a carrier or a
 *    device vendor — every label is the operator's.
 *
 * Only documented Yealink `key = value` autoprovision keys are emitted, so the
 * file stays valid on the handset's own parser.
 */

const TRANSPORTS = { udp: 0, tcp: 1, tls: 2, dns_srv: 3 };

/**
 * What a key in the operator's autoprovision block may look like.
 * A config line is `key = value`, so a key with `=` or a newline in it would write a
 * second setting the operator never asked for.
 */
const CFG_KEY = /^[A-Za-z0-9_.\-\[\]]{1,80}$/;

const clean = (value, fallback = '') => String(value ?? fallback).replace(/[\r\n]+/g, ' ').trim();

/** Codec stack in the order the phone should prefer them. */
const DEFAULT_CODECS = ['PCMU', 'PCMA', 'G722', 'opus'];

function accountBlock(account, index, voice) {
  const n = Number(account.account ?? index + 1);
  const registrar = clean(account.registrar, voice.registrar);
  const port = Number(account.port ?? voice.port ?? 5060);
  const transport = String(account.transport ?? voice.transport ?? 'udp').toLowerCase();
  const extension = clean(account.extension);
  const lines = [
    `account.${n}.enable = 1`,
    `account.${n}.label = ${clean(account.label, extension || `Line ${n}`)}`,
    `account.${n}.display_name = ${clean(account.displayName, clean(account.label, extension))}`,
    `account.${n}.user_name = ${extension}`,
    `account.${n}.auth_name = ${clean(account.authName, extension)}`,
    `account.${n}.password = ${clean(account.password)}`,
    `account.${n}.sip_server.1.address = ${registrar}`,
    `account.${n}.sip_server.1.port = ${port}`,
    // 0 = UDP. A handset pointed at a port the switch never opened registers
    // forever and reports nothing, so transport and port travel together.
    `account.${n}.sip_server.1.transport = ${TRANSPORTS[transport] ?? 0}`,
  ];
  if (account.outboundProxy) lines.push(`account.${n}.outbound_proxy.1.address = ${clean(account.outboundProxy)}`);
  if (account.displayExtension === false) lines.push(`account.${n}.display_extension = 0`);

  const codecs = Array.isArray(account.codecs) && account.codecs.length ? account.codecs : DEFAULT_CODECS;
  codecs.forEach((codec, i) => {
    lines.push(`account.${n}.codec.${i + 1}.enable = 1`);
    lines.push(`account.${n}.codec.${i + 1}.payload_type = ${codec}`);
    lines.push(`account.${n}.codec.${i + 1}.priority = ${i + 1}`);
  });
  // Slots above the configured count stay off rather than inheriting a default.
  for (let i = codecs.length + 1; i <= Math.max(codecs.length + 1, 8); i += 1) {
    lines.push(`account.${n}.codec.${i}.enable = 0`);
  }
  return lines.join('\n');
}

export function voicePathComment(voice) {
  const lines = [
    '# ---------------------------------------------------------------',
    '# Voice path',
    `#   handset signalling : SIP/${String(voice.transport ?? 'udp').toUpperCase()} -> ${voice.registrar || '(no registrar configured)'}:${voice.port ?? 5060}`,
  ];
  if (voice.cantusRelay || voice.cantusNode) {
    lines.push(`#   cantus relay       : ${voice.cantusRelay || '(not set)'}`);
    lines.push(`#   cantus node        : ${voice.cantusNode || '(not set)'}`);
    lines.push('#   Cantus is not SIP: one UDP socket, typed capabilities, no SDP and');
    lines.push('#   no RTP. This handset cannot register to a Cantus node directly.');
    lines.push(
      voice.gateway
        ? `#   Calls cross at      : ${voice.gateway} (SIP <-> Cantus gateway)`
        : '#   Calls cross at      : no gateway configured — Cantus-terminated numbers are not reachable from this handset.'
    );
  } else {
    lines.push('#   backend            : SIP registrar only');
  }
  lines.push('# ---------------------------------------------------------------');
  return lines.join('\n');
}

/**
 * Build the `.cfg` a T54W fetches by MAC.
 * Returns the body, a masked preview for the UI, and anything the operator
 * should fix before pointing a phone at it.
 */
export function buildConfig({ device = {}, accounts = [], disabledAccounts = [], voice = {}, localTime = {}, provisioning = {}, brand = {}, settings = {}, publicUrl = '' } = {}) {
  const warnings = [];
  const mac = clean(device.mac).replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  const usable = accounts.filter((account) => clean(account.extension));
  // A removed line is not simply omitted: leaving its keys out of the file does
  // not clear anything on the handset, which keeps the account it already has.
  // The file says enable = 0 for that slot so the next fetch is what turns it
  // off. A slot that has been configured again is enabled by its own block, so
  // the two can never contradict each other.
  const configured = new Set(usable.map((account) => Number(account.account ?? 0)));
  const disabled = [...new Set((Array.isArray(disabledAccounts) ? disabledAccounts : []).map(Number))]
    .filter((n) => Number.isInteger(n) && n >= 1 && n <= 16 && !configured.has(n))
    .sort((a, b) => a - b);

  if (!mac) warnings.push({ level: 'danger', text: 'This device has no MAC, so no phone can fetch this file by MAC.' });
  if (!usable.length) warnings.push({ level: 'warn', text: 'No SIP line is configured: the file only sets provisioning and time.' });
  if (!voice.registrar && usable.length) {
    warnings.push({ level: 'danger', text: 'No SIP registrar configured, so every line would register to an empty address.' });
  }
  if (String(voice.transport ?? '').toLowerCase() === 'udp' && Number(voice.port) === 5061) {
    warnings.push({ level: 'warn', text: 'UDP on 5061 is not a real listener: use 5060 for UDP or 5061 with TLS.' });
  }
  const seen = new Set();
  // One finding, not one per line: five lines without a password is a single
  // thing an operator has to fix, and reporting it five times made the screen
  // look broken while saying nothing extra.
  const noPassword = [];
  for (const account of usable) {
    const id = Number(account.account ?? 0);
    if (id < 1 || id > 16) warnings.push({ level: 'danger', text: `Account number ${id} is outside the phone's 1..16 range.` });
    if (seen.has(id)) warnings.push({ level: 'danger', text: `Account ${id} is defined twice; the phone keeps only one.` });
    seen.add(id);
    if (!clean(account.password)) noPassword.push(id);
  }
  if (noPassword.length === 1) {
    warnings.push({ level: 'warn', text: `Account ${noPassword[0]} has no password, so registration will fail.` });
  } else if (noPassword.length > 1) {
    warnings.push({
      level: 'warn',
      text: `${noPassword.length} accounts have no password (${noPassword.join(', ')}), so those lines will not register.`,
    });
  }

  const header = [
    `# ${clean(brand.product, 'Telno T54W2026')} provisioning`,
    `# generated : ${new Date().toISOString()}`,
    `# device    : ${clean(device.name, 'T54W')} (${mac ? mac.match(/../g)?.join(':') : 'no MAC'})`,
    `# model     : ${clean(device.model, 'T54W')}  firmware ${clean(device.firmware, 'unknown')}`,
    `# operator  : ${clean(brand.name, 'Telno')} — ${clean(brand.vendor, 'Innotel Labs')}`,
    '',
    '# -- lines ------------------------------------------------------',
  ].join('\n');

  const blocks = usable.map((account, index) => accountBlock(account, index, voice));
  if (!blocks.length) blocks.push('# No line configured. Add one on the console’s Lines screen.');
  const removed = disabled.length
    ? ['', '# -- removed in this console ---------------------------------------', ...disabled.map((n) => `account.${n}.enable = 0`)]
    : [];

  const autoProvision = [
    '',
    '# -- zero-touch -------------------------------------------------',
    // Yealink's documented autoprovision family is `static.auto_provision.*`.
    // The unprefixed names are not keys this firmware recognises: it answers a
    // read of them with `error_invalid_cfg_info`.
    `static.auto_provision.server.url = ${publicUrl || `${provisioning.publicUrl || ''}`}`,
    'static.auto_provision.mode = 1',
    'static.auto_provision.pnp.enable = 1',
    'static.auto_provision.repeat.enable = 1',
    `static.auto_provision.repeat.minutes = ${Number(provisioning.repeatMinutes ?? 60)}`,
  ].join('\n');

  // The zone comes from the deployment (`LOCAL_TIME_ZONE`, `LOCAL_TIME_ZONE_NAME`),
  // not from this file. It used to be the constant `+0` here, which shipped UTC to
  // every new handset and only the operator's own Settings block corrected it — per
  // phone, after somebody noticed the clock. An unset zone emits no key at all, so a
  // console that has not been told where the phones are does not assert a wrong one.
  const zone = clean(localTime.zone);
  const zoneName = clean(localTime.name);
  const time = [
    '',
    '# -- time -------------------------------------------------------',
    'local_time.ntp_server1 = pool.ntp.org',
    'local_time.ntp_server2 = time.cloudflare.com',
    ...(zone ? [`local_time.time_zone = ${zone}`] : []),
    ...(zoneName ? [`local_time.time_zone_name = ${zoneName}`] : []),
    'local_time.summer_time = 2',
    'lang.gui = 1',
  ].join('\n');

  // Only keys this template can stand behind. There is no documented
  // autoprovision key for the handset's LCD logo or web title, so branding is
  // applied where it is real: the line labels above, and the account/display
  // names the screen shows. The logo is a device resource an operator uploads
  // once; pretending a config key covers it would ship a line that does nothing.
  const branding = [
    '',
    '# -- identity ---------------------------------------------------',
    `# Operator identity on this handset: ${clean(brand.name, 'Telno')} (${clean(brand.vendor, 'Innotel Labs')}).`,
    '# It reaches the screen through the line labels and display names above.',
    '# The LCD logo and the web login page are device resources, not config keys:',
    '# they are replaced once per handset, not by this file.',
  ].join('\n');

  // Whatever the operator set in the console's Settings page. Emitted last, so a
  // key here can override the defaults above — that is the point of editing it.
  const operator = Object.entries(settings ?? {})
    .filter(([key]) => CFG_KEY.test(key))
    .map(([key, value]) => `${key} = ${clean(value)}`);
  const operatorBlock = operator.length
    ? ['', '# -- operator settings ------------------------------------------', ...operator].join('\n')
    : '';

  const body = [header, ...blocks, ...removed, voicePathComment({ ...voice, registrar: voice.registrar }), autoProvision, time, operatorBlock, branding]
    .filter(Boolean)
    .join('\n') + '\n';

  return {
    mac: mac ? mac.match(/../g)?.join(':') : '',
    fileName: `${mac ? mac.toLowerCase() : 'unknown'}.cfg`,
    contentType: 'text/plain; charset=utf-8',
    body,
    masked: maskSecrets(body),
    accounts: usable.length,
    warnings,
  };
}

/** Passwords never reach the browser, not even in a preview. */
export function maskSecrets(text) {
  // `[ \t]` and not `\s`: `\s` spans newlines, so a match would swallow the
  // line break and push the masked value onto the next line.
  return String(text).replace(/^([ \t]*account\.\d+\.password[ \t]*=[ \t]*)(.*)$/gm, (_match, prefix, value) => {
    const secret = String(value).trim();
    if (!secret) return `${prefix}(not set)`;
    return `${prefix}${'\u2022'.repeat(Math.min(12, Math.max(4, secret.length)))}`;
  });
}

/** A stable, non-guessable URL for one handset when PROVISION_TOKEN is set. */
export function provisionUrl(base, mac, token) {
  const path = `/provision/${String(mac).replace(/[^0-9A-Fa-f]/g, '').toLowerCase()}.cfg`;
  if (!token) return `${base}${path}`;
  const url = new URL(`${base}${path}`);
  url.searchParams.set('t', token);
  return url.toString();
}
