/**
 * Telno DP7502026 — console.
 *
 * One design language across the family: this file renders from /ui/console.css,
 * the same sheet the T54W and HT802 consoles serve, so the three products cannot
 * drift apart. What differs is the hardware: this is a DECT base, so the screen
 * is about accounts and handsets rather than ports and a dialler.
 *
 * Two rules carried over from the other consoles, because they were learned the
 * hard way on live units:
 *
 *   - Parameter numbers (P4060, P47) are evidence, not an interface. They stay,
 *     one disclosure away, instead of being the table an operator lands on.
 *   - Never state something the device did not say. This firmware exposes no
 *     handset inventory, so the Handsets screen explains that instead of drawing
 *     a list it cannot verify.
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
  busy: false,
  // Which account card is open for editing, and what has been typed into it.
  editing: null,
  draft: { displayName: '', userId: '' },
  // Whether the inline "Add account" form is open. The plan is the only thing an
  // add changes; Apply plan is what writes the base.
  adding: false,
  settings: { data: null, loading: false, error: '', filter: '', draft: {}, saved: null },
  // The token-bearing URL is not held in the page: Reveal asks for it and it lives
  // here only until `until`, when the next paint shows the masked string again.
  reveal: { url: '', until: 0 },
};

const TITLES = {
  overview: ['Overview', 'The base, its accounts and how it is wired'],
  accounts: ['Accounts', 'The SIP accounts this base holds, read back from the device'],
  handsets: ['Handsets', 'What this console can and cannot see of paired handsets'],
  provisioning: ['Provisioning', 'The account plan this product delivers to the base'],
  product: ['Product', 'Identity, voice path and what this build claims'],
  settings: ['Settings', 'Every parameter the base reports, editable here instead of its web interface'],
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

const banner = (tone, icon, text) => `
  <div class="banner ${tone}">
    <span aria-hidden="true">${icon}</span>
    <div class="banner-body">${text}</div>
  </div>`;

/** A platform timestamp in the reader's own clock, 12-hour like the rest of the UI. */
const clock = (value) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
};

/**
 * The platform's row for this base: site, extension, check-in.
 *
 * No link, an unreachable platform, a device the inventory does not have, and the
 * row itself are four different answers, and only the last means the estate is
 * tracking this hardware.
 */
