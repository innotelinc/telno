const $ = (selector) => document.querySelector(selector);

const escape = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);

const when = (value) => {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? 'unknown time' : date.toLocaleString();
};

const shortHash = (hash) => `${String(hash || '').slice(0, 10)}…${String(hash || '').slice(-6)}`;

const toneFor = (state) => {
  if (state === 'enforced' || state === 'absent') return '';
  if (state === 'baseline') return 'info';
  return 'warn';
};

let state = { health: null, ledger: null, policy: null, roadmap: null };

function renderChips() {
  const chain = state.health?.chain;
  const good = chain?.valid;
  $('#chips').innerHTML = `
    <span class="chip ${good ? 'live' : 'bad'}">
      <span aria-hidden="true">●</span>
      ${good ? 'Chain verified' : 'Chain broken'}
    </span>
    <span class="chip">${escape(state.health?.entries ?? 0)} entries</span>
    <span class="chip muted">read-only public surface</span>
  `;
}

function renderStats() {
  const items = state.ledger?.items || [];
  const exceptions = items.filter((entry) => entry.kind === 'retention-authorization').length;
  const chain = state.health?.chain;
  $('#chain-value').textContent = chain?.valid ? 'Verified' : 'Broken';
  $('#chain-value').style.color = chain?.valid ? 'var(--success)' : 'var(--danger)';
  $('#chain-foot').textContent = chain?.valid
    ? `All ${state.health?.entries ?? 0} predecessors match`
    : `Stopped at entry ${chain?.brokenAt ?? '?'}: ${chain?.reason || 'unknown'}`;
  $('#entries-value').textContent = state.health?.entries ?? 0;
  $('#exceptions-value').textContent = exceptions;
}

function renderLedger() {
  const chain = state.ledger?.chain;
  const items = state.ledger?.items || [];
  $('#ledger-badge').textContent = chain?.valid ? 'Verified' : 'Broken';
  $('#ledger-badge').className = `badge ${chain?.valid ? 'live' : 'bad'}`;
  const list = $('#timeline');
  if (!items.length) {
    list.innerHTML = '<li class="placeholder">The ledger is empty.</li>';
    return;
  }
  list.innerHTML = items
    .map(
      (entry) => `
      <li>
        <div>
          <div class="entry-head">
            <strong>${escape(entry.subject || 'untitled')}</strong>
            <span class="entry-kind">${escape(entry.kind)}</span>
          </div>
          <div class="entry-meta">#${escape(entry.seq)} · ${escape(when(entry.at))} · ${escape(entry.actor)}</div>
          <p class="entry-summary">${escape(entry.summary)}</p>
          <div class="entry-hash" title="${escape(entry.hash)}">${escape(shortHash(entry.hash))}</div>
        </div>
      </li>`
    )
    .join('');
}

function renderPolicy() {
  const policy = state.policy?.callHistory;
  const security = state.policy?.security || [];
  if (!policy) return;

  $('#policy-body').innerHTML = `
    <div class="policy-line"><span class="dot" aria-hidden="true"></span><div><strong>Customers and staff</strong><span>Cannot delete calls, recordings or messages.</span></div></div>
    <div class="policy-line"><span class="dot" aria-hidden="true"></span><div><strong>Primary administrator</strong><span>${escape(policy.primaryAdmin)} · <span class="email">${escape(policy.primaryEmail)}</span></span></div></div>
    <div class="policy-line"><span class="dot" aria-hidden="true"></span><div><strong>Secondary identities</strong><span class="email">${escape(policy.secondaryEmails.join(' · '))}</span></div></div>
    <div class="policy-line"><span class="dot" aria-hidden="true"></span><div><strong>Exception path</strong><span>Authorization is appended to the ledger. Nothing is erased.</span></div></div>
    <p class="policy-note">${escape(policy.note)}</p>
  `;

  $('#security-body').innerHTML = security
    .map(
      (item) => `
      <li>
        <span class="dot ${toneFor(item.state)}" aria-hidden="true"></span>
        <div>
          <strong>${escape(item.label)}</strong>
          <span>${escape(item.detail)}</span>
        </div>
      </li>`
    )
    .join('');
}

function renderRoadmap() {
  const roadmap = state.roadmap?.roadmap || [];
  const dedupe = state.roadmap?.dedupe || [];
  $('#roadmap-body').innerHTML = roadmap
    .map(
      (phase) => `
      <article class="card phase">
        <span class="badge ${phase.state === 'prototype' ? 'live' : ''} state">${escape(phase.state)}</span>
        <h3>${escape(phase.phase)}</h3>
        <p>${escape(phase.outcome)}</p>
        <p class="tiny dim">${escape(phase.detail)}</p>
      </article>`
    )
    .join('');
  $('#dedupe-body').innerHTML = dedupe
    .map(
      ([oldSurface, newHome, why]) =>
        `<tr><td>${escape(oldSurface)}</td><td>${escape(newHome)}</td><td>${escape(why)}</td></tr>`
    )
    .join('');
}

async function load() {
  const button = $('#refresh');
  button.disabled = true;
  button.textContent = 'Refreshing…';
  try {
    const [health, ledger, policy, roadmap] = await Promise.all([
      fetch('/api/health').then((response) => response.json()),
      fetch('/api/ledger?limit=50').then((response) => response.json()),
      fetch('/api/policy').then((response) => response.json()),
      fetch('/api/roadmap').then((response) => response.json()),
    ]);
    state = { health, ledger, policy, roadmap };
    renderChips();
    renderStats();
    renderLedger();
    renderPolicy();
    renderRoadmap();
  } catch {
    $('#chips').innerHTML = '<span class="chip bad">The Continuum API is unreachable.</span>';
  } finally {
    button.disabled = false;
    button.textContent = 'Refresh';
  }
}

$('#refresh').addEventListener('click', load);
load();
