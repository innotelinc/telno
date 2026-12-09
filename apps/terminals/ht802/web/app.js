/**
 * Telno HT8022026 — console.
 *
 * Same shell, same components and same vocabulary as the T54W console: both
 * render from /ui/console.css, and this file only decides what an operator sees.
 *
 * The rule for what to show: the parameter numbers (P47, P4150) are evidence,
 * not an interface. They are real — they were established against a live unit —
 * so they are kept, one disclosure away, instead of being the table you land on.
 */

const $ = (sel, root = document) => root.querySelector(sel);

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const state = {
  view: 'overview',
  state: null,
  plan: null,
  error: '',
  // Which port card is open for editing, and what has been typed into it.
  editingPort: null,
  draft: { label: '', displayName: '', userId: '' },
  // Whether the inline "Add line" form is open. The plan is the only thing an add
  // changes; Apply to handset writes it.
  adding: false,
  // The one time this page may show the real provisioning URL: after an explicit
  // reveal, for thirty seconds. A repaint keeps it until the deadline passes.
  revealUrl: '',
  revealUntil: 0,
};

const TITLES = {
  overview: ['Overview', 'What this terminal adapter is, and how it is wired'],
  ports: ['Ports', 'The two analogue ports and the SIP account behind each'],
  provisioning: ['Provisioning', 'The line plan this product delivers to the handset'],
  product: ['Product', 'Identity, voice path and what this build claims'],
};

/* ── chrome ────────────────────────────────────────────────────────────── */

function toast(message, tone = 'good') {
  const root = $('#toasts');
  const node = document.createElement('div');
  node.className = `toast ${tone}`;
  node.textContent = message;
  root.append(node);
  setTimeout(() => node.remove(), 4500);
}

async function api(path, options) {
  const response = await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...options });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(body?.error?.message || `Request failed (HTTP ${response.status})`);
  }
  return body;
}

const skeleton = (cards = 3) => `
  <div class="grid cols-3">
    ${Array.from({ length: cards }, () => `
      <div class="card"><div class="card-body">
        <div class="skeleton" style="width:55%"></div>
        <div class="skeleton" style="margin-top:12px;width:80%"></div>
      </div></div>`).join('')}
  </div>`;

const kv = (rows) => `
  <div class="kv">
    ${rows.filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `<div class="kv-row"><span class="k">${esc(key)}</span><span class="v">${value}</span></div>`)
      .join('')}
  </div>`;

const pill = (tone, text) => `<span class="pill ${tone}">${esc(text)}</span>`;

/** A platform timestamp in the reader's own clock, 12-hour like the rest of the UI. */
const clock = (value) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
};

/**
 * The platform's row for this box.
 *
 * Five answers, kept apart: no link, a platform that will not answer, a device the
 * inventory does not have, and the row itself. Only the last one means the estate
 * is tracking this hardware.
 */
function estatePanel(estate = {}) {
  const row = estate.device;
  const beat = estate.heartbeat ?? {};

  if (!estate.configured) {
    return `${kv([['Platform', '<span class="muted">not linked</span>']])}
      <div class="banner info" style="margin:12px 16px 16px">
        <span aria-hidden="true">i</span>
        <div class="banner-body">Set <span class="mono">TELNO_URL</span>, <span class="mono">TELNO_API_KEY</span> and <span class="mono">TELNO_DEVICE_TOKEN</span> to link this console to the Telno estate.</div>
      </div>`;
  }

  return `${kv([
    ['Platform', `<span class="mono">${esc(estate.url)}</span>`],
    ['Device', row ? esc(row.name) : '<span class="muted">not in the estate inventory</span>'],
    ['Site', row?.site ? esc(row.site) : '<span class="muted">—</span>'],
    ['Extension', row?.extension ? `<span class="mono">${esc(row.extension)}</span>` : '<span class="muted">—</span>'],
    ['Status', row ? pill(row.status === 'online' ? 'ok' : row.status === 'faulty' ? 'bad' : '', row.status || 'unknown') : '<span class="muted">—</span>'],
    ['Last seen', row?.lastSeenAt ? clock(row.lastSeenAt) : '<span class="muted">never</span>'],
    ['Check-in', estate.heartbeatEnabled
      ? (beat.ok === false ? pill('bad', 'failed') : beat.at ? pill('ok', 'on') : pill('warn', 'not sent yet'))
      : pill('warn', 'off — no device token')],
  ])}
    ${estate.error ? `<div class="banner bad" style="margin:12px 16px"><span aria-hidden="true">⚠</span><div class="banner-body">${esc(estate.error)}</div></div>` : ''}
    <div class="card-body inline" style="padding-top:0">
      <button class="btn sm" data-estate-checkin ${estate.heartbeatEnabled ? '' : 'disabled'}>Check in now</button>
      <span class="small muted">${beat.at ? `last push ${clock(new Date(beat.at).toISOString())}` : 'no check-in yet'}</span>
    </div>`;
}

/* ── overview ──────────────────────────────────────────────────────────── */

