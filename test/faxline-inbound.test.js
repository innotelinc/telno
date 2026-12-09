/**
 * The console's end of the inbound half of the Faxline bridge.
 *
 * The switch receives a fax and the console records it; the workspace reads
 * these routes to put that same fax in its inbox. What matters is that the
 * document is the one on the row (not any file a caller names), that a receiver
 * gets a page a browser can show, and that this route can never reach an
 * outbound fax.
 *
 * `toPdf` is injected so the test can watch the conversion without libtiff on
 * the test machine: the image carries tiff2pdf, and what matters here is that
 * it is called once per page, not once per view.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-faxline-inbound-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.FAXLINE_TOKEN = 'test-faxline-token';

const Fastify = (await import('fastify')).default;
const { getDb, db_ } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { mediaName, saveMedia } = await import('../src/lib/media.js');
const { registerFaxlineProxy } = await import('../src/routes/faxline.js');

getDb();

const TOKEN = 'test-faxline-token';
const KEY = { 'x-faxline-token': TOKEN };
const TIFF = Buffer.from('II*\u0000console-received-page', 'latin1');
const PDF = Buffer.from('%PDF-1.4\nreceived page\n%%EOF\n', 'latin1');

async function app(t, overrides = {}) {
  const instance = Fastify();
  instance.decorate('authenticate', async () => ({ account: { email: 'operator@example.com' } }));
  instance.decorate('requireRole', () => async () => {});
  instance.setErrorHandler(errorHandler);
  await instance.register((fastify) =>
    registerFaxlineProxy(fastify, { transmit: async () => ({ ok: true }), ...overrides }),
  );
  t.after(() => instance.close());
  return instance;
}

let receivedCount = 0;

function receivedFax({ mime = 'image/tiff', bytes = TIFF, name = 'received.tif' } = {}) {
  const extension = mime === 'application/pdf' ? 'pdf' : 'tif';
  const attachment = mediaName('fax', extension);
  saveMedia(attachment, bytes);
  const id = `fax_received_test_${(receivedCount += 1)}`;
  db_.run(
    `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, document, attachment, attachment_name, at, error)
     VALUES (?, 'inbound', NULL, '4132642700', '+14132951201', 2, 'received', 'Inbound fax', '', ?, ?, ?, '2026-12-04T01:59:20.260Z', '')`,
    [id, '1796349535.46__+14132951201.tif', attachment, name],
  );
  return { id, attachment };
}

test('a caller without the console token reads no fax and no document', async (t) => {
  const { id } = receivedFax();
  const server = await app(t);

  for (const headers of [{}, { 'x-faxline-token': 'not-the-token' }]) {
    const list = await server.inject({ method: 'GET', url: '/api/faxline/inbound', headers });
    assert.equal(list.statusCode, 401);
    const document = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/document`, headers });
    assert.equal(document.statusCode, 401);
    const pdf = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/pdf`, headers });
    assert.equal(pdf.statusCode, 401);
  }
});

test('the workspace reads the console’s received faxes, newest first', async (t) => {
  const { id } = receivedFax();
  const server = await app(t);

  const res = await server.inject({ method: 'GET', url: '/api/faxline/inbound?limit=10', headers: KEY });
  assert.equal(res.statusCode, 200);
  const row = res.json().faxes.find((fax) => fax.id === id);
  assert.ok(row, 'the inbound fax is missing from the answer');
  assert.equal(row.from, '4132642700');
  assert.equal(row.to, '+14132951201');
  assert.equal(row.pages, 2);
  assert.equal(row.status, 'received');
  assert.equal(row.hasDocument, true);
  assert.equal(row.documentName, 'received.tif');
  assert.equal(row.documentMime, 'image/tiff');
  assert.equal(res.json().complete, true, 'a short page proves which faxes are gone');

  const times = res.json().faxes.map((fax) => fax.at);
  assert.deepEqual([...times].sort().reverse(), times, 'newest first is what lets the caller stop at a known row');
});

test('a received TIFF is converted to a PDF once and then served from the cache', async (t) => {
  const { id } = receivedFax();
  const calls = [];
  const server = await app(t, {
    toPdf: async (source, target) => {
      calls.push({ source, target });
      saveMedia(target.split('/').pop(), PDF);
      return { ok: true, error: '' };
    },
  });

  const first = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/pdf`, headers: KEY });
  assert.equal(first.statusCode, 200);
  assert.equal(first.headers['content-type'], 'application/pdf');
  assert.deepEqual(first.rawPayload, PDF);

  const second = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/pdf`, headers: KEY });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(second.rawPayload, PDF);
  assert.equal(calls.length, 1, 'a page is converted once, not once per view');
});

test('a PDF that is already on the row is served without conversion', async (t) => {
  const { id } = receivedFax({ mime: 'application/pdf', bytes: PDF, name: 'received.pdf' });
  const server = await app(t, {
    toPdf: async () => {
      throw new Error('a PDF must not be converted');
    },
  });

  const res = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/pdf`, headers: KEY });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.rawPayload, PDF);
});

test('a page that cannot be converted is reported, not served as a blank PDF', async (t) => {
  const { id } = receivedFax();
  const server = await app(t, {
    toPdf: async () => ({ ok: false, error: 'tiff2pdf: missing' }),
  });

  const res = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/pdf`, headers: KEY });
  assert.equal(res.statusCode, 422);
  assert.match(res.json().error.message, /could not be turned into a PDF/);
});

test('the original wire file is still available byte-for-byte', async (t) => {
  const { id } = receivedFax();
  const server = await app(t);

  const res = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/document`, headers: KEY });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/tiff');
  assert.deepEqual(res.rawPayload, TIFF);

  const missing = await server.inject({ method: 'GET', url: '/api/faxline/inbound/fax_nope/document', headers: KEY });
  assert.equal(missing.statusCode, 404);
});

test('a deleted fax is gone from both lists', async (t) => {
  const { id } = receivedFax();
  const server = await app(t);

  const removed = await server.inject({ method: 'DELETE', url: `/api/faxline/inbound/${id}`, headers: KEY });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().deleted, true);

  const listed = await server.inject({ method: 'GET', url: '/api/faxline/inbound?limit=50', headers: KEY });
  assert.ok(!listed.json().faxes.some((fax) => fax.id === id), 'the console must not still list it');
  const again = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${id}/document`, headers: KEY });
  assert.equal(again.statusCode, 404);
});

test('an outbound fax is not an inbound one, even with its id', async (t) => {
  const outbound = 'fax_outbound_test_1';
  db_.run(
    `INSERT INTO faxes (id, direction, from_e164, to_e164, pages, status, subject, body, at)
     VALUES (?, 'outbound', '+14132642700', '+17745057136', 1, 'sent', 'Outbound', '', '2026-12-04T01:34:22.625Z')`,
    [outbound],
  );
  const server = await app(t);

  const res = await server.inject({ method: 'GET', url: `/api/faxline/inbound/${outbound}/document`, headers: KEY });
  assert.equal(res.statusCode, 404);
  const removed = await server.inject({ method: 'DELETE', url: `/api/faxline/inbound/${outbound}`, headers: KEY });
  assert.equal(removed.statusCode, 404);
});
