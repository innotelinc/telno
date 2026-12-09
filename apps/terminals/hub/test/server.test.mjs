/**
 * The landing page as an HTTP service, end to end.
 *
 * The hub is started the way the launcher starts it, with the three consoles'
 * addresses pointed at small fake consoles on loopback. That covers what the unit
 * tests cannot: that it reads the consoles' addresses from their own configuration,
 * that each card links there, and that a missing console shows up as missing rather
 * than as an error page.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const hubDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(hubDir, '..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

/**
 * A console-shaped server: a cheap health route, a device report, and the three
 * things the hub's console proxy has to relay — an HTML page with root-absolute
 * references, its module, and a POST body.
 */
function fakeConsole(body) {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({
      url: req.url,
      method: req.method,
      authorization: req.headers.authorization ?? '',
      host: req.headers.host ?? '',
    });
    const reply = (payload, status = 200) => {
      const out = Buffer.from(JSON.stringify(payload));
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': out.length });
      res.end(out);
    };
    const text = (type, value) => {
      const out = Buffer.from(value);
      res.writeHead(200, { 'Content-Type': type, 'Content-Length': out.length, ETag: '"fake"' });
      res.end(out);
    };
    if (req.url.startsWith('/api/health')) return reply({ ok: true, at: new Date().toISOString() });
    if (req.url.startsWith('/api/state')) return reply(body);
    if (req.url.startsWith('/api/echo')) {
      let raw = '';
      req.on('data', (chunk) => (raw += chunk));
      return req.on('end', () => reply(raw ? JSON.parse(raw) : {}));
    }
    if (req.url === '/') {
      return text('text/html; charset=utf-8', '<!doctype html><html><head>'
        + '<link rel="stylesheet" href="/styles.css">'
        + '</head><body><a href="http://127.0.0.1:8900">All consoles</a>'
        + '<script type="module" src="/app.js"></script></body></html>');
    }
    if (req.url.startsWith('/app.js')) {
      return text('text/javascript; charset=utf-8', "const state = await (await fetch('/api/state')).json();\n");
    }
    if (req.url.startsWith('/styles.css')) return text('text/css; charset=utf-8', 'body{background:url(/x.png)}');
    res.writeHead(404).end();
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    port: server.address().port,
    seen,
    close: () => new Promise((done) => server.close(done)),
  })));
}

const pages = {
  t54w: {
    ok: true,
    device: { model: 'T54W' },
    lines: { active: [{}, {}], registered: 1 },
    provision: {
      path: '/provision/805e0c9d6c8d.cfg',
      url: 'http://127.0.0.1:8787/provision/805e0c9d6c8d.cfg',
      canFetch: true,
      lastFetch: { at: '2026-11-24T10:00:00.000Z', remote: '192.168.1.10' },
    },
  },
  ht802: { ok: true, state: { device: { reachable: true, model: 'HT802' }, ports: [{ registered: true }, { registered: true }] } },
  dp750: {
    ok: true,
    state: {
      device: { reachable: false, model: 'DP750' },
      accounts: [{ configured: true }],
      provisioning: {
        path: '/provision/c074ad390706.xml',
        url: 'http://127.0.0.1:8909/provision/c074ad390706.xml',
        canFetch: true,
        lastFetch: null,
      },
    },
  },
};

let consoles;
let hubServer;
let base;
let deadPort;

async function startHub({ ports, env = {} }) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: hubDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...env,
      HUB_HOST: '127.0.0.1',
      HUB_PORT: String(port),
      HUB_TIMEOUT_MS: '1500',
      PORT: String(ports.t54w),
      CONSOLE_PORT: String(ports.ht802),
      DP750_PORT: String(ports.dp750),
      ALLOWED_HOSTS: '',
      // No key and no credentials, so every started hub is unlinked no matter what
      // this machine's own hub/.env happens to contain. The estate signs in with a
      // username and password now, so blanking only the key would let a developer's
      // real link leak into the test.
      TELNO_URL: 'http://telno.service',
      TELNO_API_KEY: '',
      TELNO_USERNAME: '',
      TELNO_PASSWORD: '',
    },
  });

  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`${url}/api/health`);
      if (response.ok) return { url, port, child, log: () => log };
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  child.kill();
  throw new Error(`hub did not start:\n${log}`);
}

const stop = async (instance) => {
  if (!instance?.child || instance.child.exitCode !== null) return;
  instance.child.kill();
  await new Promise((resolve) => instance.child.once('exit', resolve));
};

before(async () => {
  consoles = {
    t54w: await fakeConsole(pages.t54w),
    ht802: await fakeConsole(pages.ht802),
    dp750: await fakeConsole(pages.dp750),
  };
  deadPort = await freePort();
  hubServer = await startHub({ ports: { t54w: consoles.t54w.port, ht802: consoles.ht802.port, dp750: consoles.dp750.port } });
  base = hubServer.url;
});

after(async () => {
  await stop(hubServer);
  // A filtered run (--test-name-pattern) skips `before`, so nothing may be assumed here.
  for (const console_ of Object.values(consoles ?? {})) await console_.close();
});

test('the page lists all three consoles behind one URL', async () => {
  const response = await fetch(`${base}/`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /Telno terminals/);
  assert.match(html, /\/ui\/console\.css/, 'the shared design system is used, not a copy');
  assert.match(html, /\/app\.js/);

  const sheet = await fetch(`${base}/ui/console.css`);
  assert.equal(sheet.status, 200);
  assert.match(sheet.headers.get('content-type'), /text\/css/);
});

