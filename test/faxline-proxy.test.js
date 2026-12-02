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
    seen.push({
      url: request.url,
      token: request.headers['x-faxline-token'],
      prefix: request.headers['x-forwarded-prefix'],
    });
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<p>workspace</p>');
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
