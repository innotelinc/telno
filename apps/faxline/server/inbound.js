/**
 * The inbox is the console's inbox.
 *
 * The switch is the only process that answers a fax: res_fax writes the page to
 * the spool, the console's AMI handler records the row and keeps the document.
 * This workspace renders its own screens from its own database, so inbound
 * faxes are read from the console and copied here — a second receiver would be
 * a second thing that can miss a page.
 *
 * The console's row id is stored as `provider_ref`, so a tick that runs twice,
 * a restart, and a page reload all import the same fax exactly once. A fax the
 * console no longer has is removed here too: the two screens are one history,
 * not two copies that disagree about what still exists.
 *
 * The page the switch received is a TIFF, which no browser can display. The
 * console converts it to a PDF with tiff2pdf; this module asks for that PDF and
 * stores it, falling back to the TIFF only when the console has no converter.
 */
import { store } from './store.js';
import { buildFaxRender } from './render.js';
import { renderPdfPages } from './raster.js';
import { broadcast } from './hub.js';
import { nowIso } from './util.js';
import { deliverWebhook } from './webhooks.js';

const BASE = () => (process.env.TELNO_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const TOKEN = () => process.env.FAXLINE_TOKEN || '';
// A fax page is tens of kilobytes; this is a ceiling, not an expectation.
const MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const LIST_LIMIT = 200;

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

async function consoleBytes(path, expectedType) {
  const response = await fetch(`${BASE()}${path}`, {
    headers: { 'x-faxline-token': TOKEN() },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) return null;
  if (expectedType && !String(response.headers.get('content-type') || '').includes(expectedType)) return null;
  const buffer = Buffer.from(await response.arrayBuffer());
  if (!buffer.length || buffer.length > MAX_DOCUMENT_BYTES) return null;
  return buffer;
}

const consolePdf = (faxId) =>
  consoleBytes(`/api/faxline/inbound/${encodeURIComponent(faxId)}/pdf`, 'application/pdf');
const consoleTiff = (faxId) =>
  consoleBytes(`/api/faxline/inbound/${encodeURIComponent(faxId)}/document`, 'image/tiff');

/** The received page, stored in the form the viewer can actually show. */
async function receivedDocument(row) {
  if (!row.hasDocument) return null;
  const pdf = await consolePdf(row.id);
  if (pdf) {
    const name = `${String(row.documentName || row.id).replace(/\.(tiff?|pdf)$/i, '')}.pdf`;
    const saved = store.files.save(pdf, { name, mime: 'application/pdf', pages: row.pages });
    // The received page is the document: rasterise it so the inbox shows what
    // arrived rather than a card saying a page exists.
    const stem = name.replace(/\.pdf$/i, '');
    const pageIds = renderPdfPages(pdf).map(
      (png, index) =>
        store.files.save(png, {
          id: `${saved.id}-p${index + 1}`,
          name: `${stem} · page ${index + 1}.png`,
          mime: 'image/png',
          pages: 1,
        }).id,
    );
    return {
      ...saved,
      pages: pageIds.length || Math.max(1, Number(row.pages) || 1),
      kind: 'file',
      ...(pageIds.length ? { pageIds } : {}),
    };
  }
  const tiff = await consoleTiff(row.id);
  if (!tiff) return null;
  const saved = store.files.save(tiff, {
    name: String(row.documentName || `${row.id}.tif`).replace(/\.pdf$/i, '.tif'),
    mime: 'image/tiff',
    pages: row.pages,
  });
  // A TIFF cannot be shown by a browser, so the renderer draws the stored page
  // as an attachment rather than a broken image.
  return { ...saved, pages: Math.max(1, Number(row.pages) || 1), kind: 'file' };
}

function renderFor({ from, to, subject, status, pages, error, documents, at }) {
  return buildFaxRender({
    settings: store.settings.get(),
    from,
    to,
    recipientName: from,
    subject,
    note:
      status === 'failed'
        ? `The switch could not receive this fax${error ? `: ${error}` : '.'}`
        : `Inbound fax received on ${to}. ${pages} page(s) captured by the switch.`,
    documents,
    createdAt: at,
    direction: 'in',
  });
}

async function importFax(row) {
  const at = row.at || nowIso();
  const from = displayNumber(row.from);
  const to = displayNumber(row.to);
  const pages = Math.max(1, Number(row.pages) || 1);
  const status = row.status === 'failed' ? 'failed' : 'received';
  const document = await receivedDocument(row);
  const documents = document ? [document] : [];

  const subject = row.subject || 'Inbound fax';
  const fax = store.faxes.insert({
    direction: 'in',
    status,
    from_number: from,
    to_number: to,
    recipient_name: from,
    subject,
    pages,
    quality: 'fine',
    created_at: at,
    completed_at: at,
    provider: 'telno',
    provider_ref: row.id,
    attempts: 1,
    read: false,
    error_message: status === 'failed' ? row.error || 'The switch could not receive this fax.' : null,
    documents,
    timeline: [
      {
        at,
        status,
        label: status === 'failed' ? 'Failed' : 'Received',
        detail:
          status === 'failed'
            ? row.error || 'The switch could not receive this fax'
            : `${pages} page(s) from ${from}`,
      },
    ],
    render: renderFor({ from, to, subject, status, pages, error: row.error, documents, at }),
    tags: ['Inbound'],
  });

  store.events.log({
    type: 'fax.received',
    level: status === 'failed' ? 'error' : 'info',
    faxId: fax.id,
    message:
      status === 'failed'
        ? `Inbound fax from ${from} failed: ${fax.error_message}`
        : `Inbound fax from ${from} (${pages} page${pages === 1 ? '' : 's'}).`,
  });
  broadcast('fax.received', { fax });
  broadcast('stats.stale', { at });
  // The inbound document is attached for delivery systems that archive or route
  // the page; a page is tens of kilobytes, and a bigger one is skipped rather
  // than bloating every webhook body.
  const pdf = (fax.documents || []).find((doc) => String(doc?.mime || '') === 'application/pdf');
  const stored = pdf ? store.files.read(pdf.id) : null;
  const attachment =
    stored && stored.buffer.length <= 5 * 1024 * 1024
      ? {
          name: stored.meta.name,
          mime: 'application/pdf',
          pages: stored.meta.pages,
          base64: stored.buffer.toString('base64'),
        }
      : null;
  void deliverWebhook('fax.received', fax, attachment ? { document: attachment } : {});
  return fax;
}

/**
 * A row imported before the PDF was available keeps a TIFF. Replace it once,
 * in place, so the older pages are viewable without re-importing the fax and
 * losing its read/starred state.
 */
async function upgradeFax(existing, row) {
  const hasPdf = (existing.documents || []).some((doc) => String(doc?.mime || '') === 'application/pdf');
  if (hasPdf || !row.hasDocument) return;
  const pdf = await consolePdf(row.id);
  if (!pdf) return;
  const saved = store.files.save(pdf, {
    name: `${String(row.documentName || row.id).replace(/\.(tiff?|pdf)$/i, '')}.pdf`,
    mime: 'application/pdf',
    pages: row.pages,
  });
  const documents = [
    { ...saved, pages: Math.max(1, Number(row.pages) || 1), kind: 'file' },
  ];
  for (const doc of existing.documents || []) {
    if (doc?.id) store.files.remove(doc.id);
  }
  const updated = store.faxes.update(existing.id, {
    documents,
    render: renderFor({
      from: existing.from_number,
      to: existing.to_number,
      subject: existing.subject,
      status: existing.status,
      pages: existing.pages,
      error: existing.error_message,
      documents,
      at: existing.created_at,
    }),
  });
  broadcast('fax.updated', { fax: updated });
}

/** A fax the console has deleted is not kept here as a ghost. */
function dropFax(fax, reason) {
  for (const doc of fax.documents || []) {
    if (doc?.id) store.files.remove(doc.id);
  }
  store.faxes.remove(fax.id);
  store.events.log({
    type: 'fax.deleted',
    faxId: null,
    message: `Removed ${fax.subject || 'fax'} from ${fax.from_number || 'unknown'} (${reason}).`,
  });
  broadcast('fax.deleted', { id: fax.id });
}

/**
 * Copy every received fax the workspace does not have yet, and forget the ones
 * the console no longer has.
 *
 * Returns how many were imported. A console that is down is not an error the
 * workspace should shout about twice a minute: the first failure is logged, the
 * next successful tick clears it.
 */
export async function syncInbound() {
  if (!TOKEN() || running) return 0;
  running = true;
  try {
    const body = await consoleJson(`/api/faxline/inbound?limit=${LIST_LIMIT}`);
    const rows = Array.isArray(body?.faxes) ? body.faxes : [];
    let imported = 0;
    for (const row of rows) {
      if (!row?.id) continue;
      const existing = store.faxes.byProviderRef(row.id);
      if (existing) {
        try {
          await upgradeFax(existing, row);
        } catch (error) {
          console.error(`[inbound] fax ${row.id} could not be upgraded:`, error?.message || error);
        }
        continue;
      }
      try {
        await importFax(row);
        imported += 1;
      } catch (error) {
        // One unreadable row must not stop the ones after it.
        console.error(`[inbound] fax ${row.id} could not be imported:`, error?.message || error);
      }
    }

    // Only a complete answer can prove a fax is gone: a truncated page of
    // results would look like a deletion for everything below it.
    if (body?.complete) {
      const present = new Set(rows.map((row) => row.id));
      const local = store.faxes.list({ direction: 'in', limit: LIST_LIMIT }).items;
      for (const fax of local) {
        if (fax.provider !== 'telno' || !fax.provider_ref) continue;
        if (!present.has(fax.provider_ref)) dropFax(fax, 'deleted on the console');
      }
    }

    lastError = '';
    return imported;
  } catch (error) {
    const message = error?.message || String(error);
    if (message !== lastError) {
      console.warn('[inbound] the console could not be read:', message);
      lastError = message;
    }
    return 0;
  } finally {
    running = false;
  }
}

/**
 * Sync now, then keep syncing. The interval is the delay between a page landing
 * on the switch and it appearing in the inbox, and between a deletion in one
 * screen and it disappearing from the other.
 */
export function startInboundSync(intervalMs = Number(process.env.INBOUND_SYNC_MS) || 15_000) {
  if (timer) return;
  void syncInbound();
  timer = setInterval(() => {
    void syncInbound();
  }, Math.max(250, intervalMs));
  timer.unref?.();
}
