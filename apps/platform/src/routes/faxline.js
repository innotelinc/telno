import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { URL } from 'node:url';
import { config } from '../config.js';
import { db_, newId, now } from '../db/index.js';
import { HttpError, notFound, unauthorized } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { imagePdf } from '../lib/image-pdf.js';
import { mergePdfs, sendFax, tiffToPdf } from '../lib/fax.js';
import { EXT_FOR_TYPE, acceptedExtension, describeMedia, mediaName, mediaPath, readStream, removeMedia, saveMedia } from '../lib/media.js';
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

export async function registerFaxlineProxy(app, { transmit = sendFax, toPdf = tiffToPdf, merge = mergePdfs } = {}) {
  const token = (process.env.FAXLINE_TOKEN || '').trim();
  const upstream = new URL(process.env.FAXLINE_URL || 'http://127.0.0.1:4322');

  // Attaching a document to a fax is a multipart upload, and Fastify has no
  // parser for multipart: it answered such a request with `415 Unsupported
  // Media Type` before the proxy ran, which the console's error handler then
  // printed as "Something went wrong" the moment a PDF was added. The parser
  // deliberately leaves the payload on the socket — the proxy streams it
  // upstream, and buffering it here would cap an upload at the app's 1 MB body
  // limit when a fax document can be 25 MB.
  app.addContentTypeParser('multipart/form-data', (request, payload, done) => done(null, undefined));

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
   * What the switch received, so the workspace's inbox is the same inbox.
   *
   * The console is the only process that sees res_fax: it writes the received
   * page to the media volume and the row to its own fax table. The workspace
   * keeps rows for the screens it renders, so it reads them here and copies a
   * document once — a second receiver would be a second way for a fax to fail.
   * Newest first: the caller stops at the first row it already has.
   */
  app.get('/api/faxline/inbound', async (request) => {
    requireToken(request, 'read inbound faxes');
    const limit = Math.min(200, Math.max(1, Number(request.query?.limit) || 100));
    const rows = db_.all(
      `SELECT id, from_e164, to_e164, pages, status, subject, error, at, attachment, attachment_name
         FROM faxes
        WHERE direction = 'inbound'
        ORDER BY at DESC
        LIMIT ?`,
      [limit],
    );
    return {
      faxes: rows.map((row) => ({
        id: row.id,
        from: row.from_e164 || '',
        to: row.to_e164 || '',
        pages: row.pages || 0,
        // The switch records a failed reception too; both are history the
        // inbox should show, and only `received` may look like a document.
        status: row.status === 'failed' ? 'failed' : 'received',
        subject: row.subject || 'Inbound fax',
        error: row.error || '',
        at: row.at || '',
        hasDocument: Boolean(row.attachment),
        documentName: row.attachment_name || row.document || '',
        documentMime: describeMedia(row.attachment)?.type || '',
      })),
      // The caller may use a short page of results for new faxes, but only a
      // complete one can say a fax was deleted.
      complete: rows.length < limit,
      generatedAt: now(),
    };
  });

  /**
   * The received page as something a browser can show.
   *
   * res_fax writes a TIFF; tiff2pdf copies its compressed pages into a PDF
   * without re-encoding them. The converted file is kept beside the original,
   * so a page is converted once rather than on every view.
   */
  app.get('/api/faxline/inbound/:id/pdf', async (request, reply) => {
    requireToken(request, 'read an inbound fax');
    const row = db_.get(
      "SELECT * FROM faxes WHERE id = ? AND direction = 'inbound'",
      [request.params.id],
    );
    if (!row) throw notFound('Fax not found');
    const media = describeMedia(row.attachment);
    if (!media) throw notFound('This fax has no document');
    const name = String(row.attachment_name || row.document || `${row.id}.tif`).replace(/"/g, '');
    reply.header('content-disposition', `inline; filename="${name.replace(/\.(tiff?|pdf)$/i, '')}.pdf"`);
    reply.header('content-type', 'application/pdf');

    if (media.type === 'application/pdf') return reply.send(readStream(row.attachment));
    if (media.type !== 'image/tiff') {
      throw new HttpError(415, 'not_renderable', 'This fax has no page that can be rendered.');
    }

    const converted = `${row.attachment}.pdf`;
    if (!describeMedia(converted)) {
      const result = await toPdf(mediaPath(row.attachment), mediaPath(converted));
      if (!result?.ok) {
        throw new HttpError(
          422,
          'conversion_failed',
          `The received page could not be turned into a PDF: ${result?.error || 'tiff2pdf failed'}`,
        );
      }
    }
    return reply.send(readStream(converted));
  });

  /**
   * Delete a received fax for good, in both places.
   *
   * The workspace calls this before it forgets its own row: a fax deleted in
   * one place and not the other would come back on the next sync. The page and
   * any converted PDF go with the row.
   */
  app.delete('/api/faxline/inbound/:id', async (request) => {
    requireToken(request, 'delete an inbound fax');
    const row = db_.get(
      "SELECT * FROM faxes WHERE id = ? AND direction = 'inbound'",
      [request.params.id],
    );
    if (!row) throw notFound('Fax not found');
    db_.run('DELETE FROM faxes WHERE id = ?', [row.id]);
    removeMedia(row.attachment);
    removeMedia(`${row.attachment}.pdf`);
    logEvent({ actor: 'faxline', action: 'fax.deleted', subject: row.id });
    return { deleted: true, id: row.id };
  });

  /** The received page itself, byte-for-byte: a TIFF written by res_fax. */
  app.get('/api/faxline/inbound/:id/document', async (request, reply) => {
    requireToken(request, 'read an inbound fax');
    const row = db_.get(
      "SELECT * FROM faxes WHERE id = ? AND direction = 'inbound'",
      [request.params.id],
    );
    if (!row) throw notFound('Fax not found');
    const media = describeMedia(row.attachment);
    if (!media) throw notFound('This fax has no document');
    const name = String(row.attachment_name || row.document || `${row.id}.tif`).replace(/"/g, '');
    reply.header('content-type', media.type);
    reply.header('content-length', String(media.size));
    reply.header('content-disposition', `inline; filename="${name}"`);
    return reply.send(readStream(row.attachment));
  });

  /**
   * Every outbound fax, so the workspace history is the same history rather
   * than only the faxes the workspace started.
   *
   * A row the workspace handed over carries its `client_ref` (`fax_…` or
   * `fax_….2`), which is how it recognises its own row and follows it instead
   * of importing it a second time. Leaving these rows out meant a resend in
   * the console — Send now on a fax that had failed here — never reached the
   * screen that started it.
   */
  app.get('/api/faxline/outbound', async (request) => {
    requireToken(request, 'read outbound faxes');
    const limit = Math.min(200, Math.max(1, Number(request.query?.limit) || 100));
    const rows = db_.all(
      `SELECT id, from_e164, to_e164, pages, status, subject, body, error, at, attachment, attachment_name, archived_at, client_ref
         FROM faxes
        WHERE direction = 'outbound'
        ORDER BY at DESC
        LIMIT ?`,
      [limit],
    );
    return {
      faxes: rows.map((row) => ({
        id: row.id,
        from: row.from_e164 || '',
        to: row.to_e164 || '',
        pages: row.pages || 0,
        status: STATUS_FOR_WORKSPACE[row.status] || row.status,
        subject: row.subject || '',
        body: row.body || '',
        error: row.error || '',
        at: row.at || '',
        archived: Boolean(row.archived_at),
        hasDocument: Boolean(row.attachment),
        documentName: row.attachment_name || '',
        clientRef: row.client_ref || '',
      })),
      // A truncated page cannot prove a fax was deleted.
      complete: rows.length < limit,
      generatedAt: now(),
    };
  });

  /** The console's own document, as a PDF the workspace can display. */
  app.get('/api/faxline/outbound/:id/document', async (request, reply) => {
    requireToken(request, 'read an outbound fax');
    const row = db_.get(
      "SELECT * FROM faxes WHERE id = ? AND direction = 'outbound'",
      [request.params.id],
    );
    if (!row) throw notFound('Fax not found');
    const media = describeMedia(row.attachment);
    if (!media) throw notFound('This fax has no document');
    const name = String(row.attachment_name || `${row.id}.pdf`).replace(/"/g, '').replace(/\.(tiff?|pdf)$/i, '');
    reply.header('content-disposition', `inline; filename="${name}.pdf"`);
    if (media.type === 'application/pdf') {
      reply.header('content-type', 'application/pdf');
      return reply.send(readStream(row.attachment));
    }
    const converted = `${row.attachment}.pdf`;
    if (!describeMedia(converted)) {
      const result = await toPdf(mediaPath(row.attachment), mediaPath(converted));
      if (!result?.ok) {
        throw new HttpError(422, 'conversion_failed', `The document could not be turned into a PDF: ${result?.error || 'tiff2pdf failed'}`);
      }
    }
    reply.header('content-type', 'application/pdf');
    return reply.send(readStream(converted));
  });

  /** Delete an outbound fax the console owns, when the workspace deletes it. */
  app.delete('/api/faxline/outbound/:id', async (request) => {
    requireToken(request, 'delete an outbound fax');
    const row = db_.get(
      "SELECT * FROM faxes WHERE id = ? AND direction = 'outbound'",
      [request.params.id],
    );
    if (!row) throw notFound('Fax not found');
    if (row.status === 'queued' || row.status === 'sending') {
      throw new HttpError(409, 'fax_in_flight', 'A fax that is queued or sending cannot be deleted');
    }
    db_.run('DELETE FROM faxes WHERE id = ?', [row.id]);
    removeMedia(row.attachment);
    removeMedia(`${row.attachment}.pdf`);
    logEvent({ actor: 'faxline', action: 'fax.deleted', subject: row.id });
    return { deleted: true, id: row.id };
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
    // The workspace sends its rendered cover page and every attachment as
    // separate PDFs, so the cover is not dropped when a document is attached.
    const documents = (Array.isArray(body.documents) ? body.documents : [])
      .filter((item) => item && typeof item === 'object')
      .slice(0, 12);
    const document = body.document && typeof body.document === 'object' ? body.document : null;
    if (!documents.length && document) documents.push(document);
    if (!documents.length && !message) {
      throw new HttpError(422, 'empty_fax', 'a fax needs a document or a message body');
    }

    const id = newId('fax_');
    try {
      db_.run(
        `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, document, client_ref)
         VALUES (?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
        [
          id,
          to.id,
          from ? from.e164 : '',
          to.e164,
          pages,
          subject,
          message,
          documents.length ? String(documents[0].name || '').slice(0, 120) : '',
          ref,
        ]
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

    if (documents.length) {
      const prepared = documents.map((item) => {
        const buffer = Buffer.from(String(item.base64 || ''), 'base64');
        if (!buffer.length) throw new HttpError(422, 'empty_document', 'an attached document had no bytes');
        if (buffer.length > config.mediaMaxBytes) {
          throw new HttpError(413, 'document_too_large', `a document is larger than ${Math.round(config.mediaMaxBytes / 1024 / 1024)} MB`);
        }
        return { buffer, name: String(item.name || 'document'), mime: String(item.mime || '').toLowerCase() };
      });

      let attachment = prepared[0];
      if (prepared.length > 1) {
        const dir = mkdtempSync(join(tmpdir(), 'fax-merge-'));
        try {
          const inputs = prepared.map((item, index) => {
            const path = join(dir, `${index}.pdf`);
            // A picture is wrapped in a one-page PDF before the join: written
            // as-is, ghostscript cannot read it and the merge takes the cover
            // page down with it.
            const type = String(item.mime || '').toLowerCase();
            const extension = extname(item.name).toLowerCase();
            const picture = ['.jpg', '.jpeg', '.png'].includes(extension) || type === 'image/jpeg' || type === 'image/png';
            if (picture) {
              const pdf = imagePdf(item.buffer, type || (extension === '.png' ? 'image/png' : 'image/jpeg'), item.name);
              if (!pdf) {
                throw new HttpError(422, 'document_image_unreadable', `${item.name} could not be read as a fax page (an 8-bit JPEG or PNG works)`);
              }
              writeFileSync(path, pdf);
              return path;
            }
            writeFileSync(path, item.buffer);
            return path;
          });
          const merged = join(dir, 'merged.pdf');
          const result = merge(inputs, merged);
          if (!result.ok) {
            throw new HttpError(422, 'document_merge_failed', `the cover page and documents could not be combined: ${result.error}`);
          }
          attachment = { buffer: readFileSync(merged), name: 'fax.pdf', mime: 'application/pdf' };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }

      const provided = attachment.name;
      const extension = acceptedExtension(provided)
        ? extname(provided).slice(1).toLowerCase()
        : EXT_FOR_TYPE[attachment.mime] || 'pdf';
      const name = mediaName('fax', extension);
      saveMedia(name, attachment.buffer);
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

    // Fastify has already read a JSON or form body off the socket before this
    // handler runs, so the raw stream below is finished. Forwarding that empty
    // stream while the request still carried its original Content-Length left
    // the workspace waiting for bytes that were never sent: its Send button sat
    // on a spinner and the gateway eventually answered 504. A body Fastify did
    // not parse — a multipart upload — is still streamed as it arrives.
    let body = null;
    if (request.body !== undefined && request.body !== null) {
      body = Buffer.isBuffer(request.body)
        ? request.body
        : typeof request.body === 'string'
          ? Buffer.from(request.body)
          : String(request.headers['content-type'] || '').includes('application/x-www-form-urlencoded')
            ? Buffer.from(new URLSearchParams(request.body).toString())
            : Buffer.from(JSON.stringify(request.body));
      headers['content-length'] = String(body.length);
      delete headers['transfer-encoding'];
    }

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
    if (body) proxied.end(body);
    else if (request.raw.readableEnded) proxied.end();
    else request.raw.pipe(proxied);
    return reply;
  };

  app.all(PREFIX, (request, reply) => reply.redirect(`${PREFIX}/`));
  app.all(`${PREFIX}/*`, proxy);
}

export default registerFaxlineProxy;