test('status reports each console, its device and where to open it', async () => {
  const { ok, products } = await (await fetch(`${base}/api/status`)).json();
  assert.equal(ok, true);
  assert.equal(products.length, 3);

  const byKey = Object.fromEntries(products.map((product) => [product.key, product]));
  assert.deepEqual(Object.keys(byKey).sort(), ['dp750', 'ht802', 't54w']);

  assert.equal(byKey.t54w.up, true);
  assert.equal(byKey.t54w.detail, '1 of 2 lines registered');
  assert.equal(byKey.t54w.url, `http://127.0.0.1:${consoles.t54w.port}`);
  // Every console is served through the page: the edge is the only door, and it
  // asks Authentik for the session before any of this answers.
  assert.equal(byKey.t54w.hubPath, '/console/t54w/');

  // The card carries the fetch proof from each console, in that console's own shape:
  // a handset that has pulled its file, and a base that never has.
  assert.equal(byKey.t54w.provision.lastFetch.remote, '192.168.1.10');
  assert.equal(byKey.dp750.provision.path, '/provision/c074ad390706.xml');
  assert.equal(byKey.dp750.provision.lastFetch, null);

  assert.equal(byKey.ht802.deviceReachable, true);
  assert.equal(byKey.ht802.detail, '2 of 2 ports registered');

  // Up, but its device is not: the case the page exists to show.
  assert.equal(byKey.dp750.up, true);
  assert.equal(byKey.dp750.deviceReachable, false);
  assert.match(byKey.dp750.error, /device is not reachable/);
});

test('status says whether the estate is linked, and what each device looks like there', async () => {
  const { estate, products } = await (await fetch(`${base}/api/status`)).json();
  assert.equal(estate.configured, false);
  assert.equal(estate.url, 'http://telno.service');
  assert.match(estate.reason, /TELNO_USERNAME/);
  assert.deepEqual(products.map((product) => product.estate.state), ['unlinked', 'unlinked', 'unlinked']);
});

test('status carries how long each answer has held, and whether it keeps changing', async () => {
  const first = await (await fetch(`${base}/api/status`)).json();
  const before = first.products.find((product) => product.key === 't54w');
  assert.ok(before.since, 'a sample without a clock cannot show uptime');
  assert.equal(Number.isNaN(Date.parse(before.since)), false, 'since is a timestamp the browser can format');
  assert.equal(before.changes, 0, 'nothing has changed yet');
  assert.equal(before.flapping, false);

  await sleep(30);
  const second = await (await fetch(`${base}/api/status`)).json();
  const after = second.products.find((product) => product.key === 't54w');
  assert.equal(after.since, before.since, 'an unchanged console keeps its clock');
});

test('a console opens through this page with no password of its own', async () => {
  const page = await fetch(`${base}/console/t54w/`);
  assert.equal(page.status, 200, 'the console is published straight through the page');
  const html = await page.text();
  assert.match(html, /src="\/console\/t54w\/app\.js"/, 'the module is served under the console prefix');
  assert.match(html, /href="\/console\/t54w\/styles\.css"/);
  assert.match(html, /href="\/"/, "the console's loopback hub link points at this page");

  const js = await (await fetch(`${base}/console/t54w/app.js`)).text();
  assert.match(js, /fetch\('\/console\/t54w\/api\/state'\)/, 'API calls stay on this origin');

  const css = await (await fetch(`${base}/console/t54w/styles.css`)).text();
  assert.match(css, /url\(\/console\/t54w\/x\.png\)/);

  // A write reaches the console, with its own body, and without the edge's credentials.
  const echo = await fetch(`${base}/console/t54w/api/echo`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Basic c3RhbGU=' },
    body: '{"a":1}',
  });
  assert.deepEqual(await echo.json(), { a: 1 });
  const forwarded = consoles.t54w.seen.filter((entry) => entry.url.startsWith('/api/echo'));
  assert.equal(forwarded.at(-1).authorization, '', 'the console never sees the edge credential');
  assert.equal(forwarded.at(-1).host, `127.0.0.1:${consoles.t54w.port}`, "the console's own Host guard still passes");

  const { products } = await (await fetch(`${base}/api/status`)).json();
  assert.equal(products.find((product) => product.key === 't54w').hubPath, '/console/t54w/');

  assert.equal((await fetch(`${base}/console/nope/`)).status, 404);
});

test('a console that is not running is reported with the reason', async () => {
  const offline = await startHub({ ports: { t54w: consoles.t54w.port, ht802: consoles.ht802.port, dp750: deadPort } });
  try {
    const { products } = await (await fetch(`${offline.url}/api/status`)).json();
    const dp750 = products.find((product) => product.key === 'dp750');
    assert.equal(dp750.up, false);
    assert.match(dp750.error, /Nothing is listening/);
    assert.equal(products.filter((product) => product.up).length, 2, 'the other two are unaffected');
  } finally {
    await stop(offline);
  }
});

test('the console addresses come from the consoles, not from a table in the page', async () => {
  const { products } = await (await fetch(`${base}/api/status`)).json();
  for (const product of products) {
    assert.match(product.url, /^http:\/\/127\.0\.0\.1:\d+$/, `${product.key} must point at the port its own config names`);
  }
});

test('a foreign Host is rejected', async () => {
  const { status, body } = await new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: hubServer.port, path: '/api/status', method: 'GET', headers: { Host: 'attacker.example' } },
      (response) => {
        let text = '';
        response.on('data', (chunk) => (text += chunk));
        response.on('end', () => resolve({ status: response.statusCode, body: text }));
      }
    );
    request.on('error', reject);
    request.end();
  });

  assert.equal(status, 421);
  assert.equal(JSON.parse(body).error.code, 'host_rejected');
});

test('an unknown API route is JSON, and a path traversal is refused', async () => {
  const missing = await fetch(`${base}/api/nope`);
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).ok, false);

  const escaped = await fetch(`${base}/../package.json`);
  assert.notEqual(escaped.status, 200);
});
