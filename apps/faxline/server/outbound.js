/**
 * A fax sent from the console is a fax in this history too.
 *
 * Both screens are one outbox: the console's Fax page transmits through the
 * switch, and this workspace shows what happened to it. The console owns the
 * row and the document; this module copies them here, keyed on the console's id
 * so a tick that runs twice, a restart, or a reload imports a fax exactly once.
 *
 * A row the console no longer has is removed here as well, so a delete in one
 * place is a delete in both and nothing returns as a ghost on the next tick.
 *
 * The workspace's own sends are not copied back: they already have a row here
 * and are handed to the console with a `client_ref`, which the console's list
 * filters out.
 */
import { store } from './store.js';
import { buildFaxRender } from './render.js';
import { broadcast } from './hub.js';
import { nowIso } from './util.js';

const BASE = () => (process.env.TELNO_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const TOKEN = () => process.env.FAXLINE_TOKEN || '';
const LIST_LIMIT = 200;
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;

/** The console speaks sent/received; this workspace says delivered/received. */
const STATUS = {
  queued: 'queued',
  sending: 'sending',
  sent: 'delivered',
  delivered: 'delivered',
  failed: 'failed',
};

const LABEL = {
  queued: 'Queued',
  sending: 'Sending',
  delivered: 'Delivered',
  failed: 'Failed',
};

let running = false;
let timer = null;
let lastError = '';

/** `+1 (413) 264-2700` reads better than `4132642700` in a row. */
function displayNumber(raw) {
  const text = String(raw ?? '').trim();
  const digits = text.replace(/\D+/g, '');
  if (digits.length === 11 && digits.startsWith('1')) {
    return `+1 (${digits.slice(1, 4)}) ${digits.slice(4, 7)}-${digits.slice(7)}`;
  }
  if (digits.length === 10) return `+1 (${digits.slice(0, 3)}) ${digits.slice(3, 6)}-${digits.slice(6)}`;
  if (digits && !text.startsWith('+')) return `+${digits}`;
  return text || 'Unknown';
}

async function consoleJson(path) {
  const response = await fetch(`${BASE()}${path}`, {
    headers: { accept: 'application/json', 'x-faxline-token': TOKEN() },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`the console answered ${response.status}`);
  return response.json();
}

async function consoleDocument(faxId) {
  const response = await fetch(
    `${BASE()}/api/faxline/outbound/${encodeURIComponent(faxId)}/document`,
    { headers: { 'x-faxline-token': TOKEN() }, signal: AbortSignal.timeout(20_000) },
  );
  if (!response.ok) return null;
  if (!String(response.headers.get('content-type') || '').includes('application/pdf')) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_DOCUMENT_BYTES) return null;
  return buffer;
}

async function sentDocument(row) {
  if (!row.hasDocument) return null;
  const pdf = await consoleDocument(row.id);
  if (!pdf) return null;
  const saved = store.files.save(pdf, {
    name: `${String(row.documentName || row.id).replace(/\.(tiff?|pdf)$/i, '')}.pdf`,
    mime: 'application/pdf',
    pages: row.pages,
  });
  return { ...saved, pages: Math.max(1, Number(row.pages) || 1), kind: 'file' };
}

function renderFor({ from, to, subject, status, error, pages, documents, at }) {
  return buildFaxRender({
    settings: store.settings.get(),
    from,
    to,
    recipientName: to,
    subject,
    note:
      status === 'failed'
        ? `The switch could not send this fax${error ? `: ${error}` : '.'}`
        : `Sent from ${from} to ${to}. ${pages} page(s) transmitted by the switch.`,
    documents,
    createdAt: at,
    direction: 'out',
  });
}

async function importFax(row) {
  const at = row.at || nowIso();
  const from = displayNumber(row.from);
  const to = displayNumber(row.to);
  const pages = Math.max(1, Number(row.pages) || 1);
  const status = STATUS[row.status] || 'queued';
  const document = await sentDocument(row);
  const documents = document ? [document] : [];
  const subject = row.subject || 'Outbound fax';

  const fax = store.faxes.insert({
    direction: 'out',
    status,
    from_number: from,
    to_number: to,
    recipient_name: to,
    subject,
    note: row.body || '',
    pages,
    quality: 'fine',
    created_at: at,
    completed_at: status === 'delivered' ? at : null,
    provider: 'telno-console',
    provider_ref: row.id,
    attempts: 1,
    read: true,
    // Filing a fax away in the console is filing it away here: the two screens
    // show one history, including what is no longer in the working list.
    archived: row.archived ? 1 : 0,
    error_message: status === 'failed' ? row.error || 'The switch could not send this fax.' : null,
    documents,
    timeline: [
      {
        at,
        status,
        label: LABEL[status] || status,
        detail: row.error || `${pages} page(s) to ${to}`,
      },
    ],
    render: renderFor({ from, to, subject, status, error: row.error, pages, documents, at }),
    tags: ['Console'],
  });

  store.events.log({
    type: status === 'failed' ? 'fax.failed' : 'fax.sent',
    level: status === 'failed' ? 'error' : 'info',
    faxId: fax.id,
    message:
      status === 'failed'
        ? `Console fax to ${to} failed: ${fax.error_message}`
        : `Console fax to ${to} (${pages} page${pages === 1 ? '' : 's'}).`,
  });
  broadcast('fax.created', { fax });
  broadcast('stats.stale', { at });
  return fax;
}

/**
 * Follow a row that is already here. Status is the part that changes after the
 * import — the switch reports delivered or failed minutes later.
 */
function refreshFax(existing, row) {
  const status = STATUS[row.status] || existing.status;
  const updates = {};
  if (status !== existing.status) updates.status = status;
  const pages = Math.max(1, Number(row.pages) || 0);
  if (pages && pages !== existing.pages) updates.pages = pages;
  const error = row.error || '';
  if (error !== (existing.error_message || '')) updates.error_message = error || null;
  if (Boolean(row.archived) !== Boolean(existing.archived)) updates.archived = Boolean(row.archived);
  if (status === 'delivered' && !existing.completed_at) updates.completed_at = row.at || nowIso();
  if (!Object.keys(updates).length) return null;
  const updated = store.faxes.update(existing.id, updates);
  broadcast('fax.updated', { fax: updated });
  broadcast('stats.stale', { at: row.at || nowIso() });
  return updated;
}

function dropFax(fax) {
  for (const doc of fax.documents || []) {
    if (doc?.id) store.files.remove(doc.id);
  }
  store.faxes.remove(fax.id);
  broadcast('fax.deleted', { id: fax.id });
}

/** The local row a console `client_ref` belongs to, when it is one of ours. */
function localFaxForClientRef(ref) {
  const id = String(ref || '').split('.')[0];
  return id.startsWith('fax_') ? store.faxes.get(id) : null;
}

/**
 * Copy every console-sent fax this workspace does not have yet, keep the ones
 * it has in step with the switch, and forget the ones the console deleted.
 *
 * The console lists this workspace's own transmissions too, tagged with the
 * `client_ref` they were sent under, so a resend or a late result there also
 * lands here. Matching that ref to the local row updates it; without the match
 * the fax would be imported twice.
 */
export async function syncOutbound() {
  if (!TOKEN() || running) return 0;
  running = true;
  try {
    const body = await consoleJson(`/api/faxline/outbound?limit=${LIST_LIMIT}`);
    const rows = Array.isArray(body?.faxes) ? body.faxes : [];
    let imported = 0;
    for (const row of rows) {
      if (!row?.id) continue;
      const existing = store.faxes.byProviderRef(row.id) || localFaxForClientRef(row.clientRef);
      if (existing) {
        refreshFax(existing, row);
        continue;
      }
      try {
        await importFax(row);
        imported += 1;
      } catch (error) {
        // One unreadable row must not stop the ones after it.
        console.error(`[outbound] fax ${row.id} could not be imported:`, error?.message || error);
      }
    }

    if (body?.complete) {
      const present = new Set(rows.map((row) => row.id));
      const local = store.faxes.list({ direction: 'out', limit: LIST_LIMIT }).items;
      for (const fax of local) {
        if (!fax.provider_ref) continue;
        if (present.has(fax.provider_ref)) continue;
        // A fax the switch is still handling is not a deleted one: the list can
        // be read between the hand-off and the row appearing there.
        if (fax.status === 'queued' || fax.status === 'sending') continue;
        // The console owns the outbound list, its own rows and this workspace's
        // alike, so filing a fax away there files it away here too.
        dropFax(fax);
      }
    }

    lastError = '';
    return imported;
  } catch (error) {
    const message = error?.message || String(error);
    if (message !== lastError) {
      console.warn('[outbound] the console could not be read:', message);
      lastError = message;
    }
    return 0;
  } finally {
    running = false;
  }
}

/** Sync now, then keep the outbox in step with the console. */
export function startOutboundSync(intervalMs = Number(process.env.OUTBOUND_SYNC_MS) || 15_000) {
  if (timer) return;
  void syncOutbound();
  timer = setInterval(() => {
    void syncOutbound();
  }, Math.max(250, intervalMs));
  timer.unref?.();
}
