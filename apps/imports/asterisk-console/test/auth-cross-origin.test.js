/**
 * The bundled iOS app calls this API from `capacitor://localhost`, which is a
 * different origin from the console and cannot read its cookies. Three things
 * have to hold for that to work without loosening the browser's path:
 *
 *   - CORS answers the preflight for a named origin, and nothing else.
 *   - The cookie is `SameSite=None; Secure` for that origin, `Lax` otherwise.
 *   - The CSRF token travels in the signed session, so a client that cannot read
 *     the cookie can still prove it has the token.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearSessionCookies, createSession, csrfOk, readSession, setSessionCookies
} from '../server/auth.js';
import { corsFor, parseOrigins } from '../server/cors.js';

const fakeRes = () => {
  const headers = {};
  return {
    headers,
    statusCode: 200,
    ended: false,
    setHeader: (key, value) => { headers[String(key).toLowerCase()] = value; },
    status(code) { this.statusCode = code; return this; },
    end() { this.ended = true; return this; }
  };
};

test('APP_ORIGINS is trimmed and blanks are dropped', () => {
  assert.deepEqual(parseOrigins(' https://a.example , ,capacitor://localhost '), [
    'https://a.example', 'capacitor://localhost'
  ]);
  assert.deepEqual(parseOrigins(undefined), []);
});

test('a named origin gets the preflight answered, once', () => {
  const res = fakeRes();
  let passed = 0;
  corsFor(['capacitor://localhost'])(
    { method: 'OPTIONS', headers: { origin: 'capacitor://localhost' } },
    res,
    () => { passed += 1; }
  );
  assert.equal(res.statusCode, 204);
  assert.equal(res.ended, true);
  assert.equal(passed, 0, 'the preflight must not reach the routes');
  assert.equal(res.headers['access-control-allow-origin'], 'capacitor://localhost');
  assert.equal(res.headers['access-control-allow-credentials'], 'true');
  assert.equal(res.headers.vary, 'Origin');
  // Everything the client actually sends, uploads included.
  for (const header of ['x-csrf', 'x-name', 'x-filename', 'authorization', 'content-type']) {
    assert.match(res.headers['access-control-allow-headers'], new RegExp(header));
  }
});

test('an origin nobody named is not given CORS headers', () => {
  const res = fakeRes();
  let passed = 0;
  corsFor(['capacitor://localhost'])(
    { method: 'OPTIONS', headers: { origin: 'https://evil.example' } },
    res,
    () => { passed += 1; }
  );
  assert.equal(passed, 1);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
  assert.equal(res.headers['access-control-allow-credentials'], undefined);
  // The response still varies on Origin, so no cache can hand it the wrong answer.
  assert.equal(res.headers.vary, 'Origin');
});

test('same-origin traffic passes through untouched', () => {
  const res = fakeRes();
  let passed = 0;
  corsFor([])({ method: 'GET', headers: {} }, res, () => { passed += 1; });
  assert.equal(passed, 1);
  assert.equal(res.headers['access-control-allow-origin'], undefined);
});

test('the CSRF token travels inside the signed session', () => {
  const session = createSession({ id: 1, username: 'admin', role: 'admin' }, 'tok-123');
  assert.equal(readSession(session).csrf, 'tok-123');
});

test('a mutation is accepted with the session token and no readable cookie', () => {
  const session = createSession({ id: 1, username: 'admin' }, 'tok-123');
  const cookie = `ac_session=${session}`;

  assert.equal(csrfOk({ method: 'POST', headers: { cookie, 'x-csrf': 'tok-123' } }), true);
  assert.equal(csrfOk({ method: 'POST', headers: { cookie, 'x-csrf': 'wrong' } }), false);
  assert.equal(csrfOk({ method: 'POST', headers: { cookie } }), false);
  // A token with no session is not a token: nothing to compare it against.
  assert.equal(csrfOk({ method: 'POST', headers: { 'x-csrf': 'tok-123' } }), false);
});

test('a cross-site login needs SameSite=None; same-origin keeps Lax', () => {
  const crossSite = fakeRes();
  setSessionCookies(
    { headers: {}, crossSite: 'capacitor://localhost' },
    crossSite,
    { id: 1, username: 'admin' }
  );
  assert.match(crossSite.headers['set-cookie'][0], /SameSite=None; Secure/);
  assert.match(crossSite.headers['set-cookie'][1], /SameSite=None; Secure/);

  const sameOrigin = fakeRes();
  setSessionCookies({ headers: { 'x-forwarded-proto': 'https' } }, sameOrigin, { id: 1, username: 'admin' });
  assert.match(sameOrigin.headers['set-cookie'][0], /SameSite=Lax; Secure/);
});

test('clearing a cross-site session clears it with the same attributes', () => {
  const res = fakeRes();
  clearSessionCookies({ headers: {}, crossSite: 'capacitor://localhost' }, res);
  for (const cookie of res.headers['set-cookie']) {
    assert.match(cookie, /Max-Age=0/);
    assert.match(cookie, /SameSite=None; Secure/);
  }
});

test('setSessionCookies hands the token back for the response body', () => {
  const res = fakeRes();
  const token = setSessionCookies({ headers: {}, crossSite: 'capacitor://localhost' }, res, { id: 1, username: 'admin' });
  assert.ok(token && token.length >= 20);
  assert.match(String(res.headers['set-cookie'][1]), new RegExp(`ac_csrf=${token}`));
});
