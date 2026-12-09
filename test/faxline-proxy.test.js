/**
 * The fax workspace is asked for the page at the path it is mounted at.
 *
 * Faxline is not a server that can be served from a console root: its page,
 * its css/js and its api all carry the `/faxline` base, and it answers 404
 * "Not found" for `/`. The proxy therefore has to hand the workspace the path
 * the browser asked for. It used to strip its own prefix, which asked the
 * workspace for `/` — that shipped, and a signed-in visit to the console's
 * Faxline link showed the workspace's 404 instead of the workspace.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-faxline-proxy-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.FAXLINE_TOKEN = 'test-faxline-token';

const Fastify = (await import('fastify')).default;
const { registerFaxlineProxy } = await import('../src/routes/faxline.js');

/** A stand-in for the workspace process: records what it was asked for. */
async function workspace() {
  const seen = [];
  const server = http.createServer((request, response) => {
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    // The reply waits for the body: a request whose Content-Length is never
    // filled stays open here, which is exactly the hang this file guards.
    request.on('end', () => {
      seen.push({
        url: request.url,
        method: request.method,
        token: request.headers['x-faxline-token'],
        prefix: request.headers['x-forwarded-prefix'],
        body: Buffer.concat(chunks).toString('utf8'),
      });
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      response.end('<p>workspace</p>');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, seen, url: `http://127.0.0.1:${server.address().port}` };
}

test('the workspace receives the path it is mounted at, not the console root', async (t) => {
  const upstream = await workspace();
  process.env.FAXLINE_URL = upstream.url;

  // A signed-in session is what the real app decorates onto the instance; the
  // proxy's job here is the path, so authentication passes and never redirects.
  const app = Fastify();
  app.decorate('authenticate', async () => ({ account: { email: 'operator@example.com' } }));
  await registerFaxlineProxy(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    await app.close();
    upstream.server.close();
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const paths = [
    '/faxline/',
    '/faxline/css/app.css',
    '/faxline/js/main.js',
    '/faxline/api/bootstrap?range=30',
  ];

  for (const path of paths) {
    const response = await fetch(`${base}${path}`);
    assert.equal(response.status, 200, `${path} did not reach the workspace`);
  }

  // Exactly what was asked for, prefix and query included: the workspace's own
  // static handler and its `/api/` router both key off that path. A stripped
  // prefix turns `/faxline/css/app.css` into `/css/app.css` (404) and
  // `/faxline/api/bootstrap` into the page itself, which is what made the
  // workspace report "cannot start" instead of loading.
  assert.deepEqual(
    upstream.seen.map((entry) => entry.url),
    paths,
  );

  // The shared secret and the prefix hint travel with every request.
  for (const entry of upstream.seen) {
    assert.equal(entry.token, 'test-faxline-token');
    assert.equal(entry.prefix, '/faxline');
  }
});

test('a POST reaches the workspace with the body it was sent', async (t) => {
  const upstream = await workspace();
  process.env.FAXLINE_URL = upstream.url;

  const app = Fastify();
  app.decorate('authenticate', async () => ({ account: { email: 'operator@example.com' } }));
  await registerFaxlineProxy(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    // A body the proxy dropped leaves the upstream request open; without this
    // the failed case would hang the suite instead of reporting the assertion.
    app.server.closeAllConnections?.();
    upstream.server.closeAllConnections?.();
    await app.close();
    upstream.server.close();
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const payload = { to: '+14132643964', subject: 'Resend to a corrected number', documentIds: [] };

  // Fastify parses JSON before the proxy runs, so the parsed body has to be
  // re-sent: the raw stream is already empty, and a request carrying its
  // original Content-Length with no bytes never completes upstream. That is
  // what made the workspace's Send spin until the gateway answered 504.
  let response;
  try {
    response = await fetch(`${base}/faxline/api/faxes`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4000),
    });
  } catch (error) {
    assert.fail(`the proxied POST never completed (${error.message}): its body was not forwarded`);
  }

  assert.equal(response.status, 200);
  const sent = upstream.seen.at(-1);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, '/faxline/api/faxes');
  assert.deepEqual(JSON.parse(sent.body), payload);
});

test('a multipart upload is streamed to the workspace instead of refused', async (t) => {
  const upstream = await workspace();
  process.env.FAXLINE_URL = upstream.url;

  const app = Fastify();
  app.decorate('authenticate', async () => ({ account: { email: 'operator@example.com' } }));
  await registerFaxlineProxy(app);
  await app.listen({ port: 0, host: '127.0.0.1' });
  t.after(async () => {
    app.server.closeAllConnections?.();
    upstream.server.closeAllConnections?.();
    await app.close();
    upstream.server.close();
  });

  const base = `http://127.0.0.1:${app.server.address().port}`;
  const boundary = '----telno-upload-boundary';
  // A document arrives as multipart, and Fastify used to answer it with 415
  // before the proxy saw it: the console showed "Something went wrong" as soon
  // as a PDF was attached. The proxy has to hand the bytes over untouched.
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="claim.pdf"\r\nContent-Type: application/pdf\r\n\r\n`,
      'latin1',
    ),
    Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n', 'latin1'),
    Buffer.from(`\r\n--${boundary}--\r\n`, 'latin1'),
  ]);

  let response;
  try {
    response = await fetch(`${base}/faxline/api/uploads`, {
      method: 'POST',
      headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
      body,
      signal: AbortSignal.timeout(4000),
    });
  } catch (error) {
    assert.fail(`the multipart upload never completed (${error.message}): its body was not forwarded`);
  }

  assert.equal(response.status, 200, 'the upload must not be refused before it reaches the workspace');
  const sent = upstream.seen.at(-1);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.url, '/faxline/api/uploads');
  assert.match(sent.body, /filename="claim\.pdf"/);
  assert.match(sent.body, /%PDF-1\.4/);
});
