/**
 * Telno terminals — the family landing page.
 *
 * It renders what /api/status says and nothing else. Two separate questions per
 * terminal: is its console running, and can that console see its device. A console
 * that is up with a dead device is the case worth seeing, so the two never
 * collapse into one dot.
 */

const $ = (sel, root = document) => root.querySelector(sel);

const esc = (value) => String(value ?? '')
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;');

const state = { status: null, error: '', timer: null };

const REFRESH_MS = 10000;

function toast(message, tone = 'bad') {
  const node = document.createElement('div');
  node.className = `toast ${tone}`;
  node.textContent = message;
  $('#toasts').append(node);
  setTimeout(() => node.remove(), 4500);
}

async function api(path) {
  const response = await fetch(path, { headers: { accept: 'application/json' } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok === false) {
    throw new Error(body?.error?.message || `Request failed (HTTP ${response.status})`);
  }
  return body;
}

/** Times are 12-hour with a meridiem, whatever the machine's locale prefers. */
const formatTime = (iso) => {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true });
};

/** "42s", "3m 12s", "1h 4m" — a duration, not a timestamp. */
const duration = (ms) => {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}m ${total % 60}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${minutes % 60}m`;
};

const pill = (tone, text) => `<span class="pill ${tone}">${esc(text)}</span>`;

/** A MAC is shown punctuated; the estate compares it as hex digits. */
const macText = (mac) => {
  const hex = String(mac ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
  if (hex.length !== 12) return '';
  return hex.match(/.{2}/g).join(':');
};

/**
 * One line for the estate link on a card. The four answers are different problems:
 * no link, a platform that will not answer, a device the inventory does not have,
 * and a device it does.
 */
function estateLine(product) {
  const link = product.estate ?? { state: 'unlinked' };
  if (link.state === 'unavailable') return { tone: 'warn', text: 'estate unavailable' };
  if (link.state === 'linked') {
    const where = [link.site, link.extension ? `ext ${link.extension}` : ''].filter(Boolean).join(' · ');
    const seen = link.lastSeenAt ? `last seen ${formatTime(link.lastSeenAt) || link.lastSeenAt}` : 'never seen';
    return {
      // Linked by address means the platform's row carries a MAC the device does not
      // report at all, which is a fault in the inventory — a warning. A row matched on
      // the unit's Wi-Fi interface MAC is this phone on the interface it is using, so
      // that link is normal and only the note explains it.
      tone: link.via === 'address' ? 'warn' : link.status === 'online' ? 'ok' : link.status === 'faulty' ? 'bad' : '',
      text: where || link.name || 'in the estate',
      seen,
      note: link.note ?? '',
      status: link.status,
    };
  }
  if (link.state === 'missing') return { tone: 'warn', text: 'not in the estate inventory' };
  if (link.state === 'unknown') return { tone: '', text: 'device MAC not read' };
  return { tone: '', text: 'estate not linked' };
}

const skeleton = (count = 2) => Array.from({ length: count }, () => `
  <div class="terminal-card"><div class="card-body">
    <div class="skeleton" style="width:40%"></div>
    <div class="skeleton" style="margin-top:16px;width:72%"></div>
    <div class="skeleton" style="margin-top:10px;width:58%"></div>
  </div></div>`).join('');

/**
 * The provisioning string a factory-reset unit needs, and whether a handset can
 * reach it: a loopback-only console serves a path no phone can fetch.
 */
function provisionRow(product, link) {
  const provision = product.provision;
  if (!provision?.path) return '';
  // The URL itself opens the product's provisioning page: the string is only useful
  // next to the screen that shows what the file carries and whether it was fetched.
  const href = `${link}#/provisioning`;
  const target = provision.canFetch
    ? `<a class="mono small" href="${esc(href)}" target="_blank" rel="noreferrer">${esc(provision.url)}</a>`
    : `<a class="mono small muted" href="${esc(href)}" target="_blank" rel="noreferrer">${esc(provision.path)}</a>`;
  // The server masks the token before this JSON reaches the browser, so the row has
  // to say why the string has a hole in it rather than print a secret on a public page.
  const tokenNote = provision.tokenRedacted
    ? pill('', 'token withheld')
    : provision.tokenRequired ? pill('warn', 'token required') : pill('', 'no token');
  const note = provision.canFetch
    ? tokenNote
    : `<span class="muted small">${esc(provision.hint || 'loopback only')}</span>`;
  // The URL is a string; a request for the file is the proof. Never fetched is
  // said plainly, because a device that has not asked is the case worth acting on.
  const fetchedAt = provision.lastFetch?.at ? new Date(provision.lastFetch.at) : null;
  const age = provision.ageMinutes ?? (fetchedAt ? Math.round((Date.now() - fetchedAt.getTime()) / 60000) : null);
  const seen = fetchedAt
    ? `fetched ${formatTime(provision.lastFetch.at)}${age !== null ? ` · ${duration(age * 60000)} ago` : ''}${provision.lastFetch.remote ? ` from ${esc(provision.lastFetch.remote)}` : ''}`
    : 'never fetched';
  const overdue = provision.stale
    ? pill('warn', `overdue · checks every ${provision.repeatMinutes}m`)
    : '';
  return `<div><dt>Provision</dt><dd>${target} ${note} ${overdue} <span class="small muted">${esc(seen)}</span></dd></div>`;
}

