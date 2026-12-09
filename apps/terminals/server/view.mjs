/**
 * Shaping.
 *
 * The phone's API is a configuration dump: string enums, flattened keys, and
 * three different spellings of the same field. Everything the browser sees is
 * built here, so the UI never has to know that `wui.device.bSupportWifi` is a
 * string or that a call's direction lives in a `type` of "1".."4".
 *
 * Every mapping below is derived from the vendor's own bundles (the `m.c` call
 * log enum and the account status field), not guessed.
 */

const CALL_TYPES = {
  1: { direction: 'dialed', label: 'Outgoing' },
  2: { direction: 'received', label: 'Received' },
  3: { direction: 'missed', label: 'Missed' },
  4: { direction: 'forwarded', label: 'Forwarded' },
};

const yes = (value) => value === true || value === '1' || value === 1;

/** "712167" seconds -> { seconds, label: "8d 5h" }. */
export function uptime(seconds) {
  const total = Number(seconds);
  if (!Number.isFinite(total) || total < 0) return { seconds: 0, label: 'unknown' };
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const label = days > 0 ? `${days}d ${hours}h` : hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
  return { seconds: total, label };
}

/** The phone returns `top`-style text; keep only what a status card shows. */
export function memory(text) {
  const clean = String(text ?? '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  const mem = clean.match(/Mem:\s*(\d+)K used,\s*(\d+)K free/);
  const cpu = clean.match(/CPU:\s*([\d.]+)% usr\s*([\d.]+)% sys\s*[\d.]+% nic\s*([\d.]+)% idle/);
  const usedK = mem ? Number(mem[1]) : null;
  const freeK = mem ? Number(mem[2]) : null;
  return {
    usedK,
    freeK,
    usedMb: usedK === null ? null : Math.round(usedK / 1024),
    idlePct: cpu ? Number(cpu[3]) : null,
  };
}

/** "2026.10.27_18.13.16" is the phone's own clock, so it is read as local time. */
export function parsePhoneTime(value) {
  const match = String(value ?? '').match(/^(\d{4})[.\-/](\d{2})[.\-/](\d{2})[ _](\d{2})[.:](\d{2})[.:](\d{2})$/);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const date = new Date(y, mo - 1, d, h, mi, s);
  return Number.isNaN(date.getTime()) ? null : date;
}

const durationSeconds = (value) => {
  const match = String(value ?? '').match(/^(\d+):(\d+):(\d+)$/);
  return match ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : 0;
};

/**
 * The handset's own account status vocabulary, taken from the vendor bundle
 * (`transAccountStatus`): 0 disabled, 1 registering, 2 registered, 3 register
 * failed, 6 inexistence. Codes -1/4/7/8/9/10 are reported as "registering",
 * and 5/11 as "registered". Reading any of them as a boolean would label a
 * failed registration as success.
 */
const ACCOUNT_STATUS = {
  0: { key: 'disabled', label: 'Disabled' },
  1: { key: 'registering', label: 'Registering' },
  2: { key: 'registered', label: 'Registered' },
  3: { key: 'failed', label: 'Register failed' },
  6: { key: 'inexistence', label: 'No account' },
};

function accountStatus(raw) {
  const code = String(raw ?? '0');
  if (['-1', '4', '7', '8', '9', '10'].includes(code)) return ACCOUNT_STATUS[1];
  if (['5', '11'].includes(code)) return ACCOUNT_STATUS[2];
  return ACCOUNT_STATUS[code] ?? { key: 'unknown', label: 'Unknown' };
}

/** Lines: the phone reports 16 account slots whether or not they are used. */
export function lines(info) {
  const list = Array.isArray(info?.['account.info']) ? info['account.info'] : [];
  return list.map((row) => {
    const extension = String(row.userName ?? '').trim();
    const server = String(row.sipServer ?? '').trim();
    const status = String(row.status ?? '0');
    const state = accountStatus(status);
    return {
      id: String(row.id ?? ''),
      label: String(row.label ?? '').trim(),
      displayName: String(row.displayName ?? '').trim(),
      extension,
      server,
      type: String(row.type ?? 'sip'),
      statusKey: state.key,
      statusLabel: state.label,
      registered: state.key === 'registered',
      failed: state.key === 'failed',
      // A slot with no extension is not "unregistered", it is simply empty —
      // showing it as a failure would be a lie an operator has to debug.
      used: Boolean(extension || server || String(row.label ?? '').trim()),
      status,
    };
  });
}

/** Only the lines an operator cares about: those with anything configured. */
export const usedLines = (all) => all.filter((line) => line.used);

/**
 * Every MAC that names this one unit, as bare hex digits.
 *
 * A T54W has two factory MACs: the wired interface's, which the phone reports as
 * its own, and the Wi-Fi interface's, which is the one an inventory records when
 * the phone is on Wi-Fi. That is this estate's T54W, so both are reported instead
 * of letting the estate link look like the row belongs to another unit.
 */
function deviceMacs(wui) {
  const out = [];
  for (const raw of [wui['network.common.mac'], wui['wui.device.mac'], wui['network.common.wifimac']]) {
    const value = String(raw ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
    if (value.length === 12 && !out.includes(value)) out.push(value);
  }
  return out;
}

export function device(info) {
  const wui = info ?? {};
  return {
    model: String(wui['wui.device.phoneName'] ?? wui['system.devname'] ?? 'T54W'),
    firmware: String(wui['wui.device.firmware'] ?? wui['system.version.firmware'] ?? ''),
    hardware: String(wui['wui.device.hardware'] ?? wui['system.version.hardware'] ?? ''),
    mac: String(wui['network.common.mac'] ?? wui['wui.device.mac'] ?? '').toUpperCase(),
    // The Wi-Fi interface's MAC, and the set of MACs this unit is known by.
    wifiMac: String(wui['network.common.wifimac'] ?? '').toUpperCase(),
    macs: deviceMacs(wui),
    serial: String(wui['network.common.machineid'] ?? ''),
    productId: String(wui['system.productid'] ?? ''),
    name: String(wui['wui.common.loginNote'] ?? '').trim(),
    vendorLink: String(wui['wui.common.logoLink'] ?? ''),
    supportsWifi: yes(wui['wui.device.bSupportWifi']),
    supportsBluetooth: yes(wui['wui.device.bSupportBlueTooth']),
    colorScreen: yes(wui['wui.device.bColorScreenPhone']),
    localTime: String(wui['system.localtime'] ?? ''),
    uptime: uptime(wui['system.powerontime']),
    loggedInUser: String(wui['wui.common.loginUser'] ?? ''),
  };
}

export function network(info) {
  const host = String(info?.['network.ipv4.addr'] ?? '');
  return {
    ip: host,
    gateway: String(info?.['network.ipv4.gateway'] ?? ''),
    mask: String(info?.['network.ipv4.mask'] ?? ''),
    dns: [1, 2, 3, 4].map((n) => String(info?.[`network.ipv4.dns${n}`] ?? '')).filter(Boolean),
    vlanId: String(info?.['network.common.vlanid'] ?? '0'),
    lanType: String(info?.['network.common.networklantype'] ?? ''),
    dhcp: String(info?.['network.ipv4.wantype'] ?? '') === '0',
    ipv6: String(info?.['network.ipv6.fulladdr'] ?? ''),
  };
}

/** Call log rows, joined against the phone's number -> name map. */
export function calls(raw, contacts = {}, lineList = []) {
  const byExtension = new Map();
  for (const line of lineList) {
    if (line.extension) byExtension.set(line.extension, line.label || line.extension);
  }

  // The phone names a party on received and missed rows only, so an outgoing
  // call to a known contact would render as a bare number. One pass over the
  // inbound rows builds the names the log does know about, and every row can
  // then use them. Outgoing rows are skipped deliberately: their
  // `remote_display` holds our own caller ID ("CID:..."), not a name.
  const knownNames = new Map(Object.entries(contacts ?? {}));
  for (const row of raw) {
    if (String(row.type ?? '1') === '1') continue;
    const number = String(row.remote_name ?? '').trim();
    const display = String(row.remote_display ?? '').trim();
    if (!number || !display || display === number || /^CID:/i.test(display)) continue;
    if (!knownNames.has(number)) knownNames.set(number, display);
  }

  return raw.map((row, index) => {
    const type = String(row.type ?? '1');
    const meta = CALL_TYPES[type] ?? { direction: 'unknown', label: 'Call' };
    const number = String(row.remote_name ?? row.remote_display ?? '').trim();
    const display = String(row.remote_display ?? '').trim();
    const incoming = meta.direction !== 'dialed';
    const known = knownNames.get(number);
    const name = known && known !== number
      ? String(known)
      : incoming && display && display !== number && !/^CID:/i.test(display)
        ? display
        : '';
    const at = parsePhoneTime(row.datetime);
    const lineNumber = String(row.local_name ?? '').trim();
    return {
      id: `${row.datetime ?? ''}-${index}`,
      type,
      direction: meta.direction,
      directionLabel: meta.label,
      number,
      name,
      line: lineNumber,
      lineLabel: byExtension.get(lineNumber) ?? lineNumber,
      at: at ? at.toISOString() : null,
      atLabel: at
        ? at.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })
        : String(row.datetime ?? ''),
      day: at ? at.toISOString().slice(0, 10) : '',
      durationSec: durationSeconds(row.duration),
      durationLabel: String(row.duration ?? '00:00:00'),
      merged: Number(row.number_of_times ?? 0) || 0,
    };
  });
}

