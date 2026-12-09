/**
 * Telno T54W2026 console.
 *
 * Vanilla ES modules, no build step: the console is served by the same small
 * Node process that proxies the handset, so a screen is one file to change.
 *
 * Rendering rule: every value that came from the phone or the platform is
 * escaped before it reaches innerHTML. A handset contact is operator-supplied
 * text and the console has no business executing it.
 */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);

/**
 * A MAC as the phone reports it, punctuated for a person.
 *
 * The handset prints bare hex (`805E0C370B51`); every other screen in this estate
 * shows colons, and an operator comparing the two should not have to squint.
 */
const macText = (value) => {
  const hex = String(value ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  return hex.length === 12 ? hex.match(/.{2}/g).join(':') : String(value ?? '');
};

const state = {
  view: 'overview',
  snapshot: null,
  snapshotError: null,
  loading: true,
  recent: [],
  stats: null,
  calls: { rows: [], total: 0, page: 1, pages: 1, filter: 'all', q: '', loading: false, error: null },
  contacts: { list: [], loading: false, error: null, q: '' },
  dial: { number: '', account: '1', busy: false },
  provisioning: { data: null, loading: false, error: null },
  // The real URL is not held in the page: Reveal fetches it, and it lives here only
  // until `until`, at which point the next paint shows the masked string again.
  reveal: { url: '', until: 0 },
  settings: { data: null, loading: false, error: null, filter: '', draft: {}, saved: null, autop: null },
  focusRole: null,
  showAllSlots: false,
  lastUpdated: null,
};

const TITLES = {
  overview: ['Overview', 'Is the phone alive, and how does a call leave it'],
  dial: ['Dial', 'Place a call from the desk phone without walking to it'],
  calls: ['Calls', 'Everything the handset has logged, filterable'],
  lines: ['Lines', 'The SIP accounts this handset actually has'],
  provisioning: ['Provisioning', 'The file this handset fetches, and the URL to give it'],
  branding: ['Branding', 'What this product calls itself, and what the device presents'],
  settings: ['Settings', 'The handset\'s own configuration, editable without its web interface'],
};

/* ------------------------------------------------------------------ utils -- */

function toast(message, kind = 'ok', ms = 3800) {
  const host = $('#toasts');
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<span aria-hidden="true">${kind === 'bad' ? '⚠' : '✓'}</span><span>${esc(message)}</span>`;
  host.append(el);
  setTimeout(() => el.remove(), ms);
}

function confirmDialog({ title, body, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="scrim" data-action="modal-cancel">
        <div class="modal" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <h3 id="modal-title">${esc(title)}</h3>
          <p>${esc(body)}</p>
          <div class="modal-actions">
            <button class="btn ghost" data-action="modal-cancel">Cancel</button>
            <button class="btn ${danger ? 'danger' : 'primary'}" data-action="modal-ok">${esc(confirmLabel)}</button>
          </div>
        </div>
      </div>`;
    const close = (value) => {
      root.innerHTML = '';
      resolve(value);
    };
    root.addEventListener('click', (event) => {
      const action = event.target.closest('[data-action]')?.dataset.action;
      if (action === 'modal-ok') close(true);
      if (action === 'modal-cancel') close(false);
    }, { once: false });
    document.addEventListener('keydown', function onKey(event) {
      if (event.key === 'Escape') {
        document.removeEventListener('keydown', onKey);
        close(false);
      }
    });
  });
}

/**
 * Edit one line's label, display name and caller ID.
 *
 * A form rather than an inline row: a table with inputs in it reflows the other
 * fifteen slots while an operator is typing, and this is a three-field edit.
 */
