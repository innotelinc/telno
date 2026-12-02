import http from 'node:http';
import { extname } from 'node:path';
import { URL } from 'node:url';
import { config } from '../config.js';
import { db_, newId, now } from '../db/index.js';
import { HttpError, notFound, unauthorized } from '../lib/errors.js';
import { sendFax } from '../lib/fax.js';
import { EXT_FOR_TYPE, acceptedExtension, mediaName, saveMedia } from '../lib/media.js';
import { resolveNumber } from '../lib/registry.js';

/**
 * Faxline is a separate process; the console is the only door to it.
 *
 * `/faxline/*` reverse-proxies the workspace behind this app's session, so there
 * is one sign-in and a fax page is not a second login; the upstream refuses
 * everything without the shared token this proxy adds.
 *
 * The API below is the other direction and exists so the workspace is not a
 * second fax pipeline. It reads its DIDs here (`/api/faxline/numbers`) and hands
 * every outbound fax here (`/api/faxline/outbound`), which stages the document
 * and transmits it through res_fax on the switch — the same path the console's
 * own Fax page uses. The workspace then polls its own row (`/api/faxline/
 * outbound/:id`) and shows the switch's result rather than a simulated one.
 */

const PREFIX = '/faxline';

/** The workspace speaks delivered/failed; the fax table says sent/failed. */
const STATUS_FOR_WORKSPACE = {
  queued: 'queued',
  sending: 'sending',
  sent: 'delivered',
  failed: 'failed',
  received: 'received',
};

const outboundView = (row) => ({
  id: row.id,
  status: STATUS_FOR_WORKSPACE[row.status] || row.status,
  from: row.from_e164 || '',
  to: row.to_e164 || '',
  subject: row.subject || '',
  pages: row.pages || 0,
  error: row.error || '',
  at: row.at || '',
});