function handsetCard(device) {
  if (!device?.reachable) {
    return `
      <div class="card">
        <div class="card-head"><span class="title">Handset</span><span class="sub">unreachable</span></div>
        <div class="card-body">
          <p class="small muted" style="margin:0 0 8px">The console could not reach ${esc(device?.host ?? 'the device')}.</p>
          <p class="small" style="margin:0">${esc(device?.error ?? 'No response from the device.')}</p>
        </div>
      </div>`;
  }
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Handset</span>
        <span class="sub"><span class="dot ok"></span> reachable</span>
      </div>
      ${kv([
        ['Address', `<span class="mono">${esc(device.ip || device.host)}</span>`],
        ['MAC', `<span class="mono">${esc(device.mac)}</span>`],
        ['Firmware', `<span class="mono">${esc(device.firmware)}</span>`],
        ['Hostname', esc(device.hostname)],
        ['Uptime', esc(device.uptime)],
        ['Time source', `<span class="mono">${esc(device.ntp)}</span>`],
      ])}
    </div>`;
}

/**
 * A port is registered, not registered, or not reported.
 *
 * The HT802's own firmware does not publish registration, so "unknown" is a real
 * answer. Counting it as zero is how a working fax port read "0 of 2".
 */
const portIsUp = (port) => port.registered === true;
const portKnown = (port) => port.registered === true || port.registered === false;
const portTone = (port) => (port.registered === true ? 'ok' : port.registered === false ? 'warn' : '');
const portText = (port) => (port.registered === true ? 'registered' : port.registered === false ? 'not registered' : 'not reported');

function portsCard(ports) {
  const registered = ports.filter(portIsUp).length;
  const known = ports.filter(portKnown).length;
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Ports</span>
        <span class="sub">${known ? `${registered} of ${ports.length || 2} registered` : 'registration not reported'}</span>
      </div>
      ${kv((ports ?? []).map((port) => [
        `Port ${port.port}${port.name ? ` · ${esc(port.name)}` : ''}`,
        port.server ? `<span class="mono">${esc(port.server)}</span> ${pill(portTone(port), portText(port))}` : '<span class="muted">no SIP server</span>',
      ]))}
    </div>`;
}

function voiceCard(voice) {
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Voice path</span>
        <span class="sub">${esc(voice.backends ?? 'sip')}</span>
      </div>
      ${kv([
        ['Registrar', voice.registrar ? `<span class="mono">${esc(voice.registrar)}:${esc(voice.port)}/${esc(voice.transport)}</span>` : '<span class="muted">not configured</span>'],
        ['Cantus relay', voice.cantus?.relay ? `<span class="mono">${esc(voice.cantus.relay)}</span>` : ''],
        ['Cantus node', esc(voice.cantus?.node)],
        ['SIP ⇄ Cantus', voice.cantus?.gateway ? `<span class="mono">${esc(voice.cantus.gateway)}</span>` : voice.usesCantus ? pill('bad', 'no gateway') : ''],
      ])}
      ${voice.usesCantus ? `
        <div class="banner info" style="margin:12px 16px 16px">
          <span aria-hidden="true">i</span>
          <div class="banner-body">Cantus terminates the media; this ATA speaks SIP. Calls cross at the gateway above — the ATA is not a Cantus endpoint.</div>
        </div>` : ''}
    </div>`;
}

function renderOverview() {
  const s = state.state;
  if (!s) return skeleton();
  const ports = s.ports ?? [];
  const registered = ports.filter(portIsUp).length;
  const known = ports.filter(portKnown).length;
  const device = s.device ?? {};

  return `
    <div class="grid cols-3">
      <div class="stat">
        <div class="label">Ports registered</div>
        <div class="value">${known ? registered : '—'}<span class="small muted" style="font-size:15px">/${ports.length || 2}</span></div>
        <div class="foot">${!known ? 'the switch has not reported' : ports.length && registered === ports.length ? 'every line is up' : registered ? 'one line is down' : 'no line registered'}</div>
      </div>
      <div class="stat">
        <div class="label">Firmware</div>
        <div class="value mono" style="font-size:19px">${esc(device.firmware || '—')}</div>
        <div class="foot">${esc(device.hostname || device.mac || 'not reported')}</div>
      </div>
      <div class="stat">
        <div class="label">Uptime</div>
        <div class="value" style="font-size:19px">${esc(device.uptime || '—')}</div>
        <div class="foot">${esc(device.ip || device.host || '—')}</div>
      </div>
    </div>

    <div class="section"><h2>Terminal</h2><span class="hint">what the device reports about itself</span></div>
    <div class="grid cols-3">
      ${handsetCard(device)}
      ${portsCard(ports)}
      ${voiceCard(s.voice ?? {})}
    </div>

    <div class="section"><h2>Transport and estate</h2></div>
    <div class="grid cols-2">
      ${tlsCard(device.tls)}
      <div class="card">
        <div class="card-head">
          <span class="title">Estate</span>
          <span class="sub">${s.estate?.configured ? 'Telno' : 'not linked'}</span>
        </div>
        ${estatePanel(s.estate)}
      </div>
    </div>`;
}

function tlsCard(tls) {
  if (!tls) return '';
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Transport security</span>
        <span class="sub">self-signed</span>
      </div>
      ${kv([
        ['Certificate subject', `<span class="mono">${esc(tls.subject || '—')}</span>`],
        ['Valid until', esc(tls.validTo || '—')],
        ['SHA-256', `<span class="mono small">${esc(tls.fingerprint256 || '—')}</span>`],
      ])}
      <div class="banner warn" style="margin:12px 16px 16px">
        <span aria-hidden="true">!</span>
        <div class="banner-body">The handset serves its factory certificate, so this console pins and records it rather than pretending a public authority verified the channel.</div>
      </div>
    </div>`;
}