function lineEditDialog(line) {
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="scrim">
        <form class="modal" id="line-edit" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <h3 id="modal-title">Line ${esc(line.id)}</h3>
          <p>These three fields are delivered by the provisioning file. Saving writes them there;
          the handset shows them after it next fetches — “Send to handset” asks for that fetch now.</p>
          <label class="field"><span>Label</span>
            <input class="input" name="label" maxlength="64" value="${esc(line.label)}" />
          </label>
          <label class="field"><span>Display name</span>
            <input class="input" name="displayName" maxlength="64" value="${esc(line.displayName || line.label)}" />
          </label>
          <label class="field"><span>Caller ID (extension)</span>
            <input class="input" name="extension" maxlength="64" value="${esc(line.extension)}" />
          </label>
          <div class="modal-actions">
            <button type="button" class="btn ghost" data-cancel="1">Cancel</button>
            <button type="submit" class="btn primary">Save to plan</button>
          </div>
        </form>
      </div>`;

    const onKey = (event) => {
      if (event.key === 'Escape') close(null);
    };
    function close(value) {
      document.removeEventListener('keydown', onKey);
      root.innerHTML = '';
      resolve(value);
    }
    document.addEventListener('keydown', onKey);
    root.querySelector('[data-cancel]').addEventListener('click', () => close(null));
    root.querySelector('#line-edit').addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      close({
        label: String(data.get('label') ?? '').trim(),
        displayName: String(data.get('displayName') ?? '').trim(),
        extension: String(data.get('extension') ?? '').trim(),
      });
    });
  });
}

/**
 * Add a line to the provisioning plan.
 *
 * The slot is not chosen here: the console knows both the plan and what the
 * handset reports, and picking from half that picture is how a live account
 * gets overwritten. The SIP server is optional and falls back to the console's
 * own registrar; the password is written to the plan and never read back.
 */
function lineAddDialog(snapshot) {
  const registrar = snapshot?.voice?.registrar ?? '';
  return new Promise((resolve) => {
    const root = $('#modal-root');
    root.innerHTML = `
      <div class="scrim">
        <form class="modal" id="line-add" role="dialog" aria-modal="true" aria-labelledby="modal-title">
          <h3 id="modal-title">Add a line</h3>
          <p>The console puts it in a free account slot and writes it to the provisioning file.
          The handset has the line after it next fetches — “Send to handset” asks for that fetch now.</p>
          <label class="field"><span>Label</span>
            <input class="input" name="label" maxlength="64" placeholder="Store room" />
          </label>
          <label class="field"><span>Display name</span>
            <input class="input" name="displayName" maxlength="64" placeholder="Store room" />
          </label>
          <label class="field"><span>Caller ID (extension)</span>
            <input class="input" name="extension" maxlength="64" required placeholder="203" />
          </label>
          <label class="field"><span>SIP server <span class="muted">optional</span></span>
            <input class="input" name="registrar" maxlength="253" placeholder="${esc(registrar || 'uses the console registrar')}" />
          </label>
          <label class="field"><span>Port <span class="muted">optional</span></span>
            <input class="input" name="port" type="number" min="1" max="65535" placeholder="inherits 5060" />
          </label>
          <label class="field"><span>Transport <span class="muted">optional</span></span>
            <select class="select" name="transport">
              <option value="">inherit</option>
              <option value="udp">UDP</option>
              <option value="tcp">TCP</option>
              <option value="tls">TLS</option>
            </select>
          </label>
          <label class="field"><span>SIP password <span class="muted">optional, stored in the plan</span></span>
            <input class="input" name="password" type="password" autocomplete="new-password" placeholder="leave blank to add the line without a secret" />
          </label>
          <div class="modal-actions">
            <button type="button" class="btn ghost" data-cancel="1">Cancel</button>
            <button type="submit" class="btn primary">Add line</button>
          </div>
        </form>
      </div>`;

    const onKey = (event) => {
      if (event.key === 'Escape') close(null);
    };
    function close(value) {
      document.removeEventListener('keydown', onKey);
      root.innerHTML = '';
      resolve(value);
    }
    document.addEventListener('keydown', onKey);
    root.querySelector('[data-cancel]').addEventListener('click', () => close(null));
    root.querySelector('#line-add').addEventListener('submit', (event) => {
      event.preventDefault();
      const data = new FormData(event.target);
      const payload = {
        label: String(data.get('label') ?? '').trim(),
        displayName: String(data.get('displayName') ?? '').trim(),
        extension: String(data.get('extension') ?? '').trim(),
        registrar: String(data.get('registrar') ?? '').trim(),
        password: String(data.get('password') ?? ''),
      };
      const port = String(data.get('port') ?? '').trim();
      if (port) payload.port = Number(port);
      const transport = String(data.get('transport') ?? '').trim();
      if (transport) payload.transport = transport;
      close(payload);
    });
  });
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
    cache: 'no-store',
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok || payload?.ok === false) {
    const message = payload?.error?.message ?? `Request failed (HTTP ${response.status})`;
    const error = new Error(message);
    error.code = payload?.error?.code ?? 'http';
    throw error;
  }
  return payload;
}

/** Every clock in this console is 12-hour with a meridiem, whatever the locale prefers. */
const when = (iso) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
};

const durationText = (seconds) => {
  const total = Number(seconds) || 0;
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m ? `${m}m ${s}s` : `${s}s`;
};

/* ------------------------------------------------------------------- data -- */

async function loadSnapshot({ quiet = false } = {}) {
  if (!quiet) state.loading = !state.snapshot;
  try {
    const snapshot = await api('/api/state');
    state.snapshot = snapshot;
    state.snapshotError = null;
    state.lastUpdated = new Date();
    if (snapshot.lines?.active?.length) {
      const ids = snapshot.lines.active.map((line) => line.id);
      if (!ids.includes(state.dial.account)) state.dial.account = ids[0];
    }
  } catch (error) {
    state.snapshotError = error.message;
  } finally {
    state.loading = false;
  }
  render();
}

async function loadCalls({ quiet = true } = {}) {
  const params = new URLSearchParams({
    filter: state.calls.filter,
    page: String(state.calls.page),
    perPage: state.view === 'overview' ? '6' : '50',
  });
  if (state.calls.q) params.set('q', state.calls.q);
  state.calls.loading = !quiet;
  state.calls.error = null;
  try {
    const payload = await api(`/api/calls?${params}`);
    if (state.view === 'overview') {
      state.recent = payload.calls;
      state.stats = payload.stats;
    } else {
      state.calls.rows = payload.calls;
      state.calls.total = payload.total;
      state.calls.pages = payload.pages;
      state.calls.page = payload.page;
      state.stats = payload.stats;
    }
  } catch (error) {
    state.calls.error = error.message;
    if (state.view === 'overview') state.recent = [];
  } finally {
    state.calls.loading = false;
    render();
  }
}

async function loadContacts() {
  state.contacts.loading = true;
  state.contacts.error = null;
  try {
    const payload = await api('/api/contacts');
    state.contacts.list = payload.contacts ?? [];
  } catch (error) {
    state.contacts.error = error.message;
  } finally {
    state.contacts.loading = false;
    render();
  }
}

async function loadProvisioning() {
  state.provisioning.loading = true;
  state.provisioning.error = null;
  render();
  try {
    state.provisioning.data = await api('/api/provisioning');
  } catch (error) {
    state.provisioning.error = error.message;
  } finally {
    state.provisioning.loading = false;
    render();
  }
}

/* ------------------------------------------------------------------ views -- */

const skeleton = () => `
  <div class="grid cols-4">
    ${Array.from({ length: 4 }, () => '<div class="stat"><div class="skeleton" style="width:60%"></div><div class="skeleton" style="width:40%;height:26px;margin-top:10px"></div></div>').join('')}
  </div>
  <div class="grid cols-2">
    <div class="card sk-card"></div>
    <div class="card sk-card"></div>
  </div>`;

const errorBanner = (message) => `
  <div class="banner bad">
    <span aria-hidden="true">⚠</span>
    <div><strong>The handset did not answer.</strong><br /><span class="small">${esc(message)}</span></div>
    <button class="btn ghost sm" data-action="refresh">Retry</button>
  </div>`;

function statusChips(snapshot) {
  const chips = [];
  if (!snapshot) return '';
  const registered = snapshot.lines?.registered ?? 0;
  const active = snapshot.lines?.active?.length ?? 0;
  const failed = snapshot.lines?.failed ?? 0;
  const registering = snapshot.lines?.registering ?? 0;
  const pending = failed ? ` · ${failed} failed` : registering ? ` · ${registering} registering` : '';
  chips.push(
    `<span class="chip ${failed ? 'bad' : registered ? 'ok' : 'warn'}"><span class="dot${registering && !failed ? ' pulse' : ''}"></span>${registered}/${active} registered${pending}</span>`
  );
  if (snapshot.talking) chips.push('<span class="chip live"><span class="dot pulse"></span>On a call</span>');
  if (snapshot.wifi?.constatus === 1) {
    chips.push(`<span class="chip">${esc(snapshot.wifi.ssid)}</span>`);
  }
  return chips.join('');
}

function overview(snapshot) {
  if (!snapshot) return skeleton();
  const { device, network, memory, wifi, voice, telno, lines: lineState } = snapshot;
  const stats = state.stats ?? { today: 0, todayMissed: 0, talkSecondsToday: 0 };

  // The API pages from a floor of ten rows; the overview wants a short digest.
  const recentRows = state.recent.slice(0, 6);
  const recent = recentRows.length
    ? recentRows.map(callRow).join('')
    : `<div class="empty"><span class="icon">☰</span><strong>No calls yet</strong>The phone's call log is empty.</div>`;

  const warnings = voice.warnings.length
    ? voice.warnings.map((w) => `<div class="banner ${w.level === 'danger' ? 'bad' : 'warn'}"><span aria-hidden="true">${w.level === 'danger' ? '⚠' : '!'}</span><span>${esc(w.text)}</span></div>`).join('')
    : '';

  return `
    <div class="hero">
      <div class="hero-icon" aria-hidden="true">☎</div>
      <div class="grow">
        <h2>${esc(device.model)} <span class="muted">·</span> ${esc(snapshot.product.name)}</h2>
        <p>Firmware ${esc(device.firmware || 'unknown')} · ${esc(macText(device.mac) || 'no MAC')}${device.wifiMac ? ` · Wi-Fi ${esc(macText(device.wifiMac))}` : ''} · up ${esc(device.uptime.label)}</p>
      </div>
      <div class="hero-meta">
        <span class="chip ${lineState.failed ? 'bad' : lineState.registered ? 'ok' : 'warn'}"><span class="dot"></span>${lineState.registered} registered${lineState.failed ? ` · ${lineState.failed} failed` : ''}</span>
        <span class="chip">${esc(device.loggedInUser || 'admin')}</span>
      </div>
    </div>

    <div class="grid cols-4">
      <div class="stat">
        <div class="label">Lines</div>
        <div class="value">${lineState.registered}<span class="muted" style="font-size:15px">/${lineState.active.length}</span></div>
        <div class="foot">${lineState.failed ? `${lineState.failed} failed to register` : lineState.registering ? `${lineState.registering} registering` : 'registered accounts'}</div>
      </div>
      <div class="stat">
        <div class="label">Calls today</div>
        <div class="value">${stats.today}</div>
        <div class="foot">${stats.todayMissed} missed</div>
      </div>
      <div class="stat">
        <div class="label">Talk time today</div>
        <div class="value">${durationText(stats.talkSecondsToday)}</div>
        <div class="foot">across all lines</div>
      </div>
      <div class="stat">
        <div class="label">Handset memory</div>
        <div class="value">${memory.usedMb ?? '—'}<span class="muted" style="font-size:15px"> MB</span></div>
        <div class="foot">${memory.freeK ?? '—'} K free · ${memory.idlePct ?? '—'}% idle</div>
      </div>
    </div>

    <div class="section"><h2>Handset</h2><span class="hint">what the device reports about itself</span></div>
    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">Identity</span><span class="sub">${esc(device.model)}</span></div>
        <div class="kv">
          <div class="kv-row"><span class="k">Model</span><span class="v">${esc(device.model)}</span></div>
          <div class="kv-row"><span class="k">Firmware</span><span class="v mono">${esc(device.firmware || '—')}</span></div>
          <div class="kv-row"><span class="k">Hardware</span><span class="v mono">${esc(device.hardware || '—')}</span></div>
          <div class="kv-row"><span class="k">MAC (hardware)</span><span class="v mono">${esc(macText(device.mac) || '—')}</span></div>
          ${device.wifiMac ? `<div class="kv-row"><span class="k">MAC (Wi-Fi)</span><span class="v mono">${esc(macText(device.wifiMac))}</span></div>` : ''}
          <div class="kv-row"><span class="k">Serial</span><span class="v mono">${esc(device.serial || '—')}</span></div>
          <div class="kv-row"><span class="k">Uptime</span><span class="v">${esc(device.uptime.label)}</span></div>
          <div class="kv-row"><span class="k">Device clock</span><span class="v mono">${esc(device.localTime || '—')}</span></div>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="title">Network</span><span class="sub">${network.dhcp ? 'DHCP' : 'static'}</span></div>
        <div class="kv">
          <div class="kv-row"><span class="k">Address</span><span class="v mono">${esc(network.ip || '—')}</span></div>
          <div class="kv-row"><span class="k">Gateway</span><span class="v mono">${esc(network.gateway || '—')}</span></div>
          <div class="kv-row"><span class="k">Mask</span><span class="v mono">${esc(network.mask || '—')}</span></div>
          <div class="kv-row"><span class="k">DNS</span><span class="v mono">${esc(network.dns.join(', ') || '—')}</span></div>
          <div class="kv-row"><span class="k">VLAN</span><span class="v mono">${esc(network.vlanId)}</span></div>
          <div class="kv-row"><span class="k">Wi-Fi</span><span class="v">${wifi?.constatus === 1 ? `${esc(wifi.ssid)} · ${esc(wifi.sec)}` : 'not connected'}</span></div>
        </div>
      </div>
    </div>

    <div class="section"><h2>Voice path</h2><span class="hint">how a call leaves this handset</span></div>
    <div class="card">
      ${warnings}
      <div class="kv">
        <div class="kv-row"><span class="k">Handset signalling</span><span class="v">${esc(voice.handsetProtocol)} <span class="muted">→</span> ${esc(voice.registrar || 'no registrar')}:${esc(voice.port)}/${esc(voice.transport)}</span></div>
        <div class="kv-row"><span class="k">Backends</span><span class="v">${voice.backends.map((b) => `<span class="pill">${esc(b)}</span>`).join(' ')}</span></div>
        ${voice.cantus ? `<div class="kv-row"><span class="k">Cantus relay</span><span class="v mono">${esc(voice.relay || '—')}</span></div>` : ''}
        ${voice.cantus ? `<div class="kv-row"><span class="k">Cantus node</span><span class="v mono">${esc(voice.node || '—')}</span></div>` : ''}
        ${voice.cantus ? `<div class="kv-row"><span class="k">SIP ⇄ Cantus</span><span class="v">${voice.gateway ? `<span class="mono">${esc(voice.gateway)}</span>` : '<span class="pill bad">no gateway</span>'}</span></div>` : ''}
      </div>
    </div>

    <div class="grid cols-2">
      <div class="card flush">
        <div class="card-head">
          <span class="title">Recent calls</span>
          <button class="btn ghost sm" style="margin-left:auto" data-action="nav" data-view="calls">All calls</button>
        </div>
        <div class="list">${recent}</div>
      </div>

      <div class="card">
        <div class="card-head">
          <span class="title">Estate</span>
          <span class="sub">${telno.configured ? 'Telno' : 'not linked'}</span>
        </div>
        ${telno.configured
          ? telno.error
            ? `<div class="banner bad"><span aria-hidden="true">⚠</span><span>${esc(telno.error)}</span></div>`
            : telno.linked
              ? `<div class="kv">
                   <div class="kv-row"><span class="k">Device</span><span class="v">${esc(telno.device.name)}</span></div>
                   <div class="kv-row"><span class="k">Site</span><span class="v">${esc(telno.device.site || '—')}</span></div>
                   <div class="kv-row"><span class="k">Extension</span><span class="v mono">${esc(telno.device.extension || '—')}</span></div>
                   <div class="kv-row"><span class="k">Status</span><span class="v"><span class="pill ${telno.device.status === 'online' ? 'ok' : telno.device.status === 'faulty' ? 'bad' : ''}">${esc(telno.device.status)}</span></span></div>
                   <div class="kv-row"><span class="k">Last seen</span><span class="v">${esc(when(telno.device.lastSeenAt) || 'never')}</span></div>
                 </div>
                 <div class="inline">
                   <button class="btn sm" data-action="heartbeat">Check in now</button>
                   <span class="small muted">${telno.heartbeat?.at ? `last push ${when(telno.heartbeat.at)}` : 'no check-in yet'}</span>
                 </div>`
              : `<div class="empty"><span class="icon">◌</span><strong>Not in the estate</strong>
                   Add ${esc(snapshot.device.mac || 'this MAC')} to the Telno device inventory and it appears here.</div>`
          : `<div class="stack">
               <p class="small muted" style="margin:0">Link this console to the platform to show the phone's site, extension and check-in state.</p>
               <div class="pre" style="max-height:none">TELNO_URL=https://telno.example<br />TELNO_API_KEY=tl_…<br />TELNO_DEVICE_TOKEN=dv_…</div>
             </div>`}
      </div>
    </div>

    <div class="section"><h2>Actions</h2><span class="hint">changes that leave this browser</span></div>
    <div class="card">
      <div class="card-body inline">
        <button class="btn" data-action="refresh">Refresh now</button>
        <button class="btn ghost" data-action="nav" data-view="provisioning">Provisioning file</button>
        <button class="btn danger" style="margin-left:auto" data-action="reboot">Reboot handset</button>
      </div>
    </div>`;
}

