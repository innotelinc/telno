/**
 * Behaviour of the handset transport, against a fake HT802.
 *
 * The real device serves HTTPS with a factory self-signed certificate, so the fake
 * one does the same: a throwaway certificate generated at test time. It is never
 * committed — a checked-in private key would be exactly what the credential guard
 * exists to catch.
 *
 * What is tested here is the behaviour the console depends on and that a syntax
 * cheque cannot see: one login per session however many callers race, reads
 * chunked because the handset caps request length, a stale session recovered once
 * rather than surfaced, and each failure arriving with the code the UI switches on.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { DeviceError, Ht802 } from '../server/device.mjs';

/* ── a throwaway certificate for the fake device ───────────────────────── */

const certificate = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-transport-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      [
        'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
        '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1',
      ],
      { stdio: 'ignore' }
    );
  } catch {
    return null;
  }
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
})();

const skip = certificate ? false : 'openssl is not available to mint a test certificate';

/* ── the fake device ───────────────────────────────────────────────────── */

const json = (res, status, body, headers = {}) => {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': payload.length,
    ...headers,
  });
  res.end(payload);
};

const LOGIN_OK = (res, sid = 'SID-1') =>
  json(res, 200, { response: 'success', body: { sid, role: 'admin' } }, {
    'Set-Cookie': ['session-identity=abc123; path=/', 'session-role=admin; path=/'],
  });

/**
 * A server that answers like the handset. Each route is a function of the parsed
 * request and how many times that route has been hit, so a retry is observable.
 */
async function fakeDevice(routes = {}) {
  const requests = [];
  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'https://127.0.0.1');
      const entry = {
        path: url.pathname,
        method: req.method,
        query: Object.fromEntries(url.searchParams),
        form: new URLSearchParams(body),
        raw: body,
        cookie: req.headers.cookie ?? '',
      };
      requests.push(entry);
      const hits = requests.filter((r) => r.path === entry.path).length;
      const route = routes[entry.path];
      if (!route) return json(res, 404, { response: 'error', body: 'not found' });
      const answer = route(entry, hits, res);
      if (answer && !res.writableEnded) json(res, answer.status ?? 200, answer.json ?? answer, answer.headers);
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    requests,
    hits: (path) => requests.filter((r) => r.path === path).length,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

const device = (registered, overrides = {}) =>
  new Ht802({
    host: '127.0.0.1',
    port: registered.port,
    user: 'admin',
    password: 'device-pass',
    ...overrides,
  });

const loginRoute = (req, hits, res) => LOGIN_OK(res);

/* ── session ───────────────────────────────────────────────────────────── */

test('a login yields the session id and the cookie pair', { skip }, async () => {
  const fake = await fakeDevice({ '/cgi-bin/dologin': loginRoute });
  try {
    const handset = device(fake);
    const session = await handset.login();
    assert.equal(session.sid, 'SID-1');
    assert.equal(session.cookies, 'session-identity=abc123; session-role=admin');

    const sent = fake.requests.at(-1);
    assert.equal(sent.method, 'POST');
    assert.equal(sent.form.get('username'), 'admin');
    assert.equal(sent.form.get('password'), 'device-pass');
  } finally {
    await fake.close();
  }
});

test('a refused login is an auth error, not a silent success', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': (req, hits, res) => json(res, 200, { response: 'error', body: { status: 'MSG_ADMIN_ERROR' } }),
  });
  try {
    await assert.rejects(
      () => device(fake).login(),
      (error) => error instanceof DeviceError && error.code === 'auth' && /rejected the login/i.test(error.message)
    );
  } finally {
    await fake.close();
  }
});

test('concurrent callers share one login instead of evicting each other', { skip }, async () => {
  // The handset keeps one web session per administrator: a second login evicts the
  // first, and the loser then reads empty values rather than an error.
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': () => ({ response: 'success', body: { P47: '192.168.1.30' } }),
  });
  try {
    const handset = device(fake);
    await Promise.all([handset.getValues(['P47']), handset.getValues(['P48']), handset.getValues(['P49'])]);
    assert.equal(fake.hits('/cgi-bin/dologin'), 1, 'three reads must share a single login');
  } finally {
    await fake.close();
  }
});