/* ── ports ─────────────────────────────────────────────────────────────── */

function portCard(port) {
  const server = state.state?.ports?.find((entry) => entry.port === port.port);
  const registered = Boolean(server?.registered);
  const configured = Boolean(port.fields.find((field) => field.key === 'server')?.value);
  const tone = registered ? 'ok' : configured ? 'warn' : 'bad';
  const label = registered ? 'registered' : configured ? 'not registered' : 'unconfigured';
  const value = (key) => port.fields.find((field) => field.key === key)?.value;

  return `
    <div class="card port-card">
      <div class="card-head">
        <span class="port-no">${esc(port.port)}</span>
        <span class="title">${esc(port.label || `Port ${port.port}`)}</span>
        <span class="sub">${pill(tone, label)}</span>
      </div>
      ${kv([
        ['SIP user', `<span class="mono">${esc(value('userId') || '—')}</span>`],
        ['SIP server', value('server') ? `<span class="mono">${esc(value('server'))}</span>` : '<span class="muted">not set</span>'],
        ['Outbound proxy', value('proxy') ? `<span class="mono">${esc(value('proxy'))}</span>` : '<span class="muted">—</span>'],
        ['Display name', esc(value('displayName') || '—')],
        ['Enabled', value('enable') === '1' ? 'yes' : value('enable') === '0' ? 'no' : '—'],
        ['Transport', `<span class="mono">${esc(port.transport)}/${esc(port.sipPort)}</span>`],
        ['Voicemail', `<span class="mono">${esc(port.voicemail || '—')}</span>`],
      ])}
      ${state.editingPort === port.port ? `
        <div class="card-body port-edit">
          <label class="field">
            <span>Label</span>
            <input class="input" id="port-label" type="text" maxlength="64" value="${esc(state.draft.label)}" placeholder="Front desk" />
          </label>
          <label class="field">
            <span>Display name on the handset</span>
            <input class="input" id="port-name" type="text" maxlength="64" value="${esc(state.draft.displayName)}" placeholder="Front desk" />
          </label>
          <label class="field">
            <span>Caller ID (SIP user)</span>
            <input class="input" id="port-user" type="text" maxlength="64" value="${esc(state.draft.userId)}" placeholder="7745057135" />
          </label>
          <p class="small muted" style="margin:0">The label is this console's name for the line and stays in the plan. The display name and caller ID are written to the port's own parameters and read straight back; the authenticate ID follows the caller ID only if you change it, and the SIP password is never touched.</p>
          ${configured ? `
          <label class="field check">
            <input type="checkbox" id="port-confirm" />
            <span>This port is in service on <span class="mono">${esc(value('server'))}</span> — changing it can drop the line until the next fetch.</span>
          </label>` : ''}
          <div class="row-actions">
            <button class="btn primary sm" data-save-port="${esc(port.port)}">Save</button>
            <button class="btn ghost sm" data-cancel-port="1">Cancel</button>
          </div>
        </div>` : ''}
      <div class="port-actions">
        <button class="btn sm ghost" data-test-port="${esc(port.port)}">Test registration</button>
        ${state.editingPort === port.port ? '' : `<button class="btn sm ghost" data-edit-port="${esc(port.port)}">Edit name &amp; caller ID</button>`}
        <div class="diag" id="diag-${esc(port.port)}"></div>
      </div>
    </div>`;
}

function renderPorts() {
  const s = state.state;
  if (!s) return skeleton(2);
  const plan = state.plan?.plan ?? [];
  // The plan is what this product intends; the handset is what it holds. Showing
  // the plan here would be a different screen from the one an operator needs
  // after an apply, so the device's own report is what these cards show.
  const ports = (s.ports ?? []).map((port) => {
    const described = plan.find((line) => line.port === port.port);
    return {
      port: port.port,
      label: port.display || port.name || described?.label || `Port ${port.port}`,
      transport: port.transport ?? described?.transport ?? 'udp',
      sipPort: port.sipPort ?? described?.sipPort ?? 5060,
      voicemail: port.voicemail ?? described?.voicemail ?? '',
      fields: described?.fields ?? [
        { key: 'userId', value: port.sipUser },
        { key: 'server', value: port.server },
        { key: 'proxy', value: port.proxy },
        { key: 'enable', value: port.enable },
      ],
    };
  });

  if (!ports.length) {
    return `<div class="card"><div class="empty"><span class="icon">⇥</span><strong>No ports reported</strong>The handset did not answer with its profile state.</div></div>`;
  }

  return `
    <div class="grid cols-2">${ports.map(portCard).join('')}</div>
    <div class="banner info">
      <span aria-hidden="true">i</span>
      <div class="banner-body">
        <strong>Read from the handset, not from us.</strong>
        Each port holds its own SIP account and its own server on this firmware, with no profile in
        between. Push a new line plan from Provisioning to change them, or edit a port's name and
        caller ID here; its password is never written from this console.
      </div>
    </div>`;
}