/**
 * A console link the viewer can actually open.
 *
 * A console reports its own bind address, which is loopback on a stock install —
 * correct for the machine the console runs on, and wrong in a browser anywhere
 * else, where 127.0.0.1 is the reader's own computer. The page is reached on some
 * host already; that is the host the console is published on too.
 */
const consoleLink = (url) => {
  try {
    const target = new URL(url);
    if (['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(target.hostname) && location.hostname) {
      target.hostname = location.hostname;
    }
    return target.toString().replace(/\/$/, '');
  } catch {
    return url;
  }
};

/** The one-word state of a terminal, and the sentence that belongs under it. */
function condition(product) {
  if (!product.up) return { tone: 'bad', word: 'Offline', note: 'its console is not answering' };
  if (!product.deviceReachable) return { tone: 'warn', word: 'Console only', note: 'the console runs, the device does not answer' };
  return { tone: 'ok', word: 'Online', note: `answered in ${product.ms} ms` };
}

function terminalCard(product) {
  const estate = estateLine(product);
  const status = condition(product);
  // Through this page when the console is served here, straight at the console's own
  // port otherwise — that link is only good on the LAN the console binds to.
  const link = product.hubPath || consoleLink(product.url);
  const mac = macText(product.mac);
  const held = product.since ? duration(Date.now() - new Date(product.since).getTime()) : '';
  const holding = !product.up ? 'down' : product.deviceReachable ? 'up' : 'console up, device down';
  const heldLine = product.since
    ? `${esc(holding)} since ${esc(formatTime(product.since))} · ${esc(held)}${product.flapping ? ` ${pill('warn', `changing · ${product.changes} in 5 min`)}` : ''}`
    : '';

  return `
  <article class="terminal-card ${product.up ? 'is-up' : 'is-down'}">
    <header class="terminal-head">
      <span class="terminal-model">${esc(product.label)}</span>
      <span class="terminal-id">
        <span class="title">${esc(product.product)}</span>
        <span class="sub">${mac ? esc(mac) : esc(product.describes)}</span>
      </span>
      <span class="status-orb ${status.tone}" aria-hidden="true"></span>
    </header>

    <div class="terminal-status">
      <span class="word ${status.tone}">${esc(status.word)}</span>
      <span class="detail">${esc(status.note)}</span>
    </div>

    <dl class="terminal-facts">
      <div>
        <dt>Console</dt>
        <dd><span class="mono small">${esc(link)}</span>${product.up ? '' : pill('bad', 'not running')}</dd>
      </div>
      <div>
        <dt>Device</dt>
        <dd>
          ${pill(status.tone, product.model || product.describes)}
          <span class="small muted">${esc(product.detail || (product.up ? 'no detail reported' : ''))}</span>
        </dd>
      </div>
      <div>
        <dt>Estate</dt>
        <dd>
          ${pill(estate.tone, estate.text)}
          ${estate.seen ? `<span class="muted small">${esc(estate.seen)}</span>` : ''}
          ${estate.note ? `<span class="muted small">${esc(estate.note)}</span>` : ''}
        </dd>
      </div>
      ${heldLine ? `<div><dt>Held</dt><dd class="small">${heldLine}</dd></div>` : ''}
      ${provisionRow(product, link)}
    </dl>

    ${product.error ? `<p class="hub-error small">${esc(product.error)}</p>` : ''}

    <div class="card-actions">
      <a class="btn primary" href="${esc(link)}" target="_blank" rel="noreferrer">Open console</a>
      <a class="btn ghost" href="${esc(link)}#/settings" target="_blank" rel="noreferrer">Settings</a>
      <span class="small muted">${product.up ? `${product.ms} ms` : 'no answer'}</span>
    </div>
  </article>`;
}

const heroStat = (label, value, foot, tone = '') => `
  <div class="hero-stat">
    <div class="label">${esc(label)}</div>
    <div class="value ${tone}">${esc(value)}</div>
    <div class="foot">${esc(foot)}</div>
  </div>`;

function render() {
  const data = state.status;
  if (!data) {
    $('#terminals').innerHTML = skeleton();
    return;
  }

  const products = data.products ?? [];
  const up = products.filter((product) => product.up).length;
  const healthy = products.filter((product) => product.up && product.deviceReachable).length;
  const estate = data.estate ?? { configured: false };

  $('#terminals').innerHTML = products.map(terminalCard).join('');
  $('#terminal-count').textContent = `${products.length} terminal${products.length === 1 ? '' : 's'}`

  const estateTone = !estate.configured ? '' : estate.error ? 'bad' : 'ok';
  const estateValue = !estate.configured ? 'Not linked' : estate.error ? 'Unavailable' : `${estate.devices} tracked`;
  const estateFoot = !estate.configured
    ? (estate.reason ?? 'set TELNO_USERNAME and TELNO_PASSWORD')
    : estate.error
      ? estate.error
      : estate.url ?? '';

  $('#stats').innerHTML = [
    heroStat('Consoles', `${up}/${products.length}`, up === products.length ? 'all answering' : 'check the cards', up === products.length ? 'ok' : up ? 'warn' : 'bad'),
    heroStat('Devices', `${healthy}/${products.length}`, healthy === products.length ? 'all reachable' : 'not reachable from its console', healthy === products.length ? 'ok' : healthy ? 'warn' : 'bad'),
    heroStat('Estate', estateValue, estateFoot, estateTone),
  ].join('');

  const chips = [
    `<span class="chip ${up === products.length ? 'ok' : up ? 'warn' : 'bad'}"><span class="dot"></span>${up}/${products.length} consoles up</span>`,
    `<span class="chip ${healthy === products.length ? 'ok' : healthy ? 'warn' : 'bad'}">${healthy}/${products.length} devices reachable</span>`,
  ];
  const flapping = products.filter((product) => product.flapping).length;
  if (flapping) chips.push(`<span class="chip warn"><span class="dot"></span>${flapping} terminal${flapping === 1 ? '' : 's'} changing</span>`);
  $('#chips').innerHTML = chips.join('');

  $('#stamp').textContent = data.at ? `updated ${formatTime(data.at)}` : '';

  if (estate.configured && estate.error) {
    $('#lead-note').textContent = `Estate: ${estate.error}`;
  } else if (estate.configured) {
    $('#lead-note').textContent = `Estate: ${estate.url}${estate.at ? ` · read ${formatTime(estate.at)}` : ''}`;
  } else {
    $('#lead-note').textContent = `Estate: not linked — ${estate.reason ?? 'set TELNO_USERNAME and TELNO_PASSWORD.'}`;
  }

  $('#hub-url').textContent = `${location.origin} · this page`;

  if (data.hub?.brand) {
    $('#brand-name').textContent = data.hub.brand.name ?? 'Telno';
    $('#brand-family').textContent = data.hub.brand.family ?? 'terminals';
  }
}

async function load({ silent = false } = {}) {
  if (!state.status && !silent) render();
  try {
    state.status = await api('/api/status');
    state.error = '';
  } catch (error) {
    state.error = error.message;
    if (!silent) toast(error.message);
  }
  render();
  if (state.error && !state.status) {
    $('#terminals').innerHTML = `
      <div class="terminal-card span-all"><div class="empty">
        <span class="icon">⚠</span><strong>Could not read the terminals</strong>${esc(state.error)}
      </div></div>`;
  }
}

// Everything above is also imported by the tests, which have no DOM; only the code
// that touches the page lives behind this check.
if (typeof document !== 'undefined') {
  $('#refresh').addEventListener('click', () => load());

  load();
  state.timer = setInterval(() => load({ silent: true }), REFRESH_MS);
  window.addEventListener('beforeunload', () => clearInterval(state.timer));
}

export { estateLine, terminalCard };