function callRow(call) {
  const glyph = { dialed: '↗', received: '↙', missed: '✕', forwarded: '↪' }[call.direction] ?? '•';
  return `
    <div class="row">
      <div class="dir ${esc(call.direction)}" aria-hidden="true">${glyph}</div>
      <div class="row-main">
        <div class="row-title">${esc(call.name || call.number || 'Unknown')}</div>
        <div class="row-sub">${call.name ? `${esc(call.number)} · ` : ''}${esc(call.lineLabel || call.line || '')} · ${esc(call.directionLabel)}</div>
      </div>
      <div class="row-meta">${esc(call.atLabel)}<br />${call.durationSec ? esc(call.durationLabel) : '<span class="muted">no answer</span>'}</div>
      <button class="icon-btn" data-action="fill-number" data-number="${esc(call.number)}" title="Dial ${esc(call.number)}" aria-label="Dial ${esc(call.number)}">↗</button>
    </div>`;
}

function dialer(snapshot) {
  const activeLines = snapshot?.lines?.active ?? [];
  // A handset with no registered line refuses every dial, so say why here
  // rather than letting the Call button produce a dead end.
  const chosen = activeLines.find((line) => line.id === state.dial.account) ?? activeLines[0] ?? null;
  const blocked = !chosen || !chosen.registered;
  const blockedWhy = !chosen
    ? 'No line is configured on this handset, so there is nothing to dial from.'
    : chosen.statusKey === 'disabled'
      ? `Line ${chosen.id} (${chosen.label || chosen.extension}) is disabled on the handset. Enable the account there, or pick another line.`
      : chosen.failed
        ? `Line ${chosen.id} (${chosen.label || chosen.extension}) cannot register with ${chosen.server || 'its server'}, so the handset will not place a call on it. Check that the registrar is up and accepts ${chosen.extension}.`
        : `Line ${chosen.id} (${chosen.label || chosen.extension}) is still registering with ${chosen.server || 'its server'}. Calls go through once it registers.`;
  const keys = [
    ['1', ''], ['2', 'ABC'], ['3', 'DEF'],
    ['4', 'GHI'], ['5', 'JKL'], ['6', 'MNO'],
    ['7', 'PQRS'], ['8', 'TUV'], ['9', 'WXYZ'],
    ['*', ''], ['0', '+'], ['#', ''],
  ];
  const number = state.dial.number;
  const q = state.contacts.q.toLowerCase();
  const pool = [
    ...state.contacts.list,
    ...state.recent.map((c) => ({ number: c.number, name: c.name })),
  ].filter((entry) => entry.number);
  const seen = new Set();
  const matches = pool
    .filter((entry) => {
      if (seen.has(entry.number)) return false;
      seen.add(entry.number);
      if (!q) return true;
      return `${entry.name} ${entry.number}`.toLowerCase().includes(q);
    })
    .slice(0, 40);

  const contactList = matches.length
    ? matches.map((entry) => `
        <div class="row">
          <div class="dir" aria-hidden="true">☎</div>
          <div class="row-main">
            <div class="row-title">${esc(entry.name || entry.number)}</div>
            <div class="row-sub mono">${esc(entry.number)}</div>
          </div>
          <button class="btn sm" data-action="fill-number" data-number="${esc(entry.number)}">Use</button>
        </div>`).join('')
    : `<div class="empty"><span class="icon">☎</span><strong>${q ? 'Nothing matches' : 'No contacts yet'}</strong>${q ? 'Try another name or number.' : 'Recent calls and the phone book appear here.'}</div>`;

  return `
    <div class="grid dial">
      <div class="card">
        <div class="card-head">
          <span class="title">Dial</span>
          <select class="select" style="margin-left:auto;width:auto" data-action="line-select" aria-label="Line to dial from">
            ${activeLines.length
              ? activeLines.map((line) => `<option value="${esc(line.id)}" ${line.id === state.dial.account ? 'selected' : ''}>${esc(line.label || line.extension)} · ${esc(line.extension)}${line.registered ? '' : ' (not registered)'}</option>`).join('')
              : '<option value="1">No lines configured</option>'}
          </select>
        </div>

        <div class="dial-number">
          <div class="value ${number ? '' : 'empty'}">${esc(number || 'Enter a number')}</div>
          <button class="icon-btn" data-action="dial-clear" title="Clear" aria-label="Clear number">⌫</button>
        </div>

        <div class="keypad">
          ${keys.map(([digit, letters]) => `
            <button class="key" data-action="dial-key" data-key="${esc(digit)}">${esc(digit)}${letters ? `<small>${esc(letters)}</small>` : ''}</button>`).join('')}
        </div>

        ${blocked
          ? `<div class="banner warn"><span aria-hidden="true">⚠</span><span>${esc(blockedWhy)}</span></div>`
          : ''}

        <div class="dial-actions">
          <button class="btn primary" data-action="dial-call" ${state.dial.busy || !number || blocked ? 'disabled' : ''}>Call</button>
          <button class="btn danger" data-action="dial-hangup" ${snapshot?.talking ? '' : 'disabled'}>Hang up</button>
        </div>
        <div class="card-body" style="padding-top:0"><p class="small muted" style="margin:0">The handset dials on speakerphone through the selected line. Keys and Enter work from the keyboard.</p></div>
      </div>

      <div class="card flush">
        <div class="card-head">
          <span class="title">Contacts</span>
          <span class="sub">${state.contacts.list.length + state.recent.length} known</span>
        </div>
        <div style="padding:0 16px 12px">
          <input class="input" type="search" placeholder="Search name or number" value="${esc(state.contacts.q)}" data-role="contact-search" aria-label="Search contacts" />
        </div>
        <div class="list" style="max-height:520px;overflow:auto">${contactList}</div>
      </div>
    </div>`;
}