/* ── provisioning ──────────────────────────────────────────────────────── */

function problemsBanner(problems) {
  if (!problems?.length) return '';
  const blocking = problems.filter((problem) => problem.severity !== 'skip');
  const detail = (problem) => `${problem.field}: ${problem.message}${problem.severity === 'skip' ? ' (skipped)' : ''}`;
  const summary = blocking.length
    ? `${blocking.length} problem${blocking.length === 1 ? '' : 's'} must be fixed before this plan is applied`
    : 'This plan applies, with one field skipped';
  return `
    <div class="banner ${blocking.length ? 'warn' : 'info'}">
      <span aria-hidden="true">${blocking.length ? '!' : 'i'}</span>
      <div class="banner-body">
        <details>
          <summary>${esc(summary)}</summary>
          <ul>${problems.map((problem) => `<li>${esc(detail(problem))}</li>`).join('')}</ul>
        </details>
      </div>
    </div>`;
}

function lineCard(line) {
  const value = (key) => line.fields.find((field) => field.key === key)?.value;
  const unmapped = line.fields.filter((field) => !field.mapped);
  return `
    <div class="card">
      <div class="card-head">
        <span class="port-no">${esc(line.port)}</span>
        <span class="title">${esc(line.label || `Port ${line.port}`)}</span>
        <span class="sub mono">${esc(line.transport)}/${esc(line.sipPort)}</span>
      </div>
      ${kv([
        ['SIP user ID', `<span class="mono">${esc(value('userId') || '—')}</span>`],
        ['SIP server', value('server') ? `<span class="mono">${esc(value('server'))}</span>` : '<span class="muted">not set</span>'],
        ['Outbound proxy', value('proxy') ? `<span class="mono">${esc(value('proxy'))}</span>` : '<span class="muted">—</span>'],
        ['Authenticate password', value('password') ? '<span class="mono">••••••</span> <span class="small muted">set</span>' : '<span class="pill warn">not set</span>'],
        ['Voicemail', `<span class="mono">${esc(line.voicemail || '—')}</span>`],
      ])}
      <div class="card-actions">
        <button class="btn sm ghost" data-remove-line="${esc(line.port)}">Remove from plan</button>
      </div>
      <div class="card-body">
        <details>
          <summary class="small muted" style="cursor:pointer">Parameter map and evidence (${line.fields.length} fields)</summary>
          <div class="scroll" style="margin-top:10px">
            <table class="table">
              <thead><tr><th>Field</th><th>Parameter</th><th>Value</th><th>Evidence</th></tr></thead>
              <tbody>
                ${line.fields.map((field) => `
                  <tr>
                    <td>${esc(field.label)}</td>
                    <td class="mono">${esc(field.pvalue)}</td>
                    <td class="mono">${esc(field.value || '—')}</td>
                    <td>${field.verified ? pill('ok', 'verified') : pill('warn', 'conventional')}</td>
                  </tr>`).join('')}
              </tbody>
            </table>
          </div>
          ${unmapped.length ? `<p class="small muted" style="margin:10px 0 0">${unmapped.length} field${unmapped.length === 1 ? '' : 's'} have no parameter number on this firmware (${unmapped.map((field) => esc(field.label)).join(', ')}) and are skipped rather than guessed.</p>` : ''}
        </details>
      </div>
    </div>`;
}

/** The inline add form. Port numbers are assigned by the server, which checks both
 * the plan and the handset before it picks one. */
function addLineForm() {
  const s = state.state;
  return `
    <div class="card" style="margin-bottom:14px">
      <div class="card-head">
        <span class="title">Add a line</span>
        <span class="sub">plan only · Apply writes it</span>
      </div>
      <div class="card-body port-edit">
        <label class="field">
          <span>Label</span>
          <input class="input" id="add-label" type="text" maxlength="64" placeholder="Front desk" />
        </label>
        <label class="field">
          <span>Caller ID (SIP user)</span>
          <input class="input" id="add-user" type="text" maxlength="64" placeholder="7745057135" />
        </label>
        <label class="field">
          <span>Auth ID</span>
          <input class="input" id="add-auth" type="text" maxlength="64" placeholder="same as the caller ID" />
        </label>
        <label class="field">
          <span>SIP server</span>
          <input class="input" id="add-server" type="text" maxlength="255" value="${esc(s?.voice?.registrar ?? '')}" placeholder="192.168.1.30" />
        </label>
        <label class="field">
          <span>Outbound proxy</span>
          <input class="input" id="add-proxy" type="text" maxlength="255" placeholder="optional" />
        </label>
        <label class="field">
          <span>Voicemail number</span>
          <input class="input" id="add-voicemail" type="text" maxlength="64" value="*97" />
        </label>
        <label class="field">
          <span>SIP password (goes in the plan)</span>
          <input class="input" id="add-password" type="password" maxlength="64" autocomplete="new-password" placeholder="4–64 characters" />
        </label>
        <p class="small muted" style="margin:0">This adds a line to <span class="mono">lines.json</span>, not to the handset. Apply to handset is the write, and its read-back is what the port cards then show.</p>
        <div class="row-actions">
          <button class="btn primary sm" data-save-add-line="1">Add to plan</button>
          <button class="btn ghost sm" data-cancel-add-line="1">Cancel</button>
        </div>
      </div>
    </div>`;
}

