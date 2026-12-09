import { api, esc, fmt, icon } from '../lib.js';

/**
 * Numbers are Telno's row, not a local inventory.
 *
 * The console is where a DID is bought, assigned and marked as a fax line, so
 * this page reads the registry and shows what it says. Anything that would
 * change a number — provisioning, pausing, releasing, choosing a default — is a
 * link into the console instead of a form that could disagree with it.
 */
export async function render(ctx) {
  const { numbers, source, reachable, error } = await api.get('/api/numbers');

  const fromTelno = source === 'telno';

  const html = `
    <header class="page-head">
      <div class="page-head__text">
        <p class="eyebrow">Numbers</p>
        <h1 class="page-title">Fax numbers</h1>
        <p class="page-sub">DIDs that send and receive on your behalf, read from the Telno number registry.</p>
      </div>
      <div class="page-head__actions">
        <a class="btn btn--primary" href="/numbers">${icon('external', 15)} Manage in Telno</a>
      </div>
    </header>

    ${!reachable
      ? `<div class="inline-note inline-note--info">${icon('alert', 14)}
          <span><strong style="color:var(--fg)">Telno is not answering.</strong> ${esc(error || 'Showing the last list it gave us.')} Numbers cannot be changed from here either way.</span>
        </div>`
      : `<div class="inline-note">${icon('server', 14)}<span>${
          fromTelno
            ? 'Owned by Telno: capabilities, status and the default sender all come from the registry, so the console and this workspace cannot disagree.'
            : 'DIDs are read from the number registry.'
        }</span></div>`}

    ${numbers.length
      ? `<div class="number-grid">
          ${numbers
            .map(
              (number) => `<article class="number-card">
            <div class="number-card__head">
              <div class="grow">
                <p class="number-card__num">${esc(number.number)}</p>
                <p class="number-card__label">${esc(number.label)}${number.region ? ` · ${esc(number.region)}` : ''}</p>
              </div>
              <div class="stack--sm" style="align-items:flex-end">
                ${number.is_default ? '<span class="pill pill--accent">Default</span>' : ''}
                <span class="pill ${number.status === 'active' ? 'pill--success' : 'pill--warning'}">${esc(number.status)}</span>
              </div>
            </div>
            <div class="number-card__stats">
              <div class="number-card__stat"><span>Inbound</span><strong>${fmt.num(number.inbound_count)}</strong></div>
              <div class="number-card__stat"><span>Monthly</span><strong>${esc(fmt.money(number.monthly_cents))}</strong></div>
              <div class="number-card__stat"><span>Answers</span><strong>${esc(number.fax_mode === 'auto' ? 'voice + fax' : 'fax')}</strong></div>
            </div>
            <div class="row row--wrap" style="gap:6px;padding:10px var(--space-4) 0">
              <span class="tag">${icon('printer', 10)} fax</span>
              ${number.capabilities.includes('receive') ? `<span class="tag">${icon('inbox', 10)} receive</span>` : ''}
              <span class="tag">${icon('server', 10)} Telno</span>
            </div>
            <div class="number-card__foot">
              <span class="faint" style="font-size:var(--fs-1)">${
                number.is_default ? 'Used by default in the composer' : 'Set the default sender in Telno'
              }</span>
            </div>
          </article>`,
            )
            .join('')}
        </div>`
      : `<div class="card"><div class="card__body">${icon('numbers', 18)}
          <p class="panel-title" style="margin-top:10px">No fax-capable numbers yet</p>
          <p class="muted" style="font-size:var(--fs-2);line-height:1.55">
            Mark a DID as a fax line under Numbers in the Telno console and it appears here, ready to send and receive.
          </p>
        </div></div>`}

    <section class="card">
      <div class="card__head">
        <div>
          <h2 class="card__title">How numbering works</h2>
          <p class="card__desc">One registry, two surfaces</p>
        </div>
      </div>
      <div class="card__body">
        <div class="grid grid--3">
          <div class="stack--sm">
            <p class="panel-title">${icon('send', 14)} Sending</p>
            <p class="muted" style="font-size:var(--fs-2);line-height:1.55">The default sender is the number Telno marks as the default, so outbound caller ID matches what the console shows your customers.</p>
          </div>
          <div class="stack--sm">
            <p class="panel-title">${icon('inbox', 14)} Receiving</p>
            <p class="muted" style="font-size:var(--fs-2);line-height:1.55">A DID that answers as <code class="mono">fax</code> or <code class="mono">voice + fax</code> in Telno accepts inbound pages here. Changing that answer is a console change.</p>
          </div>
          <div class="stack--sm">
            <p class="panel-title">${icon('server', 14)} Capabilities</p>
            <p class="muted" style="font-size:var(--fs-2);line-height:1.55">Fax capability is a property of the number in the registry. This workspace never invents one, which is why a DID released in Telno disappears here on the next read.</p>
          </div>
        </div>
      </div>
    </section>`;

  return { html, mount() {} };
}