function estatePanel(estate = {}) {
  const row = estate.device;
  const beat = estate.heartbeat ?? {};

  if (!estate.configured) {
    return `${kv([['Platform', '<span class="muted">not linked</span>']])}
      ${banner('info', 'i', 'Set <span class="mono">TELNO_URL</span>, <span class="mono">TELNO_API_KEY</span> and <span class="mono">TELNO_DEVICE_TOKEN</span> to link this console to the Telno estate.')}`;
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
    ${estate.error ? banner('bad', '⚠', esc(estate.error)) : ''}
    <div class="card-body inline" style="padding-top:0">
      <button class="btn sm" data-estate-checkin ${estate.heartbeatEnabled ? '' : 'disabled'}>Check in now</button>
      <span class="small muted">${beat.at ? `last push ${clock(new Date(beat.at).toISOString())}` : 'no check-in yet'}</span>
    </div>`;
}

/* ── overview ──────────────────────────────────────────────────────────── */

function baseCard(device) {
  if (!device?.reachable) {
    return `
      <div class="card">
        <div class="card-head"><span class="title">Base station</span><span class="sub">unreachable</span></div>
        <div class="card-body">
          <p class="small muted" style="margin:0 0 8px">The console could not reach ${esc(device?.host ?? 'the base')}.</p>
          <p class="small" style="margin:0">${esc(device?.error ?? 'No response from the base station.')}</p>
        </div>
      </div>`;
  }
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Base station</span>
        <span class="sub"><span class="dot ok"></span> reachable</span>
      </div>
      ${kv([
        ['Address', `<span class="mono">${esc(device.ip || device.host)}</span>`],
        ['MAC', `<span class="mono">${esc(device.mac)}</span>`],
        ['Model', esc(device.model)],
        ['Firmware', `<span class="mono">${esc(device.firmware)}</span>`],
        ['Serial', `<span class="mono">${esc(device.serial)}</span>`],
        ['Uptime', esc(device.uptime)],
        ['Time source', `<span class="mono">${esc(device.ntp)}</span>`],
        ['Time zone', esc(device.timezone)],
      ])}
    </div>`;
}

function accountsCard(accounts) {
  const configured = (accounts ?? []).filter((account) => account.configured).length;
  return `
    <div class="card">
      <div class="card-head">
        <span class="title">Accounts</span>
        <span class="sub">${configured} of ${accounts?.length ?? 0} configured</span>
      </div>
      ${kv((accounts ?? []).map((account) => [
        `Account ${account.account}`,
        account.configured
          ? `<span class="mono">${esc(account.user || '—')}</span> ${account.displayName ? `<span class="muted small">${esc(account.displayName)}</span>` : ''}`
          : '<span class="muted">empty</span>',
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
      ${voice.usesCantus ? banner('info', 'i', 'Cantus terminates the media; this base speaks SIP. Calls cross at the gateway above — the base is not a Cantus endpoint.') : ''}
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
        ['Certificate subject', `<span class="mono">${esc(tls.subject?.CN || tls.subject?.cn || '—')}</span>`],
        ['Valid until', esc(tls.validTo || '—')],
        ['SHA-256', `<span class="mono small">${esc(tls.fingerprint256 || '—')}</span>`],
      ])}
      ${banner('warn', '!', 'The base serves its factory certificate, so this console records and pins what it observed rather than claiming a public authority verified the channel.')}
    </div>`;
}

function renderOverview() {
  const s = state.state;
  if (!s) return skeleton();
  const accounts = s.accounts ?? [];
  const configured = accounts.filter((account) => account.configured).length;
  const device = s.device ?? {};

  return `
    ${device.sessionLost ? banner('warn', '!', `<strong>The base dropped this console's session.</strong> ${esc(device.error ?? '')}`) : ''}
    <div class="grid cols-3">
      <div class="stat">
        <div class="label">Accounts configured</div>
        <div class="value">${configured}<span class="small muted" style="font-size:15px">/${accounts.length || 2}</span></div>
        <div class="foot">${configured ? 'the base holds these credentials' : 'no SIP account on the base'}</div>
      </div>
      <div class="stat">
        <div class="label">Model</div>
        <div class="value mono" style="font-size:19px">${esc(device.model || '—')}</div>
        <div class="foot">${esc(device.firmware || 'firmware not reported')}</div>
      </div>
      <div class="stat">
        <div class="label">Uptime</div>
        <div class="value" style="font-size:19px">${esc(device.uptime || '—')}</div>
        <div class="foot">${esc(device.ip || device.host || '—')}</div>
      </div>
    </div>

    <div class="section"><h2>Base station</h2><span class="hint">what the device reports about itself</span></div>
    <div class="grid cols-3">
      ${baseCard(device)}
      ${accountsCard(accounts)}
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

/* ── accounts ──────────────────────────────────────────────────────────── */

function accountCard(account, line, disabled = false) {
  const value = (key) => line?.fields?.find((field) => field.key === key)?.value ?? '';
  const configured = Boolean(account?.configured);
  const tone = disabled ? 'warn' : line || configured ? 'ok' : 'warn';
  const label = disabled ? 'removed from plan' : line ? 'in plan' : configured ? 'configured' : 'empty';

  const editing = state.editing === (account?.account ?? line?.account);

  return `
    <div class="card account-card">
      <div class="card-head">
        <span class="port-no">${esc(account?.account ?? line?.account ?? '')}</span>
        <span class="title">${esc(account?.displayName || account?.user || line?.label || 'Empty account')}</span>
        <span class="sub">${pill(tone, label)}</span>
      </div>
      ${editing ? `
        <div class="card-body account-edit">
          <label class="field">
            <span>Name on the handset</span>
            <input class="input" id="edit-name" type="text" maxlength="64" value="${esc(state.draft.displayName)}" placeholder="Front desk" />
          </label>
          <label class="field">
            <span>Caller ID (SIP user)</span>
            <input class="input" id="edit-user" type="text" maxlength="64" value="${esc(state.draft.userId)}" placeholder="201" />
          </label>
          <label class="field">
            <span>SIP password (goes in the plan)</span>
            <input class="input" id="edit-password" type="password" maxlength="64" value="" autocomplete="new-password" placeholder="leave blank to keep the one on the base" />
          </label>
          <p class="small muted" style="margin:0">Name and caller ID are written to the base and read straight back. The password can only go into the plan file — the base never discloses its own — so a provisioning file carries one only once it is typed here.</p>
          <div class="row-actions">
            <button class="btn primary sm" data-save-account="${esc(account?.account ?? line?.account ?? '')}">Save to base</button>
            <button class="btn ghost sm" data-cancel-edit="1">Cancel</button>
          </div>
        </div>` : ''}
      ${kv([
        ['SIP user', account?.user ? `<span class="mono">${esc(account.user)}</span>` : '<span class="muted">not set</span>'],
        ['Auth ID', account?.authId ? `<span class="mono">${esc(account.authId)}</span>` : '<span class="muted">—</span>'],
        ['SIP server', account?.server ? `<span class="mono">${esc(account.server)}</span>` : '<span class="muted">not set</span>'],
        ['Outbound proxy', account?.proxy ? `<span class="mono">${esc(account.proxy)}</span>` : '<span class="muted">—</span>'],
        ['SIP profile', account?.profile !== '' && account?.profile !== undefined ? `<span class="mono">${esc(account.profile)}</span>` : '<span class="muted">—</span>'],
        ['Password', account?.passwordSet ? '<span class="mono">••••••</span> <span class="small muted">set</span>' : '<span class="pill warn">not set</span>'],
        ['Plan label', line?.label ? esc(line.label) : '<span class="muted">not in the plan</span>'],
      ])}
      ${editing ? '' : `
        <div class="card-actions">
          <button class="btn sm ghost" data-edit-account="${esc(account?.account ?? line?.account ?? '')}">Edit account</button>
          ${disabled ? '' : (line || configured) ? `<button class="btn sm ghost" data-remove-account="${esc(account?.account ?? line?.account ?? '')}">Remove</button>` : ''}
        </div>`}
      ${line?.fields?.length ? `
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
          </details>
        </div>` : ''}
    </div>`;
}

/** The inline add form. Account numbers are assigned by the server, which checks
 * both the plan and the base before it picks one. */
function addAccountForm() {
  return `
    <div class="card account-card">
      <div class="card-head">
        <span class="title">Add an account</span>
        <span class="sub">plan only · Apply writes it</span>
      </div>
      <div class="card-body account-edit">
        <label class="field">
          <span>Label</span>
          <input class="input" id="add-label" type="text" maxlength="64" placeholder="Front desk" />
        </label>
        <label class="field">
          <span>Caller ID (SIP user)</span>
          <input class="input" id="add-user" type="text" maxlength="64" placeholder="201" />
        </label>
        <label class="field">
          <span>Auth ID</span>
          <input class="input" id="add-auth" type="text" maxlength="64" placeholder="same as the caller ID" />
        </label>
        <label class="field">
          <span>SIP server</span>
          <input class="input" id="add-server" type="text" maxlength="255" value="${esc(state.state?.voice?.registrar ?? '')}" placeholder="192.168.1.30" />
        </label>
        <label class="field">
          <span>Outbound proxy</span>
          <input class="input" id="add-proxy" type="text" maxlength="255" placeholder="optional" />
        </label>
        <label class="field">
          <span>SIP password (goes in the plan)</span>
          <input class="input" id="add-password" type="password" maxlength="64" autocomplete="new-password" placeholder="4–64 characters" />
        </label>
        <p class="small muted" style="margin:0">This adds a line to the plan file, not to the base. The base changes when you choose Apply plan, and the read-back is what the card will then show.</p>
        <div class="row-actions">
          <button class="btn primary sm" data-save-add="1">Add to plan</button>
          <button class="btn ghost sm" data-cancel-add="1">Cancel</button>
        </div>
      </div>
    </div>`;
}

function renderAccounts() {
  const s = state.state;
  if (!s) return skeleton(2);
  const accounts = s.accounts ?? [];
  const lines = state.plan?.plan ?? [];
  const disabled = state.plan?.disabled ?? [];
  const free = accounts.filter((account) =>
    !lines.some((line) => line.account === account.account) &&
    (!account.configured || disabled.includes(account.account)));

  if (!accounts.length) {
    return s.device?.sessionLost
      ? banner('warn', '!', `<strong>This console has no session on the base right now.</strong> ${esc(s.device.error ?? '')}`)
      : `<div class="card"><div class="empty"><span class="icon">☰</span><strong>No accounts reported</strong>The base did not answer with its account state.</div></div>`;
  }

  return `
    <div class="section"><h2>Lines</h2><span class="hint">one SIP account per slot</span></div>
    ${state.adding ? addAccountForm() : `
      <div class="card-actions" style="margin-bottom:14px">
        <button class="btn primary sm" data-add-account="1" ${free.length ? '' : 'disabled'}>Add account</button>
        <span class="small muted">${free.length ? `${free.length} slot${free.length === 1 ? '' : 's'} free` : 'both slots hold a line'}</span>
      </div>`}
    <div class="grid cols-2">
      ${accounts.map((account) => accountCard(
        account,
        lines.find((line) => line.account === account.account),
        disabled.includes(account.account)
      )).join('')}
    </div>
    ${banner('info', 'i', `
      <strong>Read from the base, not from us.</strong>
      These values were read back off the device. Add and Remove change the plan in Provisioning;
      an account shows what the base holds until Apply plan has landed.`)}
    ${banner('warn', '!', `
      <strong>Two accounts, deliberately.</strong>
      This console writes accounts 1 and 2, whose parameter numbers were observed on this firmware. The base may hold
      more slots — its key space shows further 700-stride blocks — but no parameter number for their credentials has
      been established here, and writing a guess onto a working base is how a line goes silently dead.`)}`;
}

/* ── handsets ──────────────────────────────────────────────────────────── */

function renderHandsets() {
  const s = state.state;
  if (!s) return skeleton(2);
  const handsets = s.handsets ?? {};
  const accounts = s.accounts ?? [];

  return `
    ${handsets.exposed ? '' : banner('info', 'i', `<strong>This base does not expose a handset list.</strong> ${esc(handsets.reason ?? '')}`)}

    <div class="section"><h2>What the handsets register on</h2><span class="hint">the part of the desk this console owns</span></div>
    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">Accounts the handsets use</span><span class="sub">read from the base</span></div>
        ${kv(accounts.map((account) => [
          `Account ${account.account}`,
          account.configured
            ? `<span class="mono">${esc(account.user)}</span> ${account.displayName ? `<span class="muted small">${esc(account.displayName)}</span>` : ''}`
            : '<span class="muted">empty</span>',
        ]))}
        <div class="card-body small muted">
          A handset shows the display name of the account it is registered on. Those names are delivered by the
          provisioning file, so they are ours to change; the pairing itself is not.
        </div>
      </div>

      <div class="card">
        <div class="card-head"><span class="title">Pairing</span><span class="sub">outside this console</span></div>
        <div class="card-body stack small">
          <p style="margin:0">Handsets pair with the base itself, on the base's own interface. This console has no
          endpoint that lists, pairs or unpairs a handset, so it does not pretend to offer one.</p>
          <p class="muted" style="margin:0">What is delivered here is the account behind each handset: user ID, server,
          proxy and the display name the screen shows.</p>
          <p class="muted" style="margin:0">If a future firmware exposes an inventory endpoint, this screen is where it
          belongs — the console already reports everything else it can read.</p>
        </div>
      </div>
    </div>`;
}

/* ── provisioning ──────────────────────────────────────────────────────── */

/** Whether the reveal window is still open on this paint. */
const revealed = () => Boolean(state.reveal.url && Date.now() < state.reveal.until);

function problemsBanner(problems) {
  if (!problems?.length) return '';
  // `block` stops an apply; `provision` only stops the base fetching the file. The
  // two are shown separately because the operator's next step differs.
  const blocking = problems.filter((problem) => problem.severity === 'block');
  const serving = problems.filter((problem) => problem.severity === 'provision');
  const summary = blocking.length
    ? `${blocking.length} problem${blocking.length === 1 ? '' : 's'} must be fixed before this plan is applied`
    : serving.length
      ? 'This plan applies, but cannot be served to the base until a SIP password is supplied'
      : 'This plan applies, with one field skipped';
  const tone = blocking.length ? 'warn' : serving.length ? 'info' : 'info';
  return banner(tone, blocking.length ? '!' : 'i', `
    <details>
      <summary>${esc(summary)}</summary>
      <ul>${problems.map((problem) => `<li>${esc(`${problem.field}: ${problem.message}`)}</li>`).join('')}</ul>
    </details>`);
}

function lineCard(line) {
  const value = (key) => line.fields.find((field) => field.key === key)?.value;
  return `
    <div class="card">
      <div class="card-head">
        <span class="port-no">${esc(line.account)}</span>
        <span class="title">${esc(line.label || `Account ${line.account}`)}</span>
        <span class="sub mono">${esc(line.user)}</span>
      </div>
      ${kv([
        ['SIP user ID', `<span class="mono">${esc(value('userId') || '—')}</span>`],
        ['SIP server', value('server') ? `<span class="mono">${esc(value('server'))}</span>` : '<span class="muted">not set</span>'],
        ['Outbound proxy', value('proxy') ? `<span class="mono">${esc(value('proxy'))}</span>` : '<span class="muted">—</span>'],
        ['Authenticate password', value('password') ? '<span class="mono">••••••</span> <span class="small muted">set</span>' : '<span class="pill warn">not set</span>'],
      ])}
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
        </details>
      </div>
    </div>`;
}

function renderProvisioning() {
  const p = state.plan;
  if (!p) return skeleton(2);
  const problems = p.problems ?? [];
  const blocking = problems.filter((problem) => problem.severity === 'block');
  const lines = p.plan ?? [];

  return `
    ${p.missing ? banner('warn', '!', `
      <strong>No account plan on disk.</strong>
      Create <span class="mono">accounts.json</span> next to the server (see <span class="mono">accounts.example.json</span>), or
      <button class="btn sm" id="seed-plan" style="margin-left:8px">start from this base</button>
      — it copies the accounts the base holds, including the SIP passwords this base answers on read.`) : ''}
    ${problemsBanner(problems)}

    <div class="section"><h2>Account plan</h2><span class="hint">one entry per SIP account</span></div>
    ${lines.length
      ? `<div class="grid cols-2">${lines.map(lineCard).join('')}</div>`
      : `<div class="card"><div class="empty"><span class="icon">⇩</span><strong>No accounts yet</strong>A plan needs one entry per SIP account this base should register.</div></div>`}

    <div class="card">
      <div class="card-actions">
        <button class="btn primary" id="apply-plan" ${state.busy || !lines.length || blocking.length ? 'disabled' : ''}>Apply to base</button>
        <button class="btn" id="fetch-now">Ask the base to fetch</button>
        <button class="btn" id="point-base" ${p.provisioning?.pointsHere ? 'disabled title="The base already points here"' : ''}>Point the base here</button>
        <button class="btn ghost" id="preview-xml">Show provisioning file</button>
        <span class="small muted" id="apply-note"></span>
      </div>
      <div class="card-body small muted" style="padding-top:0" id="fetch-result"></div>
    </div>

    <div class="grid cols-2">
      <div class="card">
        <div class="card-head"><span class="title">Where these numbers came from</span></div>
        <div class="card-body stack small">
          <p style="margin:0">Every parameter in the table above was read on a live DP750 base (firmware 1.0.21.33) and
          then read back after a write. Nothing here follows a stride convention that was never observed.</p>
          <p class="muted" style="margin:0">The account families do not share one stride: credentials walk by one
          (P4060, P4061), the server and proxy by 700 (P47, P747), and the profile pointer by one (P4150, P4151).</p>
          <p class="muted" style="margin:0">Every apply is read back from the device, so what you see afterwards is what
          the base holds, not what was sent.</p>
        </div>
      </div>
      <div class="card">
        <div class="card-head"><span class="title">Zero-touch</span><span class="sub">generated from this plan</span></div>
        ${kv([
          ['Provisioning URL', p.provisioning?.url
            ? `${revealed()
              ? `<span class="mono small">${esc(state.reveal.url)}</span> <button class="btn ghost sm" id="copy-url">Copy</button>`
              : `<span class="mono small">${esc(p.provisioning.url)}</span>`}
               ${p.provisioning.tokenRequired ? `<button class="btn ghost sm" id="reveal-url">${revealed() ? 'Hide' : 'Reveal'}</button>` : ''}`
            : pill('warn', 'no URL — set DP750_PROVISION_PUBLIC_URL')],
          ['Provisioning path', `<span class="mono small">${esc(location.origin)}/provision/&lt;mac&gt;.xml</span>`],
          ['Plan file', p.source ? `<span class="mono small">${esc(p.source)}</span>` : '<span class="muted">none</span>'],
          ['Base config server', p.provisioning?.serverPath
            ? `<span class="mono small">${esc(p.provisioning.serverPath)}</span>`
            : pill('warn', 'not set')],
          ['Points here', p.provisioning?.pointsHere ? pill('ok', 'yes') : pill('warn', 'no')],
          ['Last fetch', p.lastFetch
            ? `${esc(clock(p.lastFetch.at))} <span class="small muted">from ${esc(p.lastFetch.remote || 'unknown')}</span>`
            : pill('warn', 'never')],
        ])}
        ${p.provisioning?.tokenRequired ? banner('warn', '!', 'The URL above carries the token because the gate reads `?t=`. The base&#39;s own Config Server Path takes no query string, so with a token set a manual fetch with this URL works while the base&#39;s scheduled fetch is refused — clear `PROVISION_TOKEN` if the base must pull unattended.') : ''}
        ${banner('info', 'i', 'The file is generated from the same plan, so it cannot disagree with the accounts above. A base that points here still fetches on its own schedule or at boot — this firmware accepts no remote refresh command.')}
      </div>
    </div>

    <pre class="pre" id="xml-preview" hidden></pre>`;
}

/* ── settings ──────────────────────────────────────────────────────────── */

async function loadSettings({ all = false } = {}) {
  state.settings.loading = true;
  state.settings.error = '';
  paint();
  try {
    state.settings.data = await api(`/api/settings${all ? '?all=1' : ''}`);
  } catch (error) {
    state.settings.error = error.message;
  } finally {
    state.settings.loading = false;
    paint();
  }
}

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

function renderSettings() {
  const s = state.settings;
  if (s.error) return banner('bad', '⚠', `<strong>The base did not answer.</strong>${esc(s.error)}`);
  if (!s.data) return skeleton();
  const { catalogue, scanned } = s.data;
  const q = s.filter.trim().toLowerCase();
  const groups = catalogue.groups
    .map((group) => ({ ...group, fields: group.fields.filter((field) => !q || `${field.label} ${field.key}`.toLowerCase().includes(q)) }))
    .filter((group) => group.fields.length);
  const changed = Object.keys(s.draft).length;

  return `
    <div class="section"><h2>Base settings</h2><span class="hint">${catalogue.count} parameters set · ${catalogue.editable} editable · scanned P1–P${scanned.through}</span></div>
    <div class="card"><div class="card-body stack">
      <div class="settings-toolbar">
        <input class="input settings-search" data-role="settings-search" placeholder="Filter parameters" value="${esc(s.filter)}" aria-label="Filter parameters" />
        <span class="small muted">${changed ? `${changed} unsaved change${changed === 1 ? '' : 's'}` : 'no unsaved changes'}</span>
        <button class="btn ghost" data-settings-all>Scan all parameters</button>
        <button class="btn primary" data-settings-save${changed ? '' : ' disabled'}>Write to base</button>
      </div>
      <p class="small muted" style="margin:0">${esc(s.data.note ?? '')}</p>
      ${s.saved ? `<div class="banner ok"><span aria-hidden="true">✓</span><div class="banner-body">Wrote ${s.saved.written} parameter${s.saved.written === 1 ? '' : 's'}${s.saved.failed ? ` · ${s.saved.failed} did not read back` : ' · every value read back from the base'}</div></div>` : ''}
    </div></div>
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
      </div></div>`).join('') || '<div class="card"><div class="card-body muted">No parameter matches that filter.</div></div>'}`;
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
        <div class="card-head"><span class="title">What the base presents</span><span class="sub">read from the device</span></div>
        ${kv([
          ['Model', esc(device.model || 'DP750')],
          ['Hardware', esc(device.hardware || '—')],
          ['MAC', `<span class="mono">${esc(device.mac || '—')}</span>`],
          ['Firmware', `<span class="mono">${esc(device.firmware || '—')}</span>`],
        ])}
      </div>
    </div>

    <div class="section"><h2>Where the brand is applied</h2><span class="hint">and where it is not</span></div>
    <div class="card flush">
      <table class="table">
        <thead><tr><th>Surface</th><th>Controlled by</th><th>Value</th></tr></thead>
        <tbody>
          <tr><td>Console UI</td><td class="muted">this product</td><td>${esc(b.product ?? 'Telno DP7502026')}</td></tr>
          <tr><td>Provisioning file</td><td class="muted">generated XML</td><td><span class="mono">Generated by ${esc(b.product ?? 'Telno DP7502026')}</span></td></tr>
          <tr><td>Account names on the handset</td><td class="muted">this console · Accounts</td><td><span class="mono">display name</span> per account, editable</td></tr>
          <tr><td>Caller IDs</td><td class="muted">this console · Accounts</td><td><span class="mono">SIP user</span> per account, editable</td></tr>
          <tr><td>Base firmware, handset screens, casing</td><td class="muted">the manufacturer</td><td class="muted">unchanged — this product ships on that hardware</td></tr>
        </tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head"><span class="title">What this build does not claim</span></div>
      <div class="card-body stack small">
        <p style="margin:0">The interface you are using is ours: no vendor strings, no vendor navigation, no vendor skin.</p>
        <p class="muted" style="margin:0">Names and caller IDs are edited here and written straight to the base, then read back —
        the plan file is updated with them in the same step, so the two never disagree.</p>
        <p class="muted" style="margin:0">Paired handsets are not readable through this firmware's web API, so there is
        no handset inventory — the console says so rather than showing an empty table.</p>
        <p class="muted" style="margin:0">Cantus is reached through a SIP gateway; the base itself is a SIP endpoint.</p>
        <p class="muted" style="margin:0">One URL covers the family: the landing page lists this console, the T54W desk phone
        and the HT802 adapter with live status.</p>
      </div>
    </div>`;
}