/** Whether the reveal window is still open on this paint. */
const revealed = () => Boolean(state.revealUrl && Date.now() < state.revealUntil);

function renderProvisioning() {
  const p = state.plan;
  if (!p) return skeleton(2);
  const problems = p.problems ?? [];
  const blocking = problems.filter((problem) => problem.severity !== 'skip');
  const lines = p.plan ?? [];
  const disabled = p.disabled ?? [];
  // A port is free when the plan has no line on it and the handset either holds
  // nothing there or this plan already marked it removed.
  const free = [1, 2].filter((port) => {
    const held = (state.state?.ports ?? []).find((entry) => entry.port === port);
    return !lines.some((line) => line.port === port) && (!(held?.sipUser || held?.server) || disabled.includes(port));
  });

  return `
    ${p.missing ? `
      <div class="banner warn">
        <span aria-hidden="true">!</span>
        <div class="banner-body"><strong>No line plan on disk.</strong>
        Create <span class="mono">lines.json</span> next to the server (see <span class="mono">lines.example.json</span>) and reload.</div>
      </div>` : ''}
    ${problemsBanner(problems)}

    <div class="section"><h2>Line plan</h2><span class="hint">one entry per analogue port</span></div>
    ${state.adding ? addLineForm() : `
      <div class="card-actions" style="margin-bottom:14px">
        <button class="btn primary sm" data-add-line="1" ${free.length ? '' : 'disabled'}>Add line</button>
        <span class="small muted">${free.length ? `${free.length} port${free.length === 1 ? '' : 's'} free` : 'both ports hold a line'}</span>
      </div>`}
    ${lines.length
      ? `<div class="grid cols-2">${lines.map(lineCard).join('')}</div>`
      : `<div class="card"><div class="empty"><span class="icon">⇩</span><strong>No lines yet</strong>${disabled.length ? 'The removed ports below are all this plan carries.' : 'A plan needs one entry per analogue port. Use Add line to place one.'}</div></div>`}
    ${disabled.length ? `
      <div class="section"><h2>Removed ports</h2><span class="hint">apply switches these off</span></div>
      <div class="card">
        <div class="card-body stack small">
          ${disabled.map((port) => `<p style="margin:0"><span class="pill warn">port ${port}</span> Apply writes <span class="mono">enable = 0</span>. No credential or password is written; the account stays on the handset, switched off.</p>`).join('')}
        </div>
      </div>` : ''}

    <div class="card">
      <div class="card-actions">
        <button class="btn primary" id="apply-plan" ${p.busy || (!lines.length && !disabled.length && !(p.lanUrl && p.tokenRequired)) || blocking.length ? 'disabled' : ''}>Apply to handset</button>
        <button class="btn ghost" id="preview-xml">Show provisioning file</button>
        <span class="small muted" id="apply-note"></span>
        <p class="small muted" style="flex-basis:100%;margin:0">Apply also points the handset's Config Server Path (P237) at this console and sets HTTP / no DHCP override / no 3CX, so a rotated token reaches the ATA with the same click.</p>
      </div>
    </div>

    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">Where these numbers came from</span></div>
        <div class="card-body stack small">
          <p style="margin:0">The SIP server and outbound proxy parameters were confirmed on a live unit by writing a value and reading the handset's own field back.</p>
          <p class="muted" style="margin:0">The credential parameters follow the vendor's published convention and have not been confirmed against a live registration — the table above says which is which.</p>
          <p class="muted" style="margin:0">Every apply is read back from the device, so what you see afterwards is what the handset holds, not what was sent.</p>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><span class="title">Zero-touch</span><span class="sub">generated from this plan</span></div>
        ${kv([
          ['Provisioning URL', p.lanUrl
            ? `${revealed() ? `<span class="mono small">${esc(state.revealUrl)}</span> <button class="btn ghost sm" id="copy-url">Copy</button>` : `<span class="mono small">${esc(p.lanUrl)}</span>`}
               ${p.tokenRequired ? `<button class="btn ghost sm" id="reveal-url">${revealed() ? 'Hide' : 'Reveal'}</button>` : ''}`
            : `<span class="mono small">${esc(location.origin)}/provision/&lt;mac&gt;.xml</span>`],
          ['A handset can fetch it', p.lanUrl
            ? (p.tokenRequired
              ? `${revealed() ? pill('ok', 'token shown') : pill('', 'token withheld')} <span class="small">${revealed() ? 'shown for thirty seconds — copy it now' : 'revealed on request for 30 seconds; the real token also lives in <span class="mono">PROVISION_TOKEN</span>'}</span>`
              : '<span class="small">yes — the LAN listener is open, no token required</span>')
            : '<span class="small muted">no — loopback only; set PROVISION_HOST and PROVISION_TOKEN</span>'],
          ['Plan file', p.source ? `<span class="mono small">${esc(p.source)}</span>` : '<span class="muted">none</span>'],
        ])}
        <div class="banner info" style="margin:12px 16px 16px">
          <span aria-hidden="true">i</span>
          <div class="banner-body">The page never puts the token in its markup: <strong>Reveal</strong> asks the console for it over a POST and shows it here for thirty seconds, long enough to copy it into a reset unit. The real string also lives in <span class="mono">PROVISION_TOKEN</span>. The file is generated from the same plan, so the two cannot disagree.</div>
        </div>
      </div>
    </div>

    <pre class="pre" id="xml-preview" hidden></pre>`;
}