function callsView() {
  const { rows, total, page, pages, filter, q, loading, error } = state.calls;
  const chips = [
    ['all', 'All calls'],
    ['dialed', 'Outgoing'],
    ['received', 'Received'],
    ['missed', 'Missed'],
  ];

  const body = loading && !rows.length
    ? `<div class="empty">${'<div class="skeleton" style="height:16px;margin:8px 16px"></div>'.repeat(6)}</div>`
    : error
      ? `<div class="empty"><span class="icon">⚠</span><strong>Could not load the call log</strong>${esc(error)}</div>`
      : rows.length
        ? rows.map((call) => `
            <tr>
              <td><span class="pill ${call.direction === 'missed' ? 'bad' : call.direction === 'dialed' ? '' : 'ok'}">${esc(call.directionLabel)}</span></td>
              <td>
                <div class="truncate"><strong>${esc(call.name || call.number || 'Unknown')}</strong></div>
                ${call.name ? `<div class="small muted mono">${esc(call.number)}</div>` : ''}
              </td>
              <td class="truncate">${esc(call.lineLabel || call.line || '—')}</td>
              <td class="num">${esc(call.atLabel)}</td>
              <td class="num">${call.durationSec ? esc(call.durationLabel) : '<span class="muted">—</span>'}</td>
              <td class="right"><button class="btn sm ghost" data-action="fill-number" data-number="${esc(call.number)}">Dial</button></td>
            </tr>`).join('')
        : `<tr><td colspan="6"><div class="empty"><span class="icon">☰</span><strong>No calls match</strong>${q ? 'Clear the search or pick another filter.' : 'The phone has no calls in this list.'}</div></td></tr>`;

  return `
    <div class="grid cols-4">
      <div class="stat"><div class="label">Logged calls</div><div class="value">${state.stats?.total ?? '—'}</div><div class="foot">on the handset</div></div>
      <div class="stat"><div class="label">Today</div><div class="value">${state.stats?.today ?? '—'}</div><div class="foot">${state.stats?.todayMissed ?? 0} missed</div></div>
      <div class="stat"><div class="label">Talk time today</div><div class="value">${durationText(state.stats?.talkSecondsToday ?? 0)}</div><div class="foot">answered calls</div></div>
      <div class="stat"><div class="label">Matching filter</div><div class="value">${total}</div><div class="foot">${esc(filter)}</div></div>
    </div>

    <div class="card flush">
      <div class="inline" style="padding:14px 16px;gap:10px">
        <div class="chips">
          ${chips.map(([value, label]) => `<button class="chip-btn" data-action="calls-filter" data-filter="${value}" aria-pressed="${filter === value}">${label}</button>`).join('')}
        </div>
        <input class="input" type="search" style="margin-left:auto;max-width:260px" placeholder="Search number, name, line" value="${esc(q)}" data-role="calls-search" aria-label="Search calls" />
      </div>
      <table class="table">
        <thead>
          <tr><th>Direction</th><th>Party</th><th>Line</th><th>When</th><th>Duration</th><th></th></tr>
        </thead>
        <tbody>${body}</tbody>
      </table>
      <div class="pager">
        <span class="small muted">Page ${page} of ${pages} · ${total} calls</span>
        <span class="grow"></span>
        <button class="btn sm ghost" data-action="calls-page" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>Previous</button>
        <button class="btn sm ghost" data-action="calls-page" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>Next</button>
      </div>
    </div>`;
}

function statusPill(line) {
  if (!line.used) return '<span class="pill">unused</span>';
  const tone = { registered: 'ok', failed: 'bad', registering: 'warn' }[line.statusKey] ?? '';
  return `<span class="pill ${tone}"><span class="dot"></span>${esc(line.statusLabel)}</span>`;
}