test('a stale session is renewed once and the call still succeeds', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': (req, hits, res) => LOGIN_OK(res, `SID-${hits}`),
    '/cgi-bin/api.values.get': (req, hits, res) =>
      hits === 1
        ? json(res, 200, { response: 'success', body: { status: 'session-expired' } })
        : json(res, 200, { response: 'success', body: { P47: '192.168.1.30' } }),
  });
  try {
    const handset = device(fake);
    const values = await handset.getValues(['P47']);
    assert.equal(values.P47, '192.168.1.30');
    assert.equal(fake.hits('/cgi-bin/dologin'), 2, 'the retry must re-authenticate exactly once');
    assert.equal(fake.hits('/cgi-bin/api.values.get'), 2);
  } finally {
    await fake.close();
  }
});

test('a session that never recovers is reported as a session fault', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': (req, hits, res) =>
      json(res, 200, { response: 'success', body: { status: 'session-expired' } }),
  });
  try {
    await assert.rejects(
      () => device(fake).getValues(['P47']),
      (error) => error.code === 'session' && error.status === 409
    );
    assert.equal(fake.hits('/cgi-bin/api.values.get'), 2, 'it retries once, then gives up');
  } finally {
    await fake.close();
  }
});

test('the session id rides in the body for a POST and in the query for a GET', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': () => ({ response: 'success', body: {} }),
    '/cgi-bin/api-get_device_status': () => ({ response: 'success', body: { core: '1' } }),
  });
  try {
    const handset = device(fake);
    await handset.getValues(['P47']);
    await handset.deviceStatus();

    const read = fake.requests.find((r) => r.path === '/cgi-bin/api.values.get');
    const status = fake.requests.find((r) => r.path === '/cgi-bin/api-get_device_status');
    assert.equal(read.form.get('sid'), 'SID-1');
    assert.equal(status.query.sid, 'SID-1');
    assert.match(read.cookie, /session-identity=abc123/);
  } finally {
    await fake.close();
  }
});

test('the certificate the handset actually presented is recorded', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': () => ({ response: 'success', body: { P47: '192.168.1.30' } }),
  });
  try {
    const handset = device(fake);
    await handset.getValues(['P47']);
    assert.ok(handset.certificate, 'the transport must observe the peer certificate');
    assert.match(handset.certificate.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.equal(handset.certificate.subject.CN, '127.0.0.1');
  } finally {
    await fake.close();
  }
});

/* ── parameters ────────────────────────────────────────────────────────── */

test('reads are chunked because the handset caps the request length', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': (req) => {
      const names = req.form.get('request').split(':');
      return { response: 'success', body: Object.fromEntries(names.map((n) => [n, `v-${n}`])) };
    },
  });
  try {
    const handset = device(fake);
    const names = Array.from({ length: 401 }, (_, i) => `P${i + 1}`);
    const values = await handset.getValues(names);

    assert.equal(fake.hits('/cgi-bin/api.values.get'), 2, '401 names must be two requests');
    const sizes = fake.requests
      .filter((r) => r.path === '/cgi-bin/api.values.get')
      .map((r) => r.form.get('request').split(':').length);
    assert.deepEqual(sizes, [400, 1]);
    assert.equal(Object.keys(values).length, 401);
    assert.equal(values.P401, 'v-P401');
  } finally {
    await fake.close();
  }
});

test('asking for nothing makes no request at all', { skip }, async () => {
  const fake = await fakeDevice({ '/cgi-bin/dologin': loginRoute });
  try {
    const handset = device(fake);
    assert.deepEqual(await handset.getValues([]), {});
    assert.deepEqual(await handset.getValues(undefined), {});
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});

test('writes post the parameters and report what was sent', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.post': () => ({ response: 'success', body: { status: 'right' } }),
  });
  try {
    const handset = device(fake);
    const result = await handset.setValues({ P47: '192.168.1.30', P48: '192.168.1.30' });

    assert.deepEqual(result.changed, ['P47', 'P48']);
    const sent = fake.requests.at(-1);
    assert.equal(sent.form.get('P47'), '192.168.1.30');
    assert.equal(sent.form.get('sid'), 'SID-1');
  } finally {
    await fake.close();
  }
});