/* ── product ───────────────────────────────────────────────────────────── */

function renderProduct() {
  const b = state.state?.brand ?? {};
  const device = state.state?.device ?? {};
  return `
    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">Identity</span><span class="sub">this console</span></div>
        ${kv([
          ['Product', esc(b.product ?? '')],
          ['Brand', esc(b.name ?? '')],
          ['Vendor', esc(b.vendor ?? '')],
          ['Support', esc(b.support || 'not set')],
          ['Accent', `<span class="mono">${esc(b.accent ?? '')}</span>`],
        ])}
      </div>
      <div class="card">
        <div class="card-head"><span class="title">What the handset presents</span><span class="sub">read from the device</span></div>
        ${kv([
          ['Model', esc(device.model || 'HT802')],
          ['MAC', `<span class="mono">${esc(device.mac || '—')}</span>`],
          ['Firmware', `<span class="mono">${esc(device.firmware || '—')}</span>`],
          ['Hostname', esc(device.hostname || '—')],
        ])}
      </div>
    </div>

    <div class="section"><h2>Where the brand is applied</h2><span class="hint">and where it is not</span></div>
    <div class="card flush">
      <table class="table">
        <thead><tr><th>Surface</th><th>Controlled by</th><th>Value</th></tr></thead>
        <tbody>
          <tr><td>Console UI</td><td class="muted">this product</td><td>${esc(b.product ?? 'Telno HT8022026')}</td></tr>
          <tr><td>Provisioning file</td><td class="muted">generated XML</td><td><span class="mono">Generated by ${esc(b.product ?? 'Telno HT8022026')}</span></td></tr>
          <tr><td>Line labels</td><td class="muted">generated XML</td><td><span class="mono">display name</span> per port</td></tr>
          <tr><td>Device firmware, LEDs, casing</td><td class="muted">the manufacturer</td><td class="muted">unchanged — this product ships on that hardware</td></tr>
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head"><span class="title">What this build does not claim</span></div>
      <div class="card-body stack small">
        <p style="margin:0">The interface you are using is ours: no vendor strings, no vendor navigation, no vendor skin.</p>
        <p class="muted" style="margin:0">Call history is not exposed by this firmware's API, so there is no Calls screen. The console does not fabricate one.</p>
        <p class="muted" style="margin:0">Cantus is reached through a SIP gateway; the ATA itself is a SIP endpoint.</p>
      </div>
    </div>`;
}

/* ── diagnostics ───────────────────────────────────────────────────────── */

function renderDiagnosis(result) {
  const verdict = result.verdict ?? result.status ?? '';
  const tone = verdict === 'accepted' ? 'ok' : verdict === 'rejected' || verdict === 'refused' ? 'bad' : 'warn';
  const trail = (result.attempts ?? []).map((attempt) => `${attempt.step}: ${attempt.code || '—'}`).join(' → ');
  const facts = [
    result.realm ? `realm “${result.realm}”` : '',
    result.product ? `server ${result.product}` : '',
    result.durationMs ? `${result.durationMs} ms` : '',
  ].filter(Boolean).join(' · ');
  return `
    <div class="diag-line">${pill(tone, verdict.replace(/_/g, ' '))}</div>
    <p class="diag-msg">${esc(result.message)}</p>
    ${trail || facts ? `<p class="diag-meta">${esc([trail, facts].filter(Boolean).join(' · '))}</p>` : ''}
    <p class="diag-meta">Tested as “${esc(result.username ?? '')}” against ${esc(result.server ?? '')}:${esc(result.port ?? '')} with a zero-expiry register, so no phone's binding was touched.</p>`;
}

/* ── shell ─────────────────────────────────────────────────────────────── */

function chips() {
  const s = state.state;
  if (!s) return '';
  const ports = s.ports ?? [];
  const registered = ports.filter(portIsUp).length;
  const known = ports.filter(portKnown).length;
  const out = [];
  out.push(s.device?.reachable
    ? `<span class="chip ok"><span class="dot"></span>Handset online</span>`
    : `<span class="chip bad"><span class="dot"></span>Handset offline</span>`);
  if (ports.length) {
    out.push(known
      ? `<span class="chip ${registered === ports.length ? 'ok' : registered ? 'warn' : 'bad'}">${registered}/${ports.length} ports registered</span>`
      : `<span class="chip warn">registration not reported</span>`);
  }
  return out.join('');
}