/* ── shell ─────────────────────────────────────────────────────────────── */

function chips() {
  const s = state.state;
  if (!s) return '';
  const accounts = s.accounts ?? [];
  const configured = accounts.filter((account) => account.configured).length;
  const out = [];
  out.push(s.device?.reachable
    ? '<span class="chip ok"><span class="dot"></span>Base online</span>'
    : '<span class="chip bad"><span class="dot"></span>Base offline</span>');
  if (s.device?.sessionLost) {
    out.push('<span class="chip warn">session contested</span>');
  } else if (accounts.length) {
    out.push(`<span class="chip ${configured ? 'ok' : 'warn'}">${configured}/${accounts.length} accounts configured</span>`);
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

  $('#view').innerHTML = state.error && !state.state
    ? banner('bad', '⚠', `<strong>Could not read the base.</strong>${esc(state.error)}`)
    : {
        overview: renderOverview,
        accounts: renderAccounts,
        handsets: renderHandsets,
        provisioning: renderProvisioning,
        product: renderProduct,
        settings: renderSettings,
      }[state.view]?.() ?? '';

  $('#stamp').textContent = state.state?.at
    ? `updated ${new Date(state.state.at).toLocaleTimeString([], { hour12: true })}`
    : '';
  // Back to the family landing page, so an operator is never trapped in one product.
  const hubLink = $('#hub-link');
  if (hubLink) hubLink.href = state.state?.hub?.url || 'http://127.0.0.1:8900';
  const reachable = state.state?.device?.reachable;
  $('#foot-dot').className = `dot ${reachable ? 'ok' : reachable === false ? 'bad' : ''}`;
  $('#foot-state').textContent = reachable ? 'Base online' : reachable === false ? 'Base offline' : 'Connecting…';
  $('#foot-host').textContent = state.state?.device?.ip || state.state?.device?.host || '';

  bindView();
}

function bindView() {
  const search = document.querySelector('[data-role="settings-search"]');
  if (search) {
    search.addEventListener('input', () => {
      state.settings.filter = search.value;
      const caret = search.selectionStart;
      paint();
      const again = document.querySelector('[data-role="settings-search"]');
      if (again) { again.focus(); again.setSelectionRange(caret, caret); }
    });
  }
  for (const control of document.querySelectorAll('[data-setting-key]')) {
    control.addEventListener('change', () => {
      state.settings.draft[control.dataset.settingKey] = control.value;
      paint();
    });
  }
  const saveSettings = document.querySelector('[data-settings-save]');
  if (saveSettings) {
    saveSettings.addEventListener('click', async () => {
      saveSettings.disabled = true;
      try {
        const result = await api('/api/settings', {
          method: 'POST',
          body: JSON.stringify({ changes: state.settings.draft }),
        });
        state.settings.saved = { written: result.written?.length ?? 0, failed: result.failed?.length ?? 0 };
        state.settings.draft = {};
        toast(`Wrote ${result.written.length} parameter${result.written.length === 1 ? '' : 's'} · ${result.failed?.length ? `${result.failed.length} did not read back` : 'all read back'}`,
          result.failed?.length ? 'bad' : 'good');
        await loadSettings();
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        saveSettings.disabled = false;
      }
    });
  }
  const scanAll = document.querySelector('[data-settings-all]');
  if (scanAll) {
    scanAll.addEventListener('click', async () => {
      scanAll.disabled = true;
      scanAll.textContent = 'Scanning P1–P26000…';
      await loadSettings({ all: true });
    });
  }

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

  for (const button of document.querySelectorAll('[data-edit-account]')) {
    button.addEventListener('click', () => {
      const account = Number(button.dataset.editAccount);
      const found = (state.state?.accounts ?? []).find((entry) => entry.account === account);
      state.editing = account;
      state.draft = { displayName: found?.displayName ?? '', userId: found?.user ?? '' };
      paint();
    });
  }

  const cancel = $('[data-cancel-edit]');
  if (cancel) {
    cancel.addEventListener('click', () => {
      state.editing = null;
      paint();
    });
  }

  const openAdd = $('[data-add-account]');
  if (openAdd) {
    openAdd.addEventListener('click', () => {
      state.adding = true;
      state.editing = null;
      paint();
    });
  }

  const cancelAdd = $('[data-cancel-add]');
  if (cancelAdd) {
    cancelAdd.addEventListener('click', () => {
      state.adding = false;
      paint();
    });
  }

  const saveAdd = $('[data-save-add]');
  if (saveAdd) {
    saveAdd.addEventListener('click', async () => {
      const userId = $('#add-user')?.value.trim() ?? '';
      if (!userId) {
        toast('A caller ID is required.', 'bad');
        return;
      }
      saveAdd.disabled = true;
      try {
        const result = await api('/api/accounts', {
          method: 'POST',
          body: JSON.stringify({
            label: $('#add-label')?.value.trim() ?? '',
            userId,
            authId: $('#add-auth')?.value.trim() ?? '',
            server: $('#add-server')?.value.trim() ?? '',
            proxy: $('#add-proxy')?.value.trim() ?? '',
            password: $('#add-password')?.value ?? '',
          }),
        });
        toast(result.note || `Account ${result.account} added to the plan`);
        state.adding = false;
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        saveAdd.disabled = false;
      }
    });
  }

  for (const button of document.querySelectorAll('[data-remove-account]')) {
    button.addEventListener('click', async () => {
      const account = Number(button.dataset.removeAccount);
      const onBase = Boolean((state.state?.accounts ?? []).find((entry) => entry.account === account)?.configured);
      if (!window.confirm(`Remove account ${account} from the plan?${onBase ? '\n\nIt holds a line on the base now; Apply plan will clear its fields, so that line stops working.' : ''}`)) return;
      button.disabled = true;
      try {
        const result = await api(`/api/accounts/${account}/remove`, { method: 'POST', body: '{}' });
        toast(result.note || `Account ${account} marked removed`);
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        button.disabled = false;
      }
    });
  }

  const save = $('[data-save-account]');
  if (save) {
    save.addEventListener('click', async () => {
      const account = Number(save.dataset.saveAccount);
      const userId = $('#edit-user')?.value.trim() ?? '';
      const displayName = $('#edit-name')?.value.trim() ?? '';
      const password = $('#edit-password')?.value.trim() ?? '';
      if (!userId) {
        toast('A caller ID is required.', 'bad');
        return;
      }
      save.disabled = true;
      try {
        const result = await api(`/api/accounts/${account}`, {
          method: 'POST',
          body: JSON.stringify({ userId, displayName, password }),
        });
        const good = (result.observed ?? []).filter((entry) => entry.matches).length;
        toast(
          `Account ${account} updated · ${good}/${result.observed?.length ?? 0} read back${result.passwordStored ? ' · password saved to the plan' : ''}`,
          'good'
        );
        state.editing = null;
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        save.disabled = false;
      }
    });
  }

  const seed = $('#seed-plan');
  if (seed) {
    seed.addEventListener('click', async () => {
      seed.disabled = true;
      try {
        const result = await api('/api/plan/seed', { method: 'POST', body: '{}' });
        toast(
          result.passwordsCopied === result.accounts
            ? `Plan created from ${result.accounts} account${result.accounts === 1 ? '' : 's'} on the base · passwords copied`
            : `Plan created from ${result.accounts} account${result.accounts === 1 ? '' : 's'} · ${result.needs?.length ?? 0} password(s) still to type`,
          'good'
        );
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
      } finally {
        seed.disabled = false;
      }
    });
  }

  const apply = $('#apply-plan');
  if (apply) {
    apply.addEventListener('click', async () => {
      apply.disabled = true;
      state.busy = true;
      const note = $('#apply-note');
      if (note) note.textContent = 'Writing to the base…';
      try {
        const result = await api('/api/apply', { method: 'POST', body: '{}' });
        const good = (result.observed ?? []).filter((entry) => entry.matches).length;
        toast(`Applied ${result.written?.length ?? 0} parameters · ${good}/${result.observed?.length ?? 0} read back`, 'good');
        state.busy = false;
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
        if (note) note.textContent = '';
      } finally {
        state.busy = false;
        apply.disabled = false;
      }
    });
  }

  const pointBase = $('#point-base');
  if (pointBase) {
    pointBase.addEventListener('click', async () => {
      pointBase.disabled = true;
      try {
        const answer = await api('/api/provision/point', { method: 'POST', body: '{}' });
        // Read back from the base: what it kept is the result, not what was sent.
        toast(
          answer.matches
            ? `The base now points at ${answer.written}`
            : `The base kept ${answer.observed || 'nothing'}`,
          answer.matches ? 'good' : 'warn'
        );
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
        pointBase.disabled = false;
      }
    });
  }

  const fetchNow = $('#fetch-now');
  if (fetchNow) {
    fetchNow.addEventListener('click', async () => {
      fetchNow.disabled = true;
      const result = $('#fetch-result');
      if (result) result.textContent = 'Asked the base to fetch its file; waiting for the request…';
      try {
        const answer = await api('/api/provision/now', { method: 'POST', body: '{}' });
        // The command is the request; the file request is the proof. Say which one
        // happened, because a base that never asks still answers the command.
        if (result) {
          result.textContent = answer.fetched
            ? `The base fetched its file at ${clock(answer.lastFetch.at)} from ${answer.lastFetch.remote || 'unknown'}.`
            : answer.hint;
        }
        toast(
          answer.fetched
            ? 'The base fetched its provisioning file.'
            : answer.accepted
              ? 'The base accepted the command but has not fetched.'
              : 'The base refused the refresh command.',
          answer.fetched ? 'good' : 'warn'
        );
        await load({ silent: true });
      } catch (error) {
        toast(error.message, 'bad');
        if (result) result.textContent = '';
      } finally {
        fetchNow.disabled = false;
      }
    });
  }

  const reveal = $('#reveal-url');
  if (reveal) {
    reveal.addEventListener('click', async () => {
      if (revealed()) {
        state.reveal = { url: '', until: 0 };
        render();
        return;
      }
      reveal.disabled = true;
      try {
        // A deliberate POST: the token is not in the markup, and this console refuses
        // the route without `confirm`. The answer is no-store.
        const answer = await api('/api/provision/reveal', { method: 'POST', body: JSON.stringify({ confirm: true }) });
        state.reveal = { url: answer.url, until: Date.now() + (answer.expiresInSec ?? 30) * 1000 };
        render();
        toast('Token URL shown for 30 seconds — copy it now.', 'warn');
        setTimeout(() => {
          if (Date.now() >= state.reveal.until) {
            state.reveal = { url: '', until: 0 };
            render();
          }
        }, ((answer.expiresInSec ?? 30) + 1) * 1000);
      } catch (error) {
        toast(error.message, 'bad');
        reveal.disabled = false;
      }
    });
  }

  const copyUrl = $('#copy-url');
  if (copyUrl) {
    copyUrl.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(state.reveal.url);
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
        const mac = (state.state?.device?.mac ?? 'unknown').replace(/[^0-9a-f]/gi, '').toLowerCase();
        box.textContent = await (await fetch(`/provision/${mac || 'unknown'}.xml`)).text();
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
    if (state.view === 'settings' && !state.settings.data) loadSettings();
  });
}

// A deep link from the family page (`#/settings`) has to open that view, not
// Overview: the hub's Settings button is the whole point of publishing the link.
const initial = (location.hash.replace(/^#\/?/, '') || 'overview').trim();
state.view = TITLES[initial] ? initial : 'overview';

$('#refresh').addEventListener('click', () => load());

load();
if (state.view === 'settings') loadSettings();