test('undefined values are dropped rather than written as "undefined"', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.post': () => ({ response: 'success', body: { status: 'right' } }),
  });
  try {
    const handset = device(fake);
    await handset.setValues({ P47: '192.168.1.30', P48: undefined, P49: null });

    const sent = fake.requests.at(-1);
    assert.equal(sent.form.get('P48'), null);
    assert.equal(sent.form.get('P49'), null);
    assert.ok(!sent.raw.includes('undefined'));
    assert.ok(!sent.raw.includes('null'));
  } finally {
    await fake.close();
  }
});

test('a write with nothing to write is not sent', { skip }, async () => {
  const fake = await fakeDevice({ '/cgi-bin/dologin': loginRoute });
  try {
    const result = await device(fake).setValues({});
    assert.deepEqual(result.changed, []);
    assert.equal(fake.requests.length, 0);
  } finally {
    await fake.close();
  }
});

test('a write the handset refuses is an error, not a silent success', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.post': () => ({ response: 'success', body: { status: 'wrong-value' } }),
  });
  try {
    await assert.rejects(
      () => device(fake).setValues({ P47: 'nonsense' }),
      (error) => error.code === 'api' && /did not accept the change \(wrong-value\)/.test(error.message)
    );
  } finally {
    await fake.close();
  }
});

/* ── failure taxonomy ──────────────────────────────────────────────────── */

test('an error response carries the handset\'s own reason', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': () => ({ response: 'error', body: 'unknown-parameter' }),
  });
  try {
    await assert.rejects(
      () => device(fake).getValues(['P99999']),
      (error) => error.code === 'api' && error.detail === 'unknown-parameter'
    );
  } finally {
    await fake.close();
  }
});

test('an HTTP error is reported with its status', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.get': (req, hits, res) => json(res, 500, { response: 'success', body: {} }),
  });
  try {
    await assert.rejects(
      () => device(fake).getValues(['P47']),
      (error) => error.status === 500
    );
  } finally {
    await fake.close();
  }
});

test('an unreachable handset is reported as unreachable, not as a bad password', { skip }, async () => {
  const fake = await fakeDevice({ '/cgi-bin/dologin': loginRoute });
  const port = fake.port;
  await fake.close();

  await assert.rejects(
    () => device({ port }).login(),
    (error) => error.code === 'unreachable' && /Cannot reach the handset/.test(error.message)
  );
});

test('a handset that never answers times out with its own code', { skip }, async () => {
  const fake = await fakeDevice({ '/cgi-bin/dologin': () => null });
  try {
    await assert.rejects(
      () => device(fake, { timeoutMs: 250 }).login(),
      (error) => error.code === 'timeout'
    );
  } finally {
    await fake.close();
  }
});

test('a failed call does not wedge the queue', { skip }, async () => {
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/api.values.post': () => ({ response: 'success', body: { status: 'wrong-value' } }),
    '/cgi-bin/api.values.get': () => ({ response: 'success', body: { P47: '192.168.1.30' } }),
  });
  try {
    const handset = device(fake);
    await assert.rejects(() => handset.setValues({ P47: 'x' }));
    // A rejection must not leave the serialised chain pending forever.
    const values = await handset.getValues(['P47']);
    assert.equal(values.P47, '192.168.1.30');
  } finally {
    await fake.close();
  }
});

test('a call history the firmware does not implement is absent, not an error', { skip }, async () => {
  // This firmware answers 404 for callhistories; the console shows no Calls screen
  // rather than failing the whole overview.
  const fake = await fakeDevice({
    '/cgi-bin/dologin': loginRoute,
    '/cgi-bin/callhistories': (req, hits, res) => json(res, 404, { response: 'error' }),
  });
  try {
    assert.equal(await device(fake).callHistory(), null);
  } finally {
    await fake.close();
  }
});