export function stats(callRows) {
  const today = new Date().toISOString().slice(0, 10);
  const todayCalls = callRows.filter((row) => row.day === today);
  return {
    today: todayCalls.length,
    todayMissed: todayCalls.filter((row) => row.direction === 'missed').length,
    total: callRows.length,
    talkSecondsToday: todayCalls.reduce((sum, row) => sum + row.durationSec, 0),
  };
}

/**
 * What the phone is actually able to do, stated plainly.
 *
 * Cantus is a different protocol, not a SIP dialect: one UDP socket, typed
 * capabilities, no SDP and no RTP. A T54W can only register over SIP, so a
 * Cantus-only deployment needs a SIP gateway in front of it. The console says
 * that instead of rendering a green "connected" badge over silence.
 */
export function voicePath(voice) {
  const backends = String(voice.backends ?? 'sip')
    .split(',')
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  const cantus = backends.includes('cantus');
  const warnings = [];
  if (cantus && !voice.registrar) {
    warnings.push({
      level: 'danger',
      text: 'Cantus is configured but no SIP registrar is. The T54W speaks SIP only, so it cannot register to a Cantus node directly.',
    });
  }
  if (cantus && voice.registrar && !voice.gateway) {
    warnings.push({
      level: 'warn',
      text: 'Lines register over SIP to the registrar; calls to Cantus-terminated numbers need a SIP-to-Cantus gateway. Set CANTUS_SIP_GATEWAY once that path exists.',
    });
  }
  if (!voice.registrar) {
    warnings.push({
      level: 'warn',
      text: 'No SIP registrar configured: the generated provisioning has no server to register against.',
    });
  }
  return {
    backends,
    cantus,
    registrar: voice.registrar,
    port: voice.port,
    transport: voice.transport,
    relay: voice.cantusRelay,
    node: voice.cantusNode,
    gateway: voice.gateway,
    // The phone's signalling is SIP whatever else is true.
    handsetProtocol: 'SIP',
    warnings,
  };
}