function paint() {
  const [heading, subtitle] = TITLES[state.view] ?? TITLES.overview;
  $('#view-title').textContent = heading;
  $('#view-sub').textContent = subtitle;
  $('#topbar-chips').innerHTML = chips();
  for (const button of document.querySelectorAll('.nav-item')) {
    if (button.dataset.view === state.view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }

  $('#view').innerHTML = state.error
    ? `<div class="banner bad"><span aria-hidden="true">⚠</span><div class="banner-body"><strong>Could not read the handset.</strong>${esc(state.error)}</div></div>`
    : {
        overview: renderOverview,
        ports: renderPorts,
        provisioning: renderProvisioning,
        product: renderProduct,
      }[state.view]?.() ?? '';

  $('#stamp').textContent = state.state?.at
    ? `updated ${new Date(state.state.at).toLocaleTimeString([], { hour12: true })}`
    : '';
  // Back to the family landing page, so an operator is never trapped in one product.
  const hubLink = $('#hub-link');
  if (hubLink) hubLink.href = state.state?.hub?.url || 'http://127.0.0.1:8900';
  const reachable = state.state?.device?.reachable;
  $('#foot-dot').className = `dot ${reachable ? 'ok' : reachable === false ? 'bad' : ''}`;
  $('#foot-state').textContent = reachable ? 'Handset online' : reachable === false ? 'Handset offline' : 'Connecting…';
  $('#foot-host').textContent = state.state?.device?.ip || state.state?.device?.host || '';

  bindView();
}

function bindView() {
  const checkIn = document.querySelector('[data-estate-checkin]');
  if (checkIn) {
    checkIn.addEventListener('click', async () => {
      checkIn.disabled = true;
      try {
        const result = await api('/api/telno/heartbeat', { method: 'POST' });
        toast(result.ok ? 'Checked in to the estate' : result.reason || result.error || 'Check-in failed', result.ok ? 'good' : 'bad');
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        checkIn.disabled = false;
        await load({ silent: true });
      }
    });
  }

  const openAdd = $('[data-add-line]');
  if (openAdd) {
    openAdd.addEventListener('click', () => {
      state.adding = true;
      paint();
    });
  }

  const cancelAdd = $('[data-cancel-add-line]');
  if (cancelAdd) {
    cancelAdd.addEventListener('click', () => {
      state.adding = false;
      paint();
    });
  }

  const saveAdd = $('[data-save-add-line]');
  if (saveAdd) {
    saveAdd.addEventListener('click', async () => {
      const userId = $('#add-user')?.value.trim() ?? '';
      if (!userId) {
        toast('A caller ID is required.', 'bad');
        return;
      }
      saveAdd.disabled = true;
      try {
        const result = await api('/api/ports', {
          method: 'POST',
          body: JSON.stringify({
            label: $('#add-label')?.value.trim() ?? '',
            userId,
            authId: $('#add-auth')?.value.trim() ?? '',
            server: $('#add-server')?.value.trim() ?? '',
            proxy: $('#add-proxy')?.value.trim() ?? '',
            voicemail: $('#add-voicemail')?.value.trim() ?? '',
            password: $('#add-password')?.value ?? '',
          }),
        });
        toast(result.note || `Port ${result.port} added to the plan`);
        state.adding = false;
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        saveAdd.disabled = false;
      }
    });
  }

  for (const button of document.querySelectorAll('[data-remove-line]')) {
    button.addEventListener('click', async () => {
      const port = Number(button.dataset.removeLine);
      const held = (state.state?.ports ?? []).find((entry) => entry.port === port);
      const live = held?.sipUser || held?.server ? ` It holds ${held.sipUser || 'an account'} on ${held.server || 'this handset'} right now.` : '';
      if (!window.confirm(`Remove port ${port} from the plan?${live}\n\nApply to handset will switch the port off (enable = 0). No password is written.`)) return;
      button.disabled = true;
      try {
        const result = await api(`/api/ports/${port}/remove`, { method: 'POST', body: '{}' });
        toast(result.note || `Port ${port} marked removed`);
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        button.disabled = false;
      }
    });
  }

  for (const button of document.querySelectorAll('[data-edit-port]')) {
    button.addEventListener('click', () => {
      const portNumber = Number(button.dataset.editPort);
      const found = (state.state?.ports ?? []).find((entry) => entry.port === portNumber);
      state.editingPort = portNumber;
      state.draft = {
        label: found?.label ?? found?.display ?? '',
        displayName: found?.display ?? '',
        userId: found?.sipUser ?? '',
      };
      paint();
    });
  }

  const cancelPort = $('[data-cancel-port]');
  if (cancelPort) {
    cancelPort.addEventListener('click', () => {
      state.editingPort = null;
      paint();
    });
  }

  const savePort = $('[data-save-port]');
  if (savePort) {
    savePort.addEventListener('click', async () => {
      const portNumber = Number(savePort.dataset.savePort);
      const userId = $('#port-user')?.value.trim() ?? '';
      const displayName = $('#port-name')?.value.trim() ?? '';
      const label = $('#port-label')?.value.trim() ?? '';
      if (!userId) {
        toast('A caller ID is required.', 'bad');
        return;
      }
      const confirmLivePort = Boolean($('#port-confirm')?.checked);
      savePort.disabled = true;
      try {
        const result = await api(`/api/ports/${portNumber}`, {
          method: 'POST',
          body: JSON.stringify({ userId, displayName, label, confirmLivePort }),
        });
        const good = (result.observed ?? []).filter((entry) => entry.matches).length;
        const total = result.observed?.length ?? 0;
        const plan = result.planUpdated ? 'plan updated' : 'no plan line to update';
        toast(`Port ${portNumber} saved · ${good}/${total} read back · ${plan}`, good === total ? 'good' : 'warn');
        state.editingPort = null;
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        savePort.disabled = false;
      }
    });
  }

  for (const button of document.querySelectorAll('[data-test-port]')) {
    button.addEventListener('click', async () => {
      const portNumber = button.dataset.testPort;
      const box = $(`#diag-${portNumber}`);
      button.disabled = true;
      if (box) box.innerHTML = '<p class="diag-meta">Asking the registrar…</p>';
      try {
        const answer = await api('/api/diagnose/registration', {
          method: 'POST',
          body: JSON.stringify({ port: Number(portNumber) }),
        });
        if (box) box.innerHTML = renderDiagnosis(answer.result ?? {});
      } catch (error) {
        if (box) box.innerHTML = `<p class="diag-msg bad-text">${esc(error.message)}</p>`;
      } finally {
        button.disabled = false;
      }
    });
  }

  const apply = $('#apply-plan');
  if (apply) {
    apply.addEventListener('click', async () => {
      apply.disabled = true;
      const note = $('#apply-note');
      if (note) note.textContent = 'Writing to the handset…';
      try {
        const result = await api('/api/apply', { method: 'POST', body: '{}' });
        const good = (result.observed ?? []).filter((entry) => entry.matches).length;
        toast(`Applied ${result.written?.length ?? 0} parameters · ${good}/${result.observed?.length ?? 0} read back`, 'good');
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
        if (note) note.textContent = '';
      } finally {
        apply.disabled = false;
      }
    });
  }

  const reveal = $('#reveal-url');
  if (reveal) {
    reveal.addEventListener('click', async () => {
      if (revealed()) {
        state.revealUrl = '';
        state.revealUntil = 0;
        paint();
        return;
      }
      reveal.disabled = true;
      try {
        // A deliberate POST, not a page load: the token is not in the markup, and
        // this console refuses the route without `confirm`. The answer is no-store.
        const answer = await api('/api/provision/reveal', { method: 'POST', body: JSON.stringify({ confirm: true }) });
        state.revealUrl = answer.url;
        state.revealUntil = Date.now() + (answer.expiresInSec ?? 30) * 1000;
        paint();
        toast('Token URL shown for 30 seconds — copy it now.', 'warn');
        setTimeout(() => {
          if (Date.now() >= state.revealUntil) {
            state.revealUrl = '';
            paint();
          }
        }, ((answer.expiresInSec ?? 30) + 1) * 1000);
      } catch (error) {
        toast(error.message, 'bad');
        reveal.disabled = false;
      }
    });
  }

  const copy = $('#copy-url');
  if (copy) {
    copy.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(state.revealUrl);
        toast('Provisioning URL copied.');
      } catch {
        toast('Select the URL and copy it.', 'bad');
      }
    });
  }

  const preview = $('#preview-xml');
  if (preview) {
    preview.addEventListener('click', async () => {
      const box = $('#xml-preview');
      if (!box) return;
      if (!box.hidden) {
        box.hidden = true;
        preview.textContent = 'Show provisioning file';
        return;
      }
      try {
        // Through the console's own route, so the browser never needs the token
        // that guards the URL the handset fetches.
        box.textContent = await (await fetch('/api/provision.xml')).text();
        box.hidden = false;
        preview.textContent = 'Hide provisioning file';
      } catch (error) {
        toast(error.message, 'bad');
      }
    });
  }
}

async function load({ silent = false } = {}) {
  if (!silent && !state.state) paint();
  try {
    const [stateResponse, planResponse] = await Promise.all([
      api('/api/state'),
      api('/api/plan').catch((error) => ({ error })),
    ]);
    state.state = stateResponse.state;
    state.error = stateResponse.state?.device?.reachable === false && !stateResponse.state?.device?.mac
      ? stateResponse.state.device.error ?? ''
      : '';
    if (!planResponse.error) state.plan = planResponse;
  } catch (error) {
    state.error = error.message;
  }
  paint();
}

for (const button of document.querySelectorAll('.nav-item')) {
  button.addEventListener('click', () => {
    state.view = button.dataset.view;
    paint();
  });
}

$('#refresh').addEventListener('click', () => load());

load();