function linesView(snapshot) {
  if (!snapshot) return skeleton();
  const { all, planned = [], active, registered, failed = 0 } = snapshot.lines;
  // The handset always reports 16 slot rows, and most handsets use five. Listing
  // the other eleven as "empty slot" is the handset's data model leaking into the
  // operator's screen: it says nothing, and it buries the lines that matter.
  const used = all.filter((line) => line.used);
  const emptyCount = all.length - used.length;
  const shown = state.showAllSlots ? all : used;
  // Plan lines the handset has not fetched yet: shown so the add is visible, and
  // removable here because the plan, not the phone, is what the add changed.
  const pendingRows = planned.map((line) => `
    <tr>
      <td class="num">${esc(line.id)}</td>
      <td><strong>${esc(line.label || line.displayName || '—')}</strong></td>
      <td class="num mono">${esc(line.extension || '—')}</td>
      <td class="num mono">${esc(line.server || '—')}</td>
      <td><span class="pill warn"><span class="dot"></span>${esc(line.statusLabel)}</span></td>
      <td class="right">
        <button class="btn sm ghost" data-action="remove-line" data-line="${esc(line.id)}">Remove</button>
      </td>
    </tr>`).join('');
  const rows = shown.map((line) => `
    <tr>
      <td class="num">${esc(line.id)}</td>
      <td>${line.used ? `<strong>${esc(line.label || line.displayName || '—')}</strong>` : '<span class="muted">unused</span>'}</td>
      <td class="num mono">${esc(line.extension || '—')}</td>
      <td class="num mono">${esc(line.server || '—')}</td>
      <td>${statusPill(line)}</td>
      <td class="right">
        ${line.used ? `<button class="btn sm ghost" data-action="edit-line" data-line="${esc(line.id)}">Edit</button>` : ''}
        ${line.used ? `<button class="btn sm ghost" data-action="remove-line" data-line="${esc(line.id)}">Remove</button>` : ''}
        ${line.used && line.registered ? `<button class="btn sm ghost" data-action="dial-line" data-account="${esc(line.id)}" data-number="${esc(line.extension)}">Test call</button>` : ''}
      </td>
    </tr>`).join('');

  return `
    <div class="grid cols-3">
      <div class="stat"><div class="label">Active lines</div><div class="value">${active.length}</div><div class="foot">of 16 account slots</div></div>
      <div class="stat"><div class="label">Registered</div><div class="value">${registered}</div><div class="foot">${failed} failing</div></div>
      <div class="stat"><div class="label">Registrar</div><div class="value mono" style="font-size:16px">${esc(snapshot.voice.registrar || 'not set')}</div><div class="foot">${esc(snapshot.voice.port)}/${esc(snapshot.voice.transport)}</div></div>
    </div>

    ${failed > 0
      ? `<div class="banner bad"><span aria-hidden="true">⚠</span><span>${failed} configured line${failed === 1 ? '' : 's'} failed to register. Check the registrar address, the transport/port pair and the account password before blaming the handset — the phone reports the failure, it does not cause it.</span></div>`
      : ''}

    <div class="card flush">
      <table class="table">
        <thead><tr><th>#</th><th>Label</th><th>Extension</th><th>Server</th><th>Status</th><th></th></tr></thead>
                  <tbody>${rows + pendingRows || `<tr><td colspan="6"><div class="empty"><span class="icon">⊞</span><strong>No line is configured</strong>This handset has 16 empty account slots. Add a line here and point the phone at the console.</div></td></tr>`}</tbody>
      </table>
      <div class="card-actions">
        ${emptyCount > 0 ? `<span class="small muted">${emptyCount} empty account slot${emptyCount === 1 ? '' : 's'}${state.showAllSlots ? '' : ' hidden'}</span>` : '<span class="small muted">Names, caller IDs and servers come from the provisioning file.</span>'}
        ${planned.length ? `<span class="small muted">· ${planned.length} awaiting the handset's next fetch</span>` : ''}
        <span class="grow"></span>
        ${emptyCount > 0 ? `<button class="btn ghost sm" data-action="toggle-slots">${state.showAllSlots ? 'Hide empty slots' : `Show all ${all.length} slots`}</button>` : ''}
        <button class="btn primary sm" data-action="add-line">Add line</button>
        <button class="btn ghost sm" data-action="provision-now">Send to handset</button>
      </div>
    </div>`;
}

/** Whether the reveal window is still open on this paint. */
const revealed = () => Boolean(state.reveal.url && Date.now() < state.reveal.until);

function provisioningView(snapshot) {
  const data = state.provisioning.data;
  if (state.provisioning.loading && !data) return skeleton();
  if (state.provisioning.error) return errorBanner(state.provisioning.error);
  if (!data) return skeleton();

  // Several findings are one problem seen several times (five lines, five
  // "no password" warnings). A stack of identical banners pushes the actual
  // file below the fold, so they are grouped under one summary.
  const warnings = data.warnings ?? [];
  const worst = warnings.some((w) => w.level === 'danger') ? 'bad' : 'warn';
  const notice = !warnings.length
    ? `<div class="banner info"><span aria-hidden="true">✓</span><div class="banner-body"><strong>Nothing to fix.</strong>${data.accounts} line${data.accounts === 1 ? '' : 's'}, a registrar and a provisioning URL.</div></div>`
    : warnings.length === 1
      ? `<div class="banner ${warnings[0].level === 'danger' ? 'bad' : 'warn'}"><span aria-hidden="true">${warnings[0].level === 'danger' ? '⚠' : '!'}</span><div class="banner-body">${esc(warnings[0].text)}</div></div>`
      : `<div class="banner ${worst}">
           <span aria-hidden="true">${worst === 'bad' ? '⚠' : '!'}</span>
           <div class="banner-body">
             <strong>${warnings.length} things to fix before a handset can use this file</strong>
             <ul>${warnings.map((w) => `<li>${esc(w.text)}</li>`).join('')}</ul>
           </div>
         </div>`;

  return `
    ${data.fileError ? `<div class="banner bad"><span aria-hidden="true">⚠</span><div class="banner-body">${esc(data.fileError)}</div></div>` : ''}
    ${data.lastFetch
      ? ''
      : `<div class="banner warn"><span aria-hidden="true">!</span><div class="banner-body"><strong>No handset has fetched this file since the console started.</strong>
           Saving the Settings page still writes the file, but nothing applies it until Auto Provision on the handset is enabled and points here. The handset answers \`/api/autop/now\` with \`ret: ok\` even when Auto Provision is closed, so that answer alone is not proof of a fetch.</div></div>`}
    ${notice}

    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">What the phone fetches</span><span class="sub">by MAC</span></div>
        <div class="copy">
          <input class="input mono" readonly value="${esc(revealed() ? state.reveal.url : data.url)}" aria-label="Provisioning URL" />
          ${data.tokenSet
            ? `<button class="btn ghost" data-action="reveal-url">${revealed() ? 'Hide' : 'Reveal'}</button>${revealed() ? '<button class="btn" data-action="copy-url">Copy</button>' : ''}`
            : '<button class="btn" data-action="copy-url">Copy</button>'}
        </div>
        ${data.tokenSet
          ? `<p class="small muted">${revealed()
            ? 'The token is on screen for thirty seconds — copy it into the reset handset now.'
            : 'The page was not given the token. Reveal asks this console for the URL over a POST and shows it here for thirty seconds; the real string also lives in <span class="mono">PROVISION_TOKEN</span>.'}</p>`
          : ''}
        <div class="kv">
          <div class="kv-row"><span class="k">File</span><span class="v mono">${esc(data.fileName)}</span></div>
          <div class="kv-row"><span class="k">Lines</span><span class="v">${data.accounts}</span></div>
          <div class="kv-row"><span class="k">Last fetch</span><span class="v">${data.lastFetch
            ? `${esc(new Date(data.lastFetch.at).toLocaleString())} <span class="muted">from</span> <span class="mono">${esc(data.lastFetch.remote || 'unknown')}</span>`
            : '<span class="pill warn">never</span>'}</span></div>
          <div class="kv-row"><span class="k">Source</span><span class="v mono truncate">${esc(data.source || 'not created yet')}</span></div>
          <div class="kv-row"><span class="k">URL token</span><span class="v">${data.tokenSet ? '<span class="pill ok">required</span>' : '<span class="pill warn">open on the LAN</span>'}</span></div>
        </div>
        <div class="inline">
          <a class="btn primary" href="/api/provisioning/raw">Download .cfg</a>
          <button class="btn ghost" data-action="load-provisioning">Regenerate</button>
        </div>
        <p class="small muted">The download contains the real SIP passwords; the preview below never does.</p>
      </div>

      <div class="card">
        <div class="card-head"><span class="title">Point a handset at it</span><span class="sub">zero-touch</span></div>
        <div class="stack small">
          <div><span class="muted">1.</span> Put this console on an address the phone can reach (set <span class="mono">HOST=0.0.0.0</span>) and keep <span class="mono">PROVISION_TOKEN</span> set.</div>
          <div><span class="muted">2.</span> On the handset: <span class="mono">Settings → Auto Provision</span>, or DHCP option 66 pointing at <span class="mono">${esc(data.url.split('/provision/')[0] || data.url)}</span>.</div>
          <div><span class="muted">3.</span> The phone polls every <span class="mono">${esc(snapshot?.config?.provisioning ? 60 : 60)}</span> minutes and after every boot.</div>
          <div><span class="muted">4.</span> Lines, time and identity are rewritten; the device keeps its own LCD logo.</div>
        </div>
        <div class="banner info"><span aria-hidden="true">i</span><span>This template is ours: generated from this console's configuration, not copied from the platform's vendor template.</span></div>
      </div>
    </div>

    <div class="section"><h2>Generated config</h2><span class="hint">passwords masked — the download is the real file</span></div>
    <pre class="pre">${esc(data.preview)}</pre>`;
}

function brandingView(snapshot) {
  if (!snapshot) return skeleton();
  const branding = snapshot.config.brand;
  const deviceNow = snapshot.device;

  return `
    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">This product</span><span class="sub">${esc(branding.vendor)}</span></div>
        <div class="kv">
          <div class="kv-row"><span class="k">Product</span><span class="v">${esc(branding.product)}</span></div>
          <div class="kv-row"><span class="k">Brand</span><span class="v">${esc(branding.name)}</span></div>
          <div class="kv-row"><span class="k">Vendor</span><span class="v">${esc(branding.vendor)}</span></div>
          <div class="kv-row"><span class="k">Accent</span><span class="v mono">${esc(branding.accent)}</span></div>
          <div class="kv-row"><span class="k">Support</span><span class="v">${esc(branding.supportEmail || 'not set')}</span></div>
        </div>
        <p class="small muted">Console chrome, titles, the provisioning header and every account label are ${esc(branding.name)}. Nothing in this product cites a carrier or a distributor.</p>
      </div>

      <div class="card">
        <div class="card-head"><span class="title">What the handset presents</span><span class="sub">read from the device</span></div>
        <div class="kv">
          <div class="kv-row"><span class="k">Web title</span><span class="v">${esc(deviceNow.name || '—')}</span></div>
          <div class="kv-row"><span class="k">Logo link</span><span class="v mono truncate">${esc(deviceNow.vendorLink || '—')}</span></div>
          <div class="kv-row"><span class="k">Model</span><span class="v">${esc(deviceNow.model)}</span></div>
          <div class="kv-row"><span class="k">Serial</span><span class="v mono">${esc(deviceNow.serial || '—')}</span></div>
        </div>
        <div class="banner warn">
          <span aria-hidden="true">!</span>
          <span>These strings come from the device's own firmware resources. Provisioning rewrites the lines and the phone name; the LCD logo and web title are device assets and stay where they are.</span>
        </div>
      </div>
    </div>

    <div class="section"><h2>Where the brand is applied</h2><span class="hint">every surface this product owns</span></div>
    <div class="card flush">
      <table class="table">
        <thead><tr><th>Surface</th><th>Controlled by</th><th>Value</th></tr></thead>
        <tbody>
          <tr><td>Console UI</td><td class="muted">this product</td><td>${esc(branding.product)}</td></tr>
          <tr><td>Provisioning header</td><td class="muted">generated .cfg</td><td><span class="mono"># ${esc(branding.product)} provisioning</span></td></tr>
          <tr><td>Line labels on the screen</td><td class="muted">generated .cfg</td><td><span class="mono">account.N.label</span> · <span class="mono">display_name</span></td></tr>
          <tr><td>LCD logo / wallpaper</td><td class="muted">device resources</td><td class="muted">uploaded once per handset, deliberately not in the config file</td></tr>
        </tbody>
      </table>
    </div>`;
}

/* --------------------------------------------------------------- settings -- */

async function loadSettings() {
  state.settings.loading = true;
  state.settings.error = null;
  render();
  try {
    state.settings.data = await api('/api/settings');
    state.settings.autop = state.settings.autop ?? null;
  } catch (error) {
    state.settings.error = error.message;
  } finally {
    state.settings.loading = false;
    render();
  }
}

/** The control a field needs, already carrying whatever has been typed into it. */
function settingControl(field) {
  const value = state.settings.draft[field.key] ?? field.value;
  if (field.type === 'readonly') {
    return `<span class="setting-readonly mono small">${esc(value) || '<span class="muted">—</span>'}</span>`;
  }
  if (field.type === 'bool') {
    return `<select class="select" data-setting-key="${esc(field.key)}">
      <option value="1"${value === '1' ? ' selected' : ''}>On</option>
      <option value="0"${value === '0' ? ' selected' : ''}>Off</option>
    </select>`;
  }
  if (field.type === 'secret') {
    return `<input class="input" type="password" autocomplete="new-password" data-setting-key="${esc(field.key)}"
      placeholder="${field.set ? 'stored — type to replace' : 'not set'}" value="${esc(state.settings.draft[field.key] ?? '')}" />`;
  }
  return `<input class="input" type="text" data-setting-key="${esc(field.key)}" value="${esc(value)}" />`;
}

function settingsView() {
  const s = state.settings;
  if (s.error) return errorBanner(s.error);
  if (!s.data) return skeleton();
  const { provisioned: catalogue, reported, autop } = s.data;
  const q = s.filter.trim().toLowerCase();
  const groups = catalogue.groups
    .map((group) => ({ ...group, fields: group.fields.filter((field) => !q || `${field.label} ${field.key}`.toLowerCase().includes(q)) }))
    .filter((group) => group.fields.length);
  const changed = Object.keys(s.draft).length;
  const editable = catalogue.editable > 0;

  return `
    <div class="section"><h2>Autoprovision settings</h2><span class="hint">${catalogue.count} set in the file · delivered on submit</span></div>
    <div class="card"><div class="card-body">
      <p class="small muted" style="margin:0">${esc(s.data.coverage)}</p>
      <p class="small ${s.data.lastFetch ? 'muted' : ''}" style="margin:0">${s.data.lastFetch
        ? `Last fetch of this file: ${esc(new Date(s.data.lastFetch.at).toLocaleString())} from ${esc(s.data.lastFetch.remote || 'unknown')} (this console's own address means the handset has not fetched it).`
        : 'No fetch from the handset since this console started. Saving writes the file; the handset only applies it once Auto Provision points here.'}</p>
      ${autop ? (autop.ok
        ? `<div class="banner ok"><span aria-hidden="true">✓</span><div class="banner-body">Handset asked to fetch now — it answered <span class="mono">${esc(autop.result?.data ?? 'ok')}</span>.</div></div>`
        : `<div class="banner bad"><span aria-hidden="true">⚠</span><div class="banner-body">Saved, but the fetch request failed: ${esc(autop.error || 'no answer')}</div></div>`)
        : ''}
    </div></div>
    <div class="card">
      <div class="card-body stack">
        <div class="settings-toolbar">
          <input class="input settings-search" data-role="settings-search" placeholder="Filter settings" value="${esc(s.filter)}" aria-label="Filter settings" />
          <span class="small muted" data-settings-count>${changed ? `${changed} unsaved change${changed === 1 ? '' : 's'}` : 'no unsaved changes'}</span>
          <button class="btn primary" data-action="settings-save"${changed ? '' : ' disabled'}>Save &amp; fetch now</button>
        </div>
        <div class="settings-toolbar">
          <input class="input" data-new-key placeholder="New autoprovision key (features.dnd.enable)" aria-label="New autoprovision key" />
          <input class="input" data-new-value placeholder="Value" aria-label="Value" />
          <button class="btn ghost" data-action="settings-add">Add key</button>
        </div>
        ${s.saved ? `<div class="banner ok"><span aria-hidden="true">✓</span><div class="banner-body">Wrote ${s.saved.written} setting${s.saved.written === 1 ? '' : 's'} to the provisioning file.</div></div>` : ''}
      </div>
    </div>
    ${groups.map((group) => `
      <div class="section"><h2>${esc(group.label)}</h2><span class="hint">${group.fields.length}</span></div>
      <div class="card"><div class="card-body">
        ${group.fields.map((field) => `
          <div class="setting-row">
            <div>
              <div>${esc(field.label)}</div>
              <div class="setting-key">${esc(field.key)}</div>
            </div>
            <div class="setting-value">${settingControl(field)}</div>
          </div>`).join('')}
      </div></div>`).join('') || '<div class="card"><div class="card-body muted">No setting matches that filter.</div></div>'}
    ${reported?.count ? `<details class="card"><summary style="cursor:pointer;padding:14px 16px">Reported by the handset · ${reported.count} values (read-only)</summary>
      <div class="card-body">${reported.groups.flatMap((group) => group.fields).map((field) => `
        <div class="setting-row">
          <div><div>${esc(field.label)}</div><div class="setting-key">${esc(field.key)}</div></div>
          <div class="setting-value"><span class="setting-readonly mono small">${esc(field.value) || '<span class="muted">—</span>'}</span></div>
        </div>`).join('')}</div></details>` : ''}`;
}

/* ----------------------------------------------------------------- render -- */

// A refresh can land mid-click and replace the element under the pointer, which
// silently drops the press (a keypad digit, a filter chip). Hold the render
// until the pointer is released instead of losing the interaction.
let pointerDown = false;
let renderPending = false;
document.addEventListener('pointerdown', () => { pointerDown = true; }, true);
document.addEventListener('pointerup', () => {
  pointerDown = false;
  if (renderPending) { renderPending = false; render(); }
}, true);
document.addEventListener('pointercancel', () => { pointerDown = false; }, true);

function render() {
  if (pointerDown) { renderPending = true; return; }
  const view = state.view;
  const snapshot = state.snapshot;

  const [heading, subtitle] = TITLES[view] ?? TITLES.overview;
  $('#view-title').textContent = heading;
  $('#view-sub').textContent = subtitle;
  $('#topbar-chips').innerHTML = statusChips(snapshot);
  $('#last-updated').textContent = state.lastUpdated ? `updated ${when(state.lastUpdated.toISOString())}` : '';
  // The way back to the other consoles, from wherever this one lives.
  const hubLink = $('#hub-link');
  if (hubLink) hubLink.href = snapshot?.hub?.url || 'http://127.0.0.1:8900';
  const footDot = $('#foot-dot');
  if (footDot) footDot.className = `dot ${state.snapshotError ? 'bad' : snapshot ? 'ok' : ''}`;
  $('#foot-version').textContent = snapshot?.product ? `v${snapshot.product.version}` : '';
  $('#foot-estate').textContent = snapshot?.telno?.configured
    ? snapshot.telno.linked ? `Estate: ${snapshot.telno.device?.site || 'linked'}` : 'Estate: not in inventory'
    : 'Estate not linked';
  $('#nav-calls-badge').textContent = state.stats?.today ? String(state.stats.today) : '';

  $$('.nav-item').forEach((item) => {
    if (item.dataset.view === view) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });

  let html = '';
  if (state.snapshotError && view !== 'provisioning') html += errorBanner(state.snapshotError);

  switch (view) {
    case 'dial': html += dialer(snapshot); break;
    case 'calls': html += callsView(); break;
    case 'lines': html += linesView(snapshot); break;
    case 'provisioning': html += provisioningView(snapshot); break;
    case 'branding': html += brandingView(snapshot); break;
    case 'settings': html += settingsView(); break;
    default: html += overview(snapshot);
  }

  $('#view').innerHTML = html;

  if (state.focusRole) {
    const el = $(`[data-role="${state.focusRole}"]`);
    if (el) {
      el.focus();
      if (el.setSelectionRange) el.setSelectionRange(el.value.length, el.value.length);
    }
    state.focusRole = null;
  }
}

/* -------------------------------------------------------------- behaviours -- */

function setView(view) {
  state.view = view;
  if (location.hash !== `#/${view}`) history.replaceState(null, '', `#/${view}`);
  render();
  if (view === 'overview') loadCalls();
  if (view === 'calls') loadCalls({ quiet: false });
  if (view === 'dial') loadContacts();
  if (view === 'provisioning') loadProvisioning();
  if (view === 'settings') loadSettings();
}