export async function registerFaxlineProxy(app, { transmit = sendFax } = {}) {
  const token = (process.env.FAXLINE_TOKEN || '').trim();
  const upstream = new URL(process.env.FAXLINE_URL || 'http://127.0.0.1:4322');

  // Called by the Faxline process, never by a browser: the token is compared
  // here and never leaves the two servers.
  const requireToken = (request, purpose) => {
    if (!token || request.headers['x-faxline-token'] !== token) {
      throw unauthorized(`The fax workspace presents its console token to ${purpose}`);
    }
  };

  app.get('/api/faxline/numbers', async (request) => {
    requireToken(request, 'read numbers');
    const rows = db_.all(
      "SELECT * FROM numbers WHERE fax_mode IN ('fax', 'auto') ORDER BY e164",
    );
    return {
      numbers: rows.map((row) => ({
        id: row.id,
        e164: row.e164,
        label: row.label || row.region || 'Telno number',
        region: row.region || '',
        country: row.country || '',
        status: row.status,
        // The registry's answer, in the words the workspace shows: 'auto'
        // answers voice and hands a T.38 call to the fax receiver, 'fax' is a
        // fax-only DID. Both send and receive.
        faxMode: row.fax_mode,
        provider: row.provider || '',
        monthlyCostCents: row.monthly_cost_cents || 0,
      })),
      generatedAt: now(),
    };
  });

  /**
   * Hand an outbound fax to the switch.
   *
   * The workspace owns the compose screen; the switch owns the wire. This is the
   * seam between them: one row here (so the console's Fax page and history show
   * the transmission too), the document saved on the data volume, and res_fax
   * dialling it over the trunk voice already uses. The workspace keeps its own
   * row for the timeline and polls this one for the result.
   */
  app.post('/api/faxline/outbound', async (request, reply) => {
    requireToken(request, 'send a fax');
    const body = request.body && typeof request.body === 'object' ? request.body : {};

    // The workspace names its fax (`ref`), so a retry — after a restart, or
    // after a reply it never saw — is a retry. The unique index on
    // `client_ref` is what settles which attempt owns the row; see the insert.
    const ref = String(body.ref ?? body.clientRef ?? '').trim().slice(0, 120);

    const to = resolveNumber(String(body.to ?? '').trim(), { source: 'platform' });
    const from = body.from ? resolveNumber(String(body.from).trim(), { source: 'platform' }) : null;
    const subject = String(body.subject ?? '').trim().slice(0, 120);
    const message = String(body.body ?? body.note ?? '').trim().slice(0, 4000);
    const pages = Math.min(500, Math.max(1, Number(body.pages) || 1));
    const document = body.document && typeof body.document === 'object' ? body.document : null;
    if (!document && !message) {
      throw new HttpError(422, 'empty_fax', 'a fax needs a document or a message body');
    }

    const id = newId('fax_');
    try {
      db_.run(
        `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, document, client_ref)
         VALUES (?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        [id, to.id, from ? from.e164 : '', to.e164, pages, subject, message, document ? String(document.name || '').slice(0, 120) : '', ref]
      );
    } catch (error) {
      // Two retries arriving together both reach this insert. One of them wins
      // the row; the other is answered with it and never touches the trunk.
      if (!ref || !String(error?.message || '').includes('UNIQUE constraint failed: faxes.client_ref')) {
        throw error;
      }
      const already = db_.get('SELECT * FROM faxes WHERE client_ref = ?', [ref]);
      if (!already) throw error;
      return { fax: outboundView(already), sent: already.status !== 'queued', existing: true };
    }

    if (document) {
      const buffer = Buffer.from(String(document.base64 || ''), 'base64');
      if (!buffer.length) throw new HttpError(422, 'empty_document', 'the attached document had no bytes');
      if (buffer.length > config.mediaMaxBytes) {
        throw new HttpError(413, 'document_too_large', `the document is larger than ${Math.round(config.mediaMaxBytes / 1024 / 1024)} MB`);
      }
      const provided = String(document.name || '');
      const extension = acceptedExtension(provided)
        ? extname(provided).slice(1).toLowerCase()
        : EXT_FOR_TYPE[String(document.mime || '').toLowerCase()] || 'pdf';
      const name = mediaName('fax', extension);
      saveMedia(name, buffer);
      db_.run('UPDATE faxes SET attachment = ?, attachment_name = ? WHERE id = ?', [
        name,
        provided || `fax.${extension}`,
        id,
      ]);
    }

    // A refusal does not delete the row: it stays queued with the reason on it,
    // exactly as the console's own Send now button leaves one.
    const sent = await transmit(id, 'faxline');
    reply.status(201);
    return { fax: outboundView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])), sent: !!sent.ok };
  });

  /** What became of a fax the workspace submitted. */
  app.get('/api/faxline/outbound/:id', async (request) => {
    requireToken(request, 'read a fax result');
    const row = db_.get('SELECT * FROM faxes WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Fax not found');
    return { fax: outboundView(row) };
  });

  const proxy = async (request, reply) => {
    try {
      await app.authenticate(request);
    } catch {
      // A browser asking for the page gets the console's login; an API caller
      // gets an answer it can parse.
      if (String(request.headers.accept || '').includes('text/html')) {
        return reply.redirect('/login');
      }
      return reply.code(401).send({ error: 'Sign in to the Telno console to open the fax workspace' });
    }

    // The path goes through untouched: the workspace mounts itself under
    // /faxline (its page, its css/js and its api all carry that base — it stamps
    // a `faxline-base` meta tag into the page), so it is not a server that can be
    // served from the console's root. Stripping the prefix asked it for "/",
    // which it answers 404 "Not found", and that is what a signed-in visit to
    // the console's Faxline link used to show.
    const path = request.raw.url || '/';
    const headers = {
      ...request.headers,
      host: upstream.host,
      'x-faxline-token': token,
      'x-forwarded-prefix': PREFIX,
      'x-forwarded-host': request.headers.host || '',
      'x-forwarded-proto': request.protocol || 'http',
      // The workspace's "Back to platform" link points here, at this app's
      // root: the workspace is mounted under /faxline, so "/" from the browser
      // is the platform, not the workspace.
      'x-faxline-return': '/',
    };

    reply.hijack();
    const proxied = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port || 80,
        path,
        method: request.method,
        headers,
      },
      (response) => {
        reply.raw.writeHead(response.statusCode || 502, response.headers);
        response.pipe(reply.raw);
      },
    );
    proxied.on('error', () => {
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      }
      reply.raw.end('The fax workspace is not answering on the console host.');
    });
    if (request.raw.readableEnded) proxied.end();
    else request.raw.pipe(proxied);
    return reply;
  };

  app.all(PREFIX, (request, reply) => reply.redirect(`${PREFIX}/`));
  app.all(`${PREFIX}/*`, proxy);
}

export default registerFaxlineProxy;
