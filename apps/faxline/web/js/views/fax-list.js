import { api, confirmDialog, debounce, esc, fmt, icon, statusMeta, statusPill } from '../lib.js';

/**
 * Shared outbox/inbox surface: tabbed status filters, instant client-side
 * search over the loaded window, row actions that stay in sync live, and a
 * selection that turns one gesture into many.
 *
 * The list loads archived rows too, because the Archived tab has to show them;
 * every other tab hides them, so filing a fax away takes it out of the working
 * list. Deleting a mirrored row goes through the server, which deletes it in
 * the console as well.
 */
export async function renderFaxList(ctx, config) {
  const { state } = ctx;
  const inbound = config.direction === 'in';
  const load = () =>
    api.get(`/api/faxes?direction=${config.direction}&limit=100&sort=newest&archived=all`);
  const { items } = await load();
  const local = { tab: config.tabs[0].key, query: '', sort: 'newest', selected: new Set() };

  const countFor = (tab) => items.filter(tab.match).filter((fax) => (tab.key === 'archived' ? fax.archived : !fax.archived)).length;

  const rowsHtml = (faxes) => {
    if (!faxes.length) {
      return `<tr><td colspan="8">${emptyBlock(config, local)}</td></tr>`;
    }
    return faxes
      .map((fax) => {
        const counterpart = inbound ? fax.recipient_name : fax.recipient_name;
        const number = inbound ? fax.from_number : fax.to_number;
        return `<tr data-clickable="true" data-fax="${esc(fax.id)}" tabindex="0" class="${!inbound && !fax.read ? 'fax-row--unread' : ''}${fax.archived ? ' fax-row--archived' : ''}">
          <td class="check">
            <input type="checkbox" data-select="${esc(fax.id)}" aria-label="Select ${esc(fax.subject || 'fax')}"${local.selected.has(fax.id) ? ' checked' : ''} />
          </td>
          <td>
            <div class="cell-main">
              ${inbound && !fax.read ? '<span class="unread-dot" aria-label="Unread"></span>' : ''}
              <span class="dir-icon ${fax.status === 'failed' ? 'dir-icon--fail' : inbound ? '' : 'dir-icon--out'}">${icon(fax.status === 'failed' ? 'alert' : inbound ? 'inbox' : 'send', 13)}</span>
              <div class="cell-main__text">
                <span class="cell-title">${esc(fax.subject || 'Untitled fax')}</span>
                <span class="cell-sub">${esc(counterpart || '—')}</span>
              </div>
            </div>
          </td>
          <td class="hide-sm"><span class="num">${esc(number)}</span></td>
          <td>${statusPill(fax.status)}</td>
          <td class="num">${fax.pages}</td>
          <td class="num hide-sm">${esc(fmt.relative(fax.created_at))}</td>
          <td class="num">${fax.cost_cents ? esc(fmt.money(fax.cost_cents)) : '—'}</td>
          <td>
            <div class="row-actions">
              <button class="icon-btn" type="button" data-star="${esc(fax.id)}" aria-label="${fax.starred ? 'Unstar' : 'Star'}" aria-pressed="${Boolean(fax.starred)}" title="${fax.starred ? 'Unstar' : 'Star'}">
                ${icon('star', 14)}
              </button>
              <a class="icon-btn" href="/api/faxes/${encodeURIComponent(fax.id)}/pdf" download aria-label="Download PDF" title="Download PDF">${icon('download', 14)}</a>
              <button class="icon-btn" type="button" data-delete="${esc(fax.id)}" aria-label="Delete fax" title="Delete">${icon('trash', 14)}</button>
            </div>
          </td>
        </tr>`;
      })
      .join('');
  };

  const html = `
    <header class="page-head">
      <div class="page-head__text">
        <p class="eyebrow">${esc(config.eyebrow)}</p>
        <h1 class="page-title">${esc(config.title)}</h1>
        <p class="page-sub">${esc(config.sub)}</p>
      </div>
      <div class="page-head__actions">${config.actionsHtml || ''}</div>
    </header>

    <section class="card">
      <div class="tabs" role="tablist" aria-label="Filter faxes" data-tabs>
        ${config.tabs
          .map(
            (tab) => `<button class="tab" type="button" role="tab" data-tab="${esc(tab.key)}" aria-selected="${tab.key === local.tab}">
              ${esc(tab.label)}<span class="tab__count" data-count="${esc(tab.key)}">${countFor(tab)}</span>
            </button>`,
          )
          .join('')}
      </div>
      <div class="filters">
        <div class="search-field">
          ${icon('search', 14)}
          <input class="input" type="search" placeholder="Search subject, recipient or number" aria-label="Search faxes" data-search />
        </div>
        <div class="filters__spacer"></div>
        <label class="sr-only" for="sort-faxes">Sort</label>
        <select class="select" id="sort-faxes" data-sort>
          <option value="newest">Newest first</option>
          <option value="oldest">Oldest first</option>
          <option value="pages">Most pages</option>
        </select>
        <button class="btn btn--secondary btn--sm" type="button" data-refresh>${icon('refresh', 13)} Refresh</button>
      </div>
      <div class="bulk-bar" data-bulk hidden>
        <span class="bulk-bar__count" data-bulk-count>0 selected</span>
        <div class="bulk-bar__actions">
          <button class="btn btn--secondary btn--sm" type="button" data-bulk-action="read">${icon('check', 13)} Mark read</button>
          <button class="btn btn--secondary btn--sm" type="button" data-bulk-action="archive" data-archive-only>${icon('inbox', 13)} Archive</button>
          <button class="btn btn--secondary btn--sm" type="button" data-bulk-action="unarchive" data-unarchive-only hidden>${icon('refresh', 13)} Restore</button>
          <button class="btn btn--danger btn--sm" type="button" data-bulk-action="delete">${icon('trash', 13)} Delete</button>
          <button class="btn btn--ghost btn--sm" type="button" data-bulk-clear>Clear</button>
        </div>
      </div>
      <div class="table-wrap">
        <table class="table">
          <thead>
            <tr>
              <th class="check"><input type="checkbox" data-select-all aria-label="Select every fax on this page" /></th>
              <th>${inbound ? 'Received' : 'Transmission'}</th>
              <th class="hide-sm">Number</th>
              <th>Status</th>
              <th>Pages</th>
              <th class="hide-sm">When</th>
              <th>Cost</th>
              <th><span class="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody data-rows>${rowsHtml(items)}</tbody>
        </table>
      </div>
      <div class="pagination">
        <span data-summary>${fmt.plural(items.length, 'fax')}</span>
        <span class="faint">Live updates enabled</span>
      </div>
    </section>`;

  return {
    html,
    mount(root) {
      const tbody = root.querySelector('[data-rows]');
      const summary = root.querySelector('[data-summary]');
      const search = root.querySelector('[data-search]');
      const sort = root.querySelector('[data-sort]');
      const bulk = root.querySelector('[data-bulk]');
      const bulkCount = root.querySelector('[data-bulk-count]');
      const selectAll = root.querySelector('[data-select-all]');

      const filtered = () => {
        const query = local.query.trim().toLowerCase();
        const tab = config.tabs.find((item) => item.key === local.tab) || config.tabs[0];
        let list = items.filter(tab.match);
        if (tab.key !== 'archived') list = list.filter((fax) => !fax.archived);
        if (query) {
          list = list.filter((fax) =>
            [fax.subject, fax.recipient_name, fax.to_number, fax.from_number]
              .join(' ')
              .toLowerCase()
              .includes(query),
          );
        }
        list.sort((a, b) => {
          if (local.sort === 'oldest') return new Date(a.created_at) - new Date(b.created_at);
          if (local.sort === 'pages') return b.pages - a.pages;
          return new Date(b.created_at) - new Date(a.created_at);
        });
        return list;
      };

      const syncSelection = () => {
        const visible = filtered();
        // A row hidden by a filter is not selected any more: acting on it would
        // delete something the operator cannot see.
        const visibleIds = new Set(visible.map((fax) => fax.id));
        for (const id of [...local.selected]) if (!visibleIds.has(id)) local.selected.delete(id);

        bulk.hidden = local.selected.size === 0;
        bulkCount.textContent = `${local.selected.size} selected`;
        root.querySelector('[data-archive-only]').hidden = local.tab === 'archived';
        root.querySelector('[data-unarchive-only]').hidden = local.tab !== 'archived';
        const checked = visible.filter((fax) => local.selected.has(fax.id)).length;
        selectAll.checked = visible.length > 0 && checked === visible.length;
        selectAll.indeterminate = checked > 0 && checked < visible.length;
      };

      const paint = () => {
        const list = filtered();
        tbody.innerHTML = rowsHtml(list);
        summary.textContent = `${fmt.plural(list.length, 'fax')} shown · ${fmt.plural(items.length, 'loaded')}`;
        syncSelection();
      };

      const refreshCounts = () => {
        config.tabs.forEach((tab) => {
          const badge = root.querySelector(`[data-count="${tab.key}"]`);
          if (badge) badge.textContent = countFor(tab);
        });
      };

      const reload = async () => {
        const fresh = await load();
        items.length = 0;
        items.push(...fresh.items);
        const visibleIds = new Set(items.map((fax) => fax.id));
        for (const id of [...local.selected]) if (!visibleIds.has(id)) local.selected.delete(id);
        refreshCounts();
        paint();
      };

      root.querySelectorAll('[data-tab]').forEach((button) => {
        button.addEventListener('click', () => {
          local.tab = button.dataset.tab;
          local.selected.clear();
          root.querySelectorAll('[data-tab]').forEach((item) => item.setAttribute('aria-selected', String(item === button)));
          paint();
        });
      });

      search.addEventListener(
        'input',
        debounce(() => {
          local.query = search.value;
          paint();
        }, 180),
      );
      sort.addEventListener('change', () => {
        local.sort = sort.value;
        paint();
      });

      root.querySelector('[data-refresh]').addEventListener('click', async (event) => {
        const button = event.currentTarget;
        button.disabled = true;
        try {
          await reload();
          ctx.toast.info('Fax list refreshed');
        } catch (error) {
          ctx.toast.error('Refresh failed', error.message);
        } finally {
          button.disabled = false;
        }
      });

      selectAll.addEventListener('change', () => {
        const visible = filtered();
        if (selectAll.checked) visible.forEach((fax) => local.selected.add(fax.id));
        else visible.forEach((fax) => local.selected.delete(fax.id));
        paint();
      });

      tbody.addEventListener('change', (event) => {
        const box = event.target.closest('[data-select]');
        if (!box) return;
        if (box.checked) local.selected.add(box.dataset.select);
        else local.selected.delete(box.dataset.select);
        syncSelection();
      });

      root.querySelector('[data-bulk-clear]').addEventListener('click', () => {
        local.selected.clear();
        paint();
      });

      const runBulk = async (action) => {
        const ids = [...local.selected];
        if (!ids.length) return;
        if (action === 'delete') {
          const confirmed = await confirmDialog({
            title: `Delete ${fmt.plural(ids.length, 'fax')}?`,
            message:
              'The selected faxes and their rendered pages will be removed from the workspace' +
              (inbound ? ' and from the Telno console.' : '. A fax the console sent is removed there too.') +
              ' This cannot be undone.',
            confirmLabel: `Delete ${ids.length === 1 ? 'fax' : `${ids.length} faxes`}`,
          });
          if (!confirmed) return;
        }
        try {
          const result = await api.post('/api/faxes/bulk', { ids, action });
          local.selected.clear();
          await reload();
          const changed = action === 'delete' ? result.deleted.length : result.updated.length;
          const verb = action === 'delete' ? 'deleted' : action === 'read' ? 'marked read' : action === 'archive' ? 'archived' : 'restored';
          if (changed) ctx.toast.success(`${changed} fax${changed === 1 ? '' : 'es'} ${verb}`);
          if (result.failed?.length) {
            ctx.toast.error(
              `${result.failed.length} fax${result.failed.length === 1 ? '' : 'es'} could not be changed`,
              result.failed[0].error,
            );
          }
        } catch (error) {
          ctx.toast.error('Bulk action failed', error.message);
        }
      };

      root.querySelectorAll('[data-bulk-action]').forEach((button) => {
        button.addEventListener('click', () => runBulk(button.dataset.bulkAction));
      });

      tbody.addEventListener('click', async (event) => {
        if (event.target.closest('[data-select]')) {
          event.stopPropagation();
          return;
        }
        const starButton = event.target.closest('[data-star]');
        const deleteButton = event.target.closest('[data-delete]');
        const row = event.target.closest('[data-fax]');
        if (starButton) {
          event.stopPropagation();
          const fax = items.find((item) => item.id === starButton.dataset.star);
          try {
            const { fax: updated } = await api.post(`/api/faxes/${starButton.dataset.star}/star`, { starred: !fax?.starred });
            Object.assign(fax || {}, updated);
            starButton.setAttribute('aria-pressed', String(Boolean(updated.starred)));
            starButton.innerHTML = icon('star', 14);
            starButton.style.color = updated.starred ? 'var(--warning)' : '';
            paint();
          } catch (error) {
            ctx.toast.error('Could not update star', error.message);
          }
          return;
        }
        if (deleteButton) {
          event.stopPropagation();
          const fax = items.find((item) => item.id === deleteButton.dataset.delete);
          const confirmed = await confirmDialog({
            title: 'Delete this fax?',
            message: `“${fax?.subject || 'Untitled fax'}” and its rendered pages will be removed from the workspace. This cannot be undone.`,
            confirmLabel: 'Delete fax',
          });
          if (!confirmed) return;
          try {
            await api.del(`/api/faxes/${deleteButton.dataset.delete}`);
            const index = items.findIndex((item) => item.id === deleteButton.dataset.delete);
            if (index !== -1) items.splice(index, 1);
            local.selected.delete(deleteButton.dataset.delete);
            ctx.toast.success('Fax deleted');
            refreshCounts();
            paint();
          } catch (error) {
            ctx.toast.error('Delete failed', error.message);
          }
          return;
        }
        if (row) ctx.openFax(row.dataset.fax);
      });

      tbody.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        if (event.target.closest('[data-select]')) return;
        const row = event.target.closest('[data-fax]');
        if (!row) return;
        event.preventDefault();
        ctx.openFax(row.dataset.fax);
      });
    },
  };
}

function emptyBlock(config, local) {
  const archived = local.tab === 'archived';
  return `<div class="empty" style="border:0;background:none;padding:44px 20px">
    <div class="empty__icon">${icon(archived ? 'inbox' : config.direction === 'in' ? 'inbox' : 'send', 18)}</div>
    <p class="empty__title">${esc(local.query ? 'No faxes match that search' : archived ? 'Nothing archived' : config.emptyTitle)}</p>
    <p class="empty__text">${esc(local.query ? 'Try a different subject, recipient or number.' : archived ? 'Fax you archive is filed here, out of the working list.' : config.emptyText)}</p>
  </div>`;
}