function pressKey(key) {
  if (key === 'backspace') {
    state.dial.number = state.dial.number.slice(0, -1);
  } else if (key === 'clear') {
    state.dial.number = '';
  } else if (state.dial.number.length < 32) {
    state.dial.number += key;
  }
  render();
}

async function placeCall(number = state.dial.number, account = state.dial.account) {
  const value = String(number || '').trim();
  if (!value) return toast('Enter a number first.', 'bad');
  state.dial.busy = true;
  render();
  try {
    await api('/api/dial', { method: 'POST', body: JSON.stringify({ number: value, account }) });
    toast(`Dialling ${value} on line ${account}.`);
    state.dial.number = value;
    setTimeout(() => loadSnapshot({ quiet: true }), 1200);
  } catch (error) {
    toast(error.message, 'bad', 6000);
  } finally {
    state.dial.busy = false;
    render();
  }
}

document.addEventListener('click', async (event) => {
  const target = event.target.closest('[data-action]');
  if (!target) return;
  const action = target.dataset.action;

  if (action === 'nav') return setView(target.dataset.view);
  if (action === 'refresh') { await loadSnapshot({ quiet: true }); return loadCalls(); }
  if (action === 'dial-key') return pressKey(target.dataset.key);
  if (action === 'dial-clear') return pressKey('clear');
  if (action === 'dial-call') return placeCall();
  if (action === 'dial-line') return placeCall(target.dataset.number, target.dataset.account);
  if (action === 'fill-number') {
    state.dial.number = target.dataset.number ?? '';
    if (state.view !== 'dial') setView('dial');
    else render();
    return;
  }
  if (action === 'dial-hangup') {
    try {
      await api('/api/hangup', { method: 'POST' });
      toast('Hung up.');
      setTimeout(() => loadSnapshot({ quiet: true }), 800);
    } catch (error) {
      toast(error.message, 'bad');
    }
    return;
  }
  if (action === 'reboot') {
    const ok = await confirmDialog({
      title: 'Reboot the handset?',
      body: 'The phone drops every call in progress and is unreachable for about a minute. The console reconnects on its own.',
      confirmLabel: 'Reboot now',
      danger: true,
    });
    if (!ok) return;
    try {
      await api('/api/reboot', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      toast('Handset is rebooting.');
      setTimeout(() => loadSnapshot({ quiet: true }), 5000);
    } catch (error) {
      toast(error.message, 'bad');
    }
    return;
  }
  if (action === 'calls-filter') {
    state.calls.filter = target.dataset.filter;
    state.calls.page = 1;
    return loadCalls({ quiet: false });
  }
  if (action === 'calls-page') {
    state.calls.page = Number(target.dataset.page);
    return loadCalls({ quiet: false });
  }
  if (action === 'toggle-slots') {
    state.showAllSlots = !state.showAllSlots;
    return render();
  }
  if (action === 'edit-line') {
    const line = (state.snapshot?.lines?.all ?? []).find((entry) => entry.id === target.dataset.line);
    if (!line) return toast('That line is no longer on the handset.', 'bad');
    const values = await lineEditDialog(line);
    if (!values) return;
    try {
      await api(`/api/lines/${encodeURIComponent(line.id)}`, { method: 'POST', body: JSON.stringify(values) });
      toast(`Line ${line.id} saved to the plan. The handset shows it after its next fetch.`);
      await loadSnapshot({ quiet: true });
      if (state.view === 'provisioning') await loadProvisioning();
    } catch (error) {
      toast(error.message, 'bad');
    }
    return;
  }
  if (action === 'add-line') {
    const values = await lineAddDialog(state.snapshot);
    if (!values) return;
    try {
      const result = await api('/api/lines', { method: 'POST', body: JSON.stringify(values) });
      toast(`Line ${result.account} added to the plan. The handset has it after its next fetch.`);
      await loadSnapshot({ quiet: true });
    } catch (error) {
      toast(error.message, 'bad', 6000);
    }
    return;
  }
  if (action === 'remove-line') {
    // Planned first: `all` carries all 16 device slots, so an empty slot has the
    // same id as a pending plan line and would win the lookup with the wrong wording.
    const line = [...(state.snapshot?.lines?.planned ?? []), ...(state.snapshot?.lines?.all ?? [])]
      .find((entry) => entry.id === target.dataset.line);
    if (!line) return toast('That line is no longer in the plan.', 'bad');
    const name = line.label || line.extension || `Line ${line.id}`;
    const ok = await confirmDialog({
      title: `Remove ${name}?`,
      body: line.pending
        ? `Line ${line.id} is removed from the provisioning plan, including the SIP password stored there. It has not reached the handset yet, so nothing on the phone changes.`
        : `Line ${line.id} is removed from the provisioning plan, including the SIP password stored there. The generated file will carry account.${line.id}.enable = 0; the handset keeps the account until its next fetch.`,
      confirmLabel: 'Remove line',
      danger: true,
    });
    if (!ok) return;
    try {
      await api(`/api/lines/${encodeURIComponent(line.id)}/remove`, { method: 'POST' });
      toast(line.pending
        ? `Line ${line.id} removed from the plan. It was never sent to the handset, so the phone is unchanged.`
        : `Line ${line.id} removed from the plan. The handset turns it off when it next fetches.`, 'ok', 6000);
      await loadSnapshot({ quiet: true });
    } catch (error) {
      toast(error.message, 'bad', 6000);
    }
    return;
  }
  if (action === 'provision-now') {
    target.disabled = true;
    try {
      // The route waits briefly for the file request itself, so this reports what
      // happened rather than repeating the handset's acknowledgement.
      const result = await api('/api/provision/now', { method: 'POST' });
      if (result.fetched) {
        toast(`Handset fetched the file at ${new Date(result.fetch.at).toLocaleTimeString()} from ${result.fetch.remote || 'unknown'}.`, 'ok');
      } else {
        toast(result.note || 'The handset accepted the command but did not fetch the file.', 'bad', 8000);
      }
      await loadSnapshot({ quiet: true });
      if (state.view === 'provisioning') await loadProvisioning();
    } catch (error) {
      toast(error.message, 'bad');
    } finally {
      target.disabled = false;
    }
    return;
  }
  if (action === 'reveal-url') {
    if (revealed()) {
      state.reveal = { url: '', until: 0 };
      return render();
    }
    target.disabled = true;
    try {
      // A deliberate POST, not a page load: the token is not in the markup, and this
      // console refuses the route without `confirm`. The answer is no-store.
      const answer = await api('/api/provision/reveal', { method: 'POST', body: JSON.stringify({ confirm: true }) });
      state.reveal = { url: answer.url, until: Date.now() + (answer.expiresInSec ?? 30) * 1000 };
      render();
      toast('Token URL shown for 30 seconds — copy it now.');
      setTimeout(() => {
        if (Date.now() >= state.reveal.until) {
          state.reveal = { url: '', until: 0 };
          render();
        }
      }, ((answer.expiresInSec ?? 30) + 1) * 1000);
    } catch (error) {
      toast(error.message, 'bad');
      target.disabled = false;
    }
    return;
  }
  if (action === 'copy-url') {
    if (state.provisioning.data?.tokenSet && !revealed()) {
      return toast('Reveal the URL first; the page does not hold the token.', 'bad');
    }
    const input = $('input[aria-label="Provisioning URL"]');
    try {
      await navigator.clipboard.writeText(input.value);
      toast('Provisioning URL copied.');
    } catch {
      input.select();
      toast('Select and copy the highlighted URL.', 'bad');
    }
    return;
  }
  if (action === 'load-provisioning') return loadProvisioning();
  if (action === 'settings-add') {
    const key = $('[data-new-key]')?.value.trim() ?? '';
    const value = $('[data-new-value]')?.value ?? '';
    if (!key) return toast('Enter a config key first.', 'bad');
    if (!/^[A-Za-z0-9_.\-\[\]]{1,80}$/.test(key)) return toast('That is not a config key: letters, digits, dots, dashes and brackets only.', 'bad');
    state.settings.draft[key] = value;
    return render();
  }
  if (action === 'settings-save') {
    const draft = state.settings.draft;
    if (!Object.keys(draft).length) return toast('Nothing to save.', 'bad');
    target.disabled = true;
    try {
      const result = await api('/api/settings', { method: 'POST', body: JSON.stringify({ changes: draft }) });
      state.settings.saved = { written: result.saved?.length ?? 0 };
      state.settings.autop = result.autop ?? null;
      state.settings.draft = {};
      toast(result.autop?.ok
        ? `Saved ${result.saved.length} setting${result.saved.length === 1 ? '' : 's'} · handset asked to fetch now`
        : `Saved ${result.saved.length} setting${result.saved.length === 1 ? '' : 's'} · the handset did not accept the fetch`, result.autop?.ok ? 'ok' : 'bad');
      await loadSettings();
    } catch (error) {
      toast(error.message, 'bad', 6000);
    } finally {
      target.disabled = false;
    }
    return;
  }
  if (action === 'heartbeat') {
    try {
      await api('/api/telno/heartbeat', { method: 'POST' });
      toast('Check-in sent to the estate.');
      loadSnapshot({ quiet: true });
    } catch (error) {
      toast(error.message, 'bad');
    }
    return;
  }
});

document.addEventListener('change', (event) => {
  const action = event.target.dataset?.action;
  if (action === 'line-select') {
    state.dial.account = event.target.value;
  }
});

let searchTimer = null;
document.addEventListener('input', (event) => {
  const role = event.target.dataset?.role;
  if (role === 'calls-search') {
    state.calls.q = event.target.value;
    state.focusRole = role;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { state.calls.page = 1; loadCalls({ quiet: false }); }, 300);
  }
  if (role === 'contact-search') {
    state.contacts.q = event.target.value;
    state.focusRole = role;
    render();
  }
  if (role === 'settings-search') {
    state.settings.filter = event.target.value;
    state.focusRole = role;
    render();
  }
  if (event.target.dataset?.settingKey) {
    state.settings.draft[event.target.dataset.settingKey] = event.target.value;
    // Repainting on every keystroke would take the caret with it, so update just
    // the two things that depend on the draft.
    const count = $('[data-settings-count]');
    const total = Object.keys(state.settings.draft).length;
    if (count) count.textContent = total ? `${total} unsaved change${total === 1 ? '' : 's'}` : 'no unsaved changes';
    const save = $('[data-action="settings-save"]');
    if (save) save.disabled = false;
  }
});
document.addEventListener('change', (event) => {
  if (event.target.dataset?.settingKey) {
    state.settings.draft[event.target.dataset.settingKey] = event.target.value;
    // Only the toolbar's count depends on the draft, so repaint after the control
    // has taken the value rather than on every keystroke.
    render();
  }
});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && state.view === 'dial') return pressKey('clear');
  if (state.view !== 'dial') return;
  if (event.target.matches('input, select, textarea')) return;
  if (/^[0-9*#+]$/.test(event.key)) {
    event.preventDefault();
    return pressKey(event.key);
  }
  if (event.key === 'Backspace') {
    event.preventDefault();
    return pressKey('backspace');
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    return placeCall();
  }
});

/* ------------------------------------------------------------------- boot -- */

const initial = (location.hash.replace(/^#\/?/, '') || 'overview').trim();
state.view = TITLES[initial] ? initial : 'overview';

window.addEventListener('hashchange', () => {
  const view = location.hash.replace(/^#\/?/, '') || 'overview';
  if (TITLES[view] && view !== state.view) setView(view);
});

render();
await loadSnapshot();
loadCalls();
// Opening the console on a deep link (#/dial) used to skip that view's loader,
// so the screen looked empty until you navigated away and back.
if (state.view === 'dial') loadContacts();
if (state.view === 'provisioning') loadProvisioning();
if (state.view === 'settings') loadSettings();

// Ten seconds is the handset's own comfort zone: fast enough that a
// registration flap is visible, slow enough that the console never becomes the
// reason a desk phone is busy.
setInterval(() => {
  if (document.hidden) return;
  loadSnapshot({ quiet: true });
  if (state.view === 'overview' || state.view === 'calls') loadCalls();
}, 10000);
