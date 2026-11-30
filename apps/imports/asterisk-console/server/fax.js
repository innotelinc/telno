/**
 * Fax receipt and delivery.
 *
 * A fax arrives here, not in a separate service: Asterisk terminates T.38 on the
 * SIP side, and this console already owns the DIDs, trunks and call records. The
 * inbox is the system of record — the row is written before any delivery is
 * attempted, so a webhook that is down or an SMTP relay that is misconfigured
 * costs a delivery, never the fax.
 *
 * Where a fax goes is a property of the number it arrived on: each DID names a
 * webhook, and a number that names none is recorded and reported as undelivered
 * rather than silently dropped.
 */
import { createHmac } from 'node:crypto';
import { getDb } from './db.js';
import { getSetting } from './db.js';

const digits = (value) => String(value || '').replace(/\D/g, '');

/** The DID row a fax number belongs to, compared on digits only. */
function didFor(number) {
  const target = digits(number);
  if (!target) return null;
  const rows = getDb().prepare('SELECT * FROM dids').all();
  return rows.find((row) => digits(row.number) === target) || null;
}

function settle(id, status, detail, destination = '') {
  getDb()
    .prepare('UPDATE faxes SET status = ?, delivery = ?, destination = ?, updated_at = datetime(\'now\') WHERE id = ?')
    .run(status, String(detail || '').slice(0, 500), destination, id);
  return { status, detail, destination };
}

/**
 * Record an inbound fax. Returns the row as stored, before delivery.
 */
export function recordInboundFax({ number, from, pages, subject, document, contentType, destination }) {
  const db = getDb();
  const info = db
    .prepare(
      `INSERT INTO faxes (direction, did, from_number, pages, subject, status, destination, document, delivery)
       VALUES ('inbound', ?, ?, ?, ?, 'pending', ?, ?, '')`
    )
    .run(
      String(number || ''),
      String(from || ''),
      Number(pages) || 1,
      String(subject || ''),
      String(destination || ''),
      String(document || '')
    );
  return db.prepare('SELECT * FROM faxes WHERE id = ?').get(Number(info.lastInsertRowid));
}

/** A POST to a webhook, with the fax in the body and a signature in the header. */
async function sendWebhook(url, fax, secret) {
  const body = JSON.stringify({
    event: 'fax.received',
    at: new Date().toISOString(),
    fax: {
      id: fax.id,
      did: fax.did,
      from: fax.from_number,
      pages: fax.pages,
      subject: fax.subject,
      document: fax.document || null,
      receivedAt: fax.created_at
    }
  });
  const headers = { 'content-type': 'application/json', 'x-fax-event': 'fax.received' };
  if (secret) headers['x-fax-signature'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const response = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error(`The webhook answered HTTP ${response.status}`);
  return `POST ${url}`;
}

/**
 * Deliver a stored fax to its DID's destination.
 *
 * The destination decides the transport; a DID with fax enabled but no
 * destination is a configuration mistake, reported as such.
 */
export async function deliverFax(faxId) {
  const db = getDb();
  const fax = db.prepare('SELECT * FROM faxes WHERE id = ?').get(Number(faxId));
  if (!fax) throw new Error(`No fax with id ${faxId}`);

  const did = didFor(fax.did);
  if (!did) return settle(fax.id, 'failed', 'No DID matches this number, so the fax has nowhere to go');
  if (!Number(did.fax_enabled)) return settle(fax.id, 'failed', 'That DID is not enabled for fax');
  const target = String(did.fax_destination || '').trim();
  if (!target) return settle(fax.id, 'failed', 'That DID has no fax destination');

  // One transport, deliberately: a maintained mail library is a dependency this
  // console does not otherwise need, and a hand-written SMTP dialog is protocol
  // code shipped untested against real relays. Anything that wants the fax by
  // email can subscribe a webhook to a mail service and get a tested path.
  try {
    await sendWebhook(target, fax, getSetting('fax_webhook_secret', ''));
    return settle(fax.id, 'delivered', 'Posted to the webhook', target);
  } catch (err) {
    return settle(fax.id, 'failed', err.message, target);
  }
}
