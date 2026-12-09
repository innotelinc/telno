/**
 * The bundled iOS app calls this API from `capacitor://localhost`. Two things
 * have to hold: the preflight is answered for that origin only, and the
 * `SameSite=None` cookie it needs does not turn the API into a cross-site
 * write target.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-cors-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.APP_ORIGINS = 'capacitor://localhost';

const Fastify = (await import('fastify')).default;
const { registerCors } = await import('../src/plugins/cors.js');
const { cookieOptionsFor } = await import('../src/plugins/auth.js');

const APP = 'capacitor://localhost';

async function app() {
  const fastify = Fastify();
  registerCors(fastify);
  fastify.get('/api/ping', async () => ({ ok: true }));
  fastify.post('/api/ping', async () => ({ ok: true }));
  await fastify.ready();
  return fastify;
}

test('the preflight for the app origin is answered before any route', async (t) => {
  const fastify = await app();
  t.after(() => fastify.close());

  const res = await fastify.inject({
    method: 'OPTIONS',
    url: '/api/auth/login',
    headers: { origin: APP, 'access-control-request-method': 'POST' },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], APP);
  assert.equal(res.headers['access-control-allow-credentials'], 'true');
  assert.equal(res.headers.vary, 'Origin');
  assert.match(res.headers['access-control-allow-methods'], /POST/);
  assert.match(res.headers['access-control-allow-headers'], /content-type/);
});

test('the preflight for any other origin carries no CORS headers', async (t) => {
  const fastify = await app();
  t.after(() => fastify.close());

  const res = await fastify.inject({
    method: 'OPTIONS',
    url: '/api/auth/login',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  });
  assert.equal(res.statusCode, 204);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
});

test('a cross-site write with the cookie present is refused', async (t) => {
  const fastify = await app();
  t.after(() => fastify.close());

  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    const res = await fastify.inject({
      method,
      url: '/api/ping',
      headers: { origin: 'https://evil.example', cookie: 'telno_session=abc' },
    });
    assert.equal(res.statusCode, 403, `${method} must be refused`);
    assert.equal(res.json().error.code, 'forbidden');
  }
});

test('the app origin and the site itself may write', async (t) => {
  const fastify = await app();
  t.after(() => fastify.close());

  const fromApp = await fastify.inject({
    method: 'POST',
    url: '/api/ping',
    headers: { origin: APP, host: 'telno.services' },
  });
  assert.equal(fromApp.statusCode, 200);

  // The console's own pages: https in the browser, http by the time Fastify
  // sees it behind the proxy, which is why the host is what is compared.
  const sameSite = await fastify.inject({
    method: 'POST',
    url: '/api/ping',
    headers: { origin: 'https://telno.services', host: 'telno.services' },
  });
  assert.equal(sameSite.statusCode, 200);
});

test('a request with no Origin (curl, a device, an old browser) still works', async (t) => {
  const fastify = await app();
  t.after(() => fastify.close());

  const res = await fastify.inject({ method: 'POST', url: '/api/ping' });
  assert.equal(res.statusCode, 200);
});

test('the session cookie is SameSite=None for the app and Lax otherwise', () => {
  const forApp = cookieOptionsFor({ headers: { origin: APP } });
  assert.equal(forApp.sameSite, 'none');
  assert.equal(forApp.secure, true, 'SameSite=None is refused on a non-Secure cookie');

  const forSite = cookieOptionsFor({ headers: { origin: 'https://telno.services' } });
  assert.equal(forSite.sameSite, 'lax');

  const forNothing = cookieOptionsFor({ headers: {} });
  assert.equal(forNothing.sameSite, 'lax');
});
