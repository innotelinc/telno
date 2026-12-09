/**
 * The console as an HTTP service, end to end.
 *
 * The server is started the way an operator starts it — `node server/index.mjs` —
 * with its device settings pointed at a fake handset serving HTTPS. That covers the
 * wiring the unit tests cannot: routing, status codes, the Host check, the
 * provisioning file gate, and that a secret never survives the trip to the browser.
 *
 * Nothing here touches the real adapter or the real line plan: the device is fake
 * and the plan comes from a temporary file.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parameterMap } from '../server/provisioning.mjs';
import { leakedSecrets, unmaskedProvisionUrls } from '../../shared/provisioning/audit.mjs';

const ht802 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const certificate = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-console-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
      { stdio: 'ignore' }
    );
  } catch {
    return null;
  }
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) };
})();

const skip = certificate ? false : 'openssl is not available to mint a test certificate';

const freePort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

/** The values the fake handset reports, keyed by pvalue or symbolic name. */
const DEVICE_VALUES = {
  P67: 'C074AD390706',
  P45: '1.0.21.33',
  P68: '1.0.21.33',
  P121: '127.0.0.1',
  P199: ' 03:08:44 up 9 min',
  P30: 'pool.ntp.org',
  P64: 'EST5EDT',
  P146: 'ht802.local',
  // Port 2 holds a server in this fixture, so it is a live line for the rename guard.
  P747: '192.168.1.30',
  // Registration state: port 1 up, port 2 down — the estate's actual situation.
  P4921: '1',
  P4922: '2',
  'account.1.sip.user_id': '7745057135',
  'account.1.sip.subscriber.user_id': '7745057135',
  'account.1.sip.subscriber.name': 'Denovo Credit Corp',
  'account.1.sip.profile_id': '0',
  'account.1.enable': '1',
  'account.2.sip.user_id': '8579901777',
  'account.2.sip.subscriber.user_id': '8579901777',
  'account.2.sip.subscriber.name': 'US Agents Inc',
  'account.2.sip.profile_id': '1',
  'account.2.enable': '1',
  'profile.1.name': 'profile1',
  'profile.1.enable': '1',
  'profile.1.sip.server.1.address': '192.168.1.30',
  'profile.1.outbound_proxy.1.address': '192.168.1.30',
  'profile.1.voicemail.number': '*97',
  'profile.2.name': 'profile2',
  'profile.2.enable': '1',
  'profile.2.sip.server.1.address': '192.168.1.30',
  'profile.2.outbound_proxy.1.address': '192.168.1.30',
  'profile.2.voicemail.number': '',
};

/** A handset that keeps what it is told, so a write can be read back. */
async function fakeHandset(initial = DEVICE_VALUES, { delayMs = 0 } = {}) {
  const writes = [];
  const stored = {};
  // Every path the console asked for, so a test can prove a read happened without a
  // browser having asked for one.
  const calls = [];
  // A real unit's configuration pages take seconds each; `delayMs` is how a test
  // says "this box is slow", without depending on a real ATA.
  const handle = (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'https://127.0.0.1');
      calls.push(url.pathname);
      const form = new URLSearchParams(body);
      const reply = (payload) => {
        const out = Buffer.from(JSON.stringify(payload));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': out.length, 'Set-Cookie': 'session-identity=abc; path=/' });
        res.end(out);
      };

      if (url.pathname === '/cgi-bin/dologin') {
        return reply({ response: 'success', body: { sid: 'SID-TEST', role: 'admin' } });
      }
      if (url.pathname === '/cgi-bin/api.values.get') {
        const names = (form.get('request') ?? '').split(':').filter(Boolean);
        const found = {};
        for (const name of names) {
          if (name in stored) found[name] = stored[name];
          else if (name in initial) found[name] = initial[name];
        }
        return reply({ response: 'success', body: found });
      }
      if (url.pathname === '/cgi-bin/api.values.post') {
        const entry = Object.fromEntries(form.entries());
        delete entry.sid;
        writes.push(entry);
        Object.assign(stored, entry);
        return reply({ response: 'success', body: { status: 'right' } });
      }
      if (url.pathname === '/cgi-bin/api-get_device_status') {
        return reply({ response: 'success', body: { core: '1', subscription_open: '0' } });
      }
      if (url.pathname === '/cgi-bin/api-sys_operation') {
        return reply({ response: 'success', body: { status: 'right' } });
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"response":"error"}');
    });
  };

  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    if (delayMs) setTimeout(() => handle(req, res), delayMs);
    else handle(req, res);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    writes,
    stored,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Start the console exactly as an operator would, with its device faked. */
async function startConsole({ devicePort, linesFile, token = '', publicUrl = '', registrarPort = 1, timeoutMs = 8000, lan = null, deviceMac = '', stateWaitMs = null, warm = true, stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-state-')) }) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: ht802,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CONSOLE_HOST: '127.0.0.1',
      CONSOLE_PORT: String(port),
      DEVICE_HOST: '127.0.0.1',
      DEVICE_PORT: String(devicePort),
      DEVICE_SCHEME: 'https',
      DEVICE_USER: 'admin',
      DEVICE_PASS: 'test-device-pass',
      DEVICE_TIMEOUT_MS: String(timeoutMs),
      HT802_STATE_WAIT_MS: stateWaitMs ? String(stateWaitMs) : '',
      HT802_STATE_WARM: warm ? '1' : '0',
      // One state directory per console, so a restored state in one test cannot be
      // another test's handset.
      TELNO_STATE_DIR: stateDir,
      PROVISION_LINES_FILE: linesFile,
      PROVISION_TOKEN: token,
      PROVISION_PUBLIC_URL: publicUrl,
      // A LAN listener only where a test asks for one: the console's own .env may
      // configure one, and two consoles in this file cannot share its port.
      PROVISION_HOST: lan ? '127.0.0.1' : '',
      PROVISION_PORT: lan ? String(lan.port) : '',
      PROVISION_DEVICE_MAC: deviceMac,
      SIP_REGISTRAR: '127.0.0.1',
      SIP_PORT: String(registrarPort),
      TELNO_URL: '',
      ALLOWED_HOSTS: '',
    },
  });

  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`${base}/api/plan`, { headers: { accept: 'application/json' } });
      if (response.ok || response.status === 409) {
        return { base, child, log: () => log, port };
      }
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  child.kill();
  throw new Error(`console did not start:\n${log}`);
}

const stop = async (console_) => {
  if (!console_?.child || console_.child.exitCode !== null) return;
  console_.child.kill();
  await new Promise((resolve) => console_.child.once('exit', resolve));
};

/* ── the two consoles the suite runs against ───────────────────────────── */

let handset;
let good;
let bad;

before(async () => {
  if (!certificate) return;
  handset = await fakeHandset();

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-lines-'));
  const goodLines = path.join(dir, 'lines.json');
  fs.writeFileSync(goodLines, JSON.stringify({
    tenant: 'Denovo Credit Corp',
    lines: [
      { port: 1, label: 'Denovo Credit Corp', user: '7745057135', authId: '7745057135', password: 'test-secret-one', server: '192.168.1.30', proxy: '192.168.1.30', voicemail: '*97' },
      { port: 2, label: 'US Agents Inc', user: '8579901777', authId: '8579901777', password: 'test-secret-two', server: '192.168.1.30', proxy: '192.168.1.30', voicemail: '*97' },
    ],
  }));

  // A plan with a hole in it: no password on port 2, which must never be applied
  // and must never be served to the handset.
  const badLines = path.join(dir, 'lines-broken.json');
  fs.writeFileSync(badLines, JSON.stringify({
    tenant: 'Denovo Credit Corp',
    lines: [{ port: 1, label: 'Front desk', user: '7745057135', password: '', server: '192.168.1.30' }],
  }));

  good = await startConsole({ devicePort: handset.port, linesFile: goodLines, registrarPort: 1 });
  bad = await startConsole({ devicePort: handset.port, linesFile: badLines, token: 'expected-token', registrarPort: 1 });
});

after(async () => {
  await stop(good);
  await stop(bad);
  if (handset) await handset.close();
});

/* ── static assets ─────────────────────────────────────────────────────── */

test('serves the console page', { skip }, async () => {
  const response = await fetch(`${good.base}/`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/html/);
  assert.match(await response.text(), /Telno HT8022026/);
});

test('serves the console assets with their own content types', { skip }, async () => {
  assert.match((await fetch(`${good.base}/app.js`)).headers.get('content-type'), /javascript/);
  assert.match((await fetch(`${good.base}/styles.css`)).headers.get('content-type'), /text\/css/);
});

test('the console serves the design system both products share', { skip }, async () => {
  const response = await fetch(`${good.base}/ui/console.css`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/css/);
  // The same bytes the T54W console serves, from the one file both read.
  assert.equal(await response.text(), fs.readFileSync(path.join(ht802, '..', 'shared', 'ui', 'console.css'), 'utf8'));
});

test('a repeat fetch is answered 304 rather than re-sent', { skip }, async () => {
  const first = await fetch(`${good.base}/styles.css`);
  const etag = first.headers.get('etag');
  assert.ok(etag, 'the asset must carry an ETag');

  const second = await fetch(`${good.base}/styles.css`, { headers: { 'if-none-match': etag } });
  assert.equal(second.status, 304);
});

test('an unknown path is a 404, and cannot escape the web root', { skip }, async () => {
  assert.equal((await fetch(`${good.base}/nope.css`)).status, 404);
  // '..' is normalised by the URL parser, so this must not reach server/config.mjs.
  const escaped = await fetch(`${good.base}/../server/config.mjs`);
  assert.notEqual(escaped.status, 200);
});

test('a request for another Host name is refused', { skip }, async () => {
  // fetch() will not let a caller set Host, so this goes out raw: the point is the
  // request a rebound DNS name or a hostile Host header would produce.
  const { status, body } = await new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: good.port, path: '/api/plan', method: 'GET', headers: { Host: 'attacker.example' } },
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

/* ── state ─────────────────────────────────────────────────────────────── */

test('the state report describes the handset it actually talked to', { skip }, async () => {
  const { state } = await (await fetch(`${good.base}/api/state`)).json();
  assert.equal(state.device.reachable, true);
  assert.equal(state.device.mac, 'C074AD390706');
  assert.equal(state.device.firmware, '1.0.21.33');
});

test('the state carries the provisioning string a reset unit needs', { skip }, async () => {
  const { state } = await (await fetch(`${good.base}/api/state`)).json();
  assert.match(state.provisioning.path, /^\/provision\/[0-9a-f]{12}\.xml$/);
  // Strictly honest: this console has no LAN listener, so nothing off this machine
  // can fetch that path and the report says so rather than showing a dead URL.
  assert.equal(state.provisioning.canFetch, false);
});

test('each port resolves its server from the profile it points at', { skip }, async () => {
  const { state } = await (await fetch(`${good.base}/api/state`)).json();
  const [one, two] = state.ports;

  assert.equal(one.profile, 1);
  assert.equal(one.profileId, '0');
  assert.equal(one.server, '192.168.1.30');

  // Port 2 points at profile 2; its server must be read from profile 2, not profile 1.
  assert.equal(two.profile, 2);
  assert.equal(two.profileId, '1');
  assert.equal(two.server, '192.168.1.30');
});

test('registration state comes from the handset, not from a guess', { skip }, async () => {
  const { state } = await (await fetch(`${good.base}/api/state`)).json();
  assert.equal(state.ports[0].registered, true);
  assert.equal(state.ports[1].registered, false, 'P4922 = 2 means not registered');
});

test('no password appears in the state report', { skip }, async () => {
  const body = await (await fetch(`${good.base}/api/state`)).text();
  assert.ok(!body.includes('test-secret-one'));
  assert.ok(!body.includes('test-secret-two'));
  assert.ok(!body.includes('test-device-pass'));
});

test('an unreachable handset degrades to a report instead of an error', { skip }, async () => {
  const closed = await freePort();
  const offline = await startConsole({ devicePort: closed, linesFile: path.join(os.tmpdir(), 'unused-lines.json') });
  try {
    const response = await fetch(`${offline.base}/api/state`);
    assert.equal(response.status, 200, 'the console must still answer');
    const { state } = await response.json();
    assert.equal(state.device.reachable, false);
    assert.ok(state.device.error, 'and say why');
  } finally {
    await stop(offline);
  }
});

test('a slow page read is answered from the last state instead of timing out', { skip }, async () => {
  // The ATA's own pages take longer than the family page's 8 s budget on a cold
  // read, which made a healthy unit flap between "online" and "no answer". The
  // console must answer within its own patience, then serve the read it finished
  // in the background.
  const slow = await fakeHandset(DEVICE_VALUES, { delayMs: 250 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-slow-'));
  const lines = path.join(dir, 'lines.json');
  fs.writeFileSync(lines, JSON.stringify({ lines: [] }));
  // Warming off: this test is about what a console with nothing cached answers.
  const console_ = await startConsole({ devicePort: slow.port, linesFile: lines, stateWaitMs: 300, warm: false });
  try {
    const coldStarted = Date.now();
    const cold = await (await fetch(`${console_.base}/api/state`)).json();
    const coldMs = Date.now() - coldStarted;
    assert.ok(coldMs < 2500, `a cold poll must stay inside the page's patience (${coldMs} ms)`);
    assert.equal(cold.state.device.reachable, false);
    assert.match(cold.state.device.error, /still being read/);

    // Let the background read finish: the next poll is a real state, and fast.
    await sleep(3000);
    const warmStarted = Date.now();
    const warm = await (await fetch(`${console_.base}/api/state`)).json();
    assert.ok(Date.now() - warmStarted < 2000, 'a cached poll must not wait for the device');
    assert.equal(warm.state.device.reachable, true);
    assert.equal(warm.state.cached, true);
  } finally {
    await stop(console_);
    await slow.close();
  }
});

test('a console warms its page cache before the first poll', { skip }, async () => {
  // A restart used to make the first poll read "still being read", because the cold
  // read only began when someone asked. The console now starts that read itself, so
  // a restart is followed by a real state rather than a console that has nothing to
  // say yet — and no browser request is what paid for the read.
  const unit = await fakeHandset();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-warm-'));
  const lines = path.join(dir, 'lines.json');
  fs.writeFileSync(lines, JSON.stringify({ lines: [] }));
  const console_ = await startConsole({ devicePort: unit.port, linesFile: lines });
  try {
    // The last call of a full read: serving it means the console finished one on its
    // own, since nothing here has opened /api/state yet.
    for (let i = 0; i < 100 && !unit.calls.includes('/cgi-bin/api-get_device_status'); i += 1) await sleep(100);
    assert.ok(unit.calls.includes('/cgi-bin/api-get_device_status'), 'the console must read the unit at start-up');

    const started = Date.now();
    const body = await (await fetch(`${console_.base}/api/state`)).json();
    assert.ok(Date.now() - started < 2000, 'the first poll must not wait for the hardware');
    assert.equal(body.state.device.reachable, true);
    assert.doesNotMatch(String(body.state.device.error ?? ''), /still being read/);
  } finally {
    await stop(console_);
    await unit.close();
  }
});

test('a restart answers its first poll from the last state it read', { skip }, async () => {
  // Warming alone cannot cover the hub's first poll: the ATA's cold read is longer than
  // that poll's patience. So the state is written down, and a restarted console answers
  // from it while the fresh read is in flight.
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-kept-'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-restart-'));
  const lines = path.join(dir, 'lines.json');
  fs.writeFileSync(lines, JSON.stringify({ lines: [] }));

  const unit = await fakeHandset();
  const first = await startConsole({ devicePort: unit.port, linesFile: lines, stateDir });
  try {
    let body = null;
    for (let i = 0; i < 100; i += 1) {
      body = await (await fetch(`${first.base}/api/state`)).json();
      if (body.state.device.reachable) break;
      await sleep(100);
    }
    assert.equal(body.state.device.reachable, true, 'a read must land before the restart');
  } finally {
    await stop(first);
    await unit.close();
  }

  // This unit is slow, the way its real cold pages are. The restarted console must still
  // answer its first poll at once, from what it wrote down.
  const slow = await fakeHandset(DEVICE_VALUES, { delayMs: 500 });
  const second = await startConsole({ devicePort: slow.port, linesFile: lines, stateDir });
  try {
    const started = Date.now();
    const body = await (await fetch(`${second.base}/api/state`)).json();
    assert.ok(Date.now() - started < 1500, 'the first poll after a restart must not wait for the unit');
    assert.equal(body.state.device.reachable, true);
    assert.doesNotMatch(String(body.state.device.error ?? ''), /still being read/);
  } finally {
    await stop(second);
    await slow.close();
  }
});

/* ── plan and apply ────────────────────────────────────────────────────── */

test('health answers without touching the handset', { skip }, async () => {
  // The family landing page asks every console this every 10 s. It must not cost a
  // device read: the ATA allows one web session per administrator.
  const response = await fetch(`${good.base}/api/health`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(typeof body.uptimeSec, 'number');
});

test('the plan preview masks passwords and names each parameter', { skip }, async () => {
  const body = await (await fetch(`${good.base}/api/plan`)).text();
  assert.ok(!body.includes('test-secret-one'));
  assert.ok(!body.includes('test-secret-two'));

  const { plan, problems } = JSON.parse(body);
  assert.deepEqual(problems, []);
  assert.equal(plan.length, 2);
  assert.equal(plan[1].fields.find((f) => f.key === 'displayName').pvalue, 'P703');
});

test('applying the plan writes it to the device and reads it back', { skip }, async () => {
  const before = handset.writes.length;
  const response = await fetch(`${good.base}/api/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 200);

  const result = await response.json();
  assert.ok(result.written.includes('P401'), 'port 2 must be enabled');
  assert.ok(result.written.includes('P747'), 'port 2 must get its own server');
  assert.equal(result.observed.filter((o) => o.matches).length, result.observed.length);

  const sent = handset.writes.slice(before);
  assert.ok(sent.length >= 1, 'the device must have received the writes');
  const written = Object.assign({}, ...sent);
  assert.equal(written.P401, '1');
  assert.equal(written.P271, '1');
  assert.equal(written.P747, '192.168.1.30');
});

test('a plan with a hole in it is refused, and nothing is written', { skip }, async () => {
  const before = handset.writes.length;
  const response = await fetch(`${bad.base}/api/apply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'plan');
  assert.equal(handset.writes.length, before, 'nothing may reach the handset');
});

/* ── provisioning file ─────────────────────────────────────────────────── */

test('the handset can fetch its provisioning file', { skip }, async () => {
  const response = await fetch(`${good.base}/provision/c074ad390706.xml`);
  assert.equal(response.status, 200);
  const xml = await response.text();
  // The handset matches its own MAC case-insensitively, and the file normalises it.
  assert.match(xml, /<mac>C074AD390706<\/mac>/);
  assert.match(xml, /<P735>8579901777<\/P735>/);
});

test('a real ATA fetch is recorded, and a monitoring probe is not', { skip }, async () => {
  const before = (await (await fetch(`${good.base}/api/plan`)).json()).lastFetch;
  // The health timer asks for this file too; that request must not replace the unit's.
  await fetch(`${good.base}/provision/c074ad390706.xml`, { headers: { 'user-agent': 'curl/8.18.0' } });
  assert.deepEqual((await (await fetch(`${good.base}/api/plan`)).json()).lastFetch, before);

  const response = await fetch(`${good.base}/provision/c074ad390706.xml`, {
    headers: { 'user-agent': 'Grandstream Model HW HT802 V1.6A SW 1.0.21.4 DevId c074ad390706' },
  });
  assert.equal(response.status, 200);
  const recorded = (await (await fetch(`${good.base}/api/plan`)).json()).lastFetch;
  assert.equal(recorded.mac, 'C074AD390706');
  assert.ok(recorded.at, 'the fetch is stamped');
});

test('a provisioning file is addressed by MAC, so a name is rejected', { skip }, async () => {
  assert.equal((await fetch(`${good.base}/provision/not-a-mac.xml`)).status, 404);
});

test('an incomplete plan is never served to the handset', { skip }, async () => {
  // Token gating is exercised first: without it the request never reaches the plan.
  assert.equal((await fetch(`${bad.base}/provision/c074ad390706.xml`)).status, 401);

  const response = await fetch(`${bad.base}/provision/c074ad390706.xml?t=expected-token`);
  assert.equal(response.status, 409, 'a half-mapped plan must not half-configure a phone');
});

/* ── the LAN listener ──────────────────────────────────────────────────── */

/** A console with its provisioning socket opened, on a port of its own. */
async function lanConsole({ token = 'lan-token', deviceMac = '' } = {}) {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-lan-'));
  const linesFile = path.join(dir, 'lines.json');
  fs.writeFileSync(linesFile, JSON.stringify({
    tenant: 'Denovo Credit Corp',
    lines: [{ port: 1, label: 'Front desk', user: '7745057135', authId: '7745057135', password: 'test-secret-one', server: '192.168.1.30' }],
  }));
  const started = await startConsole({ devicePort: handset.port, linesFile, registrarPort: 1, token, lan: { port }, deviceMac });
  return { ...started, lanBase: `http://127.0.0.1:${port}` };
}

test('the LAN listener answers a handset path with the token, and refuses without it', { skip }, async () => {
  const instance = await lanConsole();
  try {
    const allowed = await fetch(`${instance.lanBase}/provision/c074ad390706.xml?t=lan-token`);
    assert.equal(allowed.status, 200);
    assert.match(await allowed.text(), /<P47>192\.168\.1\.30<\/P47>/);

    // Same file, no token: the socket is for the ATA, not for whoever else is on the LAN.
    assert.equal((await fetch(`${instance.lanBase}/provision/c074ad390706.xml`)).status, 401);

    // The token as a path segment, because an ATA appends `cfg<mac>.xml` to the
    // directory it is given and has nowhere to put a query string.
    const byPath = await fetch(`${instance.lanBase}/provision/t/lan-token/cfgc074ad390706.xml`);
    assert.equal(byPath.status, 200);
    assert.match(await byPath.text(), /<P47>192\.168\.1\.30<\/P47>/);
    assert.equal((await fetch(`${instance.lanBase}/provision/t/wrong-token/cfgc074ad390706.xml`)).status, 401);
  } finally {
    await stop(instance);
  }
});

test('the LAN listener serves provisioning and nothing else', { skip }, async () => {
  const instance = await lanConsole();
  try {
    // The console's API and pages stay on loopback: this socket answers one route.
    assert.equal((await fetch(`${instance.lanBase}/api/state?t=lan-token`)).status, 404);
    assert.equal((await fetch(`${instance.lanBase}/?t=lan-token`)).status, 404);
  } finally {
    await stop(instance);
  }
});

test('the console withholds its provisioning token from the pages it serves', { skip }, async () => {
  const instance = await lanConsole();
  try {
    const plan = await (await fetch(`${instance.base}/api/plan`)).json();
    const { state } = await (await fetch(`${instance.base}/api/state`)).json();

    assert.equal(plan.tokenRequired, true);
    assert.equal(plan.tokenRedacted, true);
    assert.match(plan.lanUrl, /\/provision\/t\/<token>\/[0-9a-f]{12}\.xml$/);

    // This console is opened through the published hub, so the same masked string is
    // what /api/state reports as well — masking at the source means a console page
    // opened directly cannot print the secret either.
    assert.equal(state.provisioning.url, plan.lanUrl);
    assert.equal(state.provisioning.tokenRedacted, true);
    assert.ok(!JSON.stringify({ plan, state }).includes('lan-token'));
    // The same audit the other two consoles run: secrets by value, and any
    // provisioning URL that still carries one.
    assert.deepEqual(leakedSecrets({ plan, state }, {
      'provisioning token': 'lan-token',
      'SIP password': 'test-secret-one',
      'device password': 'test-device-pass',
    }), []);
    assert.deepEqual(unmaskedProvisionUrls({ plan, state }), []);
  } finally {
    await stop(instance);
  }
});

test('the real provisioning URL is revealed only on a confirmed POST', { skip }, async () => {
  const instance = await lanConsole();
  try {
    // It is not a GET, so neither the page nor a prefetch can pull the token out.
    assert.equal((await fetch(`${instance.base}/api/provision/reveal`)).status, 404);
    assert.equal((await postJson(instance.base, '/api/provision/reveal', {})).status, 400);

    const response = await postJson(instance.base, '/api/provision/reveal', { confirm: true });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const body = await response.json();
    assert.match(body.url, /^http:\/\/127\.0\.0\.1:\d+\/provision\/t\/lan-token\/[0-9a-f]{12}\.xml$/);
    assert.equal(body.expiresInSec, 30);

    // The LAN socket answers provisioning files and nothing else, so a handset (or
    // anything else on that subnet) cannot call the reveal route.
    assert.equal((await fetch(`${instance.lanBase}/api/provision/reveal`, { method: 'POST' })).status, 404);

    // Every ordinary page still carries the masked string.
    assert.ok(!(await (await fetch(`${instance.base}/api/state`)).text()).includes('lan-token'));
  } finally {
    await stop(instance);
  }
});

test('apply writes the provisioning path through the config page when there is no values API', { skip }, async () => {
  const stored = { P237: '', P212: '0', P145: '1', P1414: '1' };
  const posts = [];
  const page = () => '<script>var model = "HT802";</script>\nC0:74:AD:39:07:06\n'
    + Object.entries(stored).map(([name, value]) => `<input name="${name}" value="${value}">`).join('')
    + '<input name="session_token" value="tok-1">';
  const legacy = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/cgi-bin/dologin') {
      const out = Buffer.from(JSON.stringify({ response: 'success', body: { sid: 'SID-TEST' } }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'session-identity=abc; path=/' });
      return res.end(out);
    }
    if (url.pathname === '/cgi-bin/config') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(page());
    }
    if (url.pathname === '/cgi-bin/config_a1' || url.pathname === '/cgi-bin/config_a2') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<input name="P35" value=""><input name="P47" value="">');
    }
    if (url.pathname === '/cgi-bin/update') {
      let body = '';
      req.on('data', (chunk) => (body += chunk));
      return req.on('end', () => {
        const form = new URLSearchParams(body);
        posts.push(form);
        for (const name of Object.keys(stored)) if (form.has(name)) stored[name] = form.get(name);
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end(page());
      });
    }
    res.writeHead(404);
    res.end('');
  });
  await new Promise((resolve) => legacy.listen(0, '127.0.0.1', resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-delivery-'));
  const file = path.join(dir, 'lines.json');
  fs.writeFileSync(file, JSON.stringify({ lines: [] }));
  const console_ = await startConsole({
    devicePort: legacy.address().port,
    linesFile: file,
    token: 'rotated-token',
    publicUrl: 'http://192.168.1.53:8898',
    registrarPort: 1,
  });
  try {
    // An empty plan is not an empty apply: the provisioning path is still maintained,
    // which is what makes a token rotation one click instead of a form post.
    const response = await postJson(console_.base, '/api/apply', {});
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));

    const sent = posts.at(-1);
    assert.equal(sent.get('P237'), '192.168.1.53:8898/provision/t/rotated-token');
    assert.equal(sent.get('P212'), '1');
    assert.equal(sent.get('P145'), '0');
    assert.equal(sent.get('P1414'), '0');
    assert.ok(!sent.toString().includes('secret'), 'no credential travels with the delivery write');

    assert.deepEqual(body.observed.map((entry) => entry.pvalue).sort(), ['P1414', 'P145', 'P212', 'P237']);
    assert.ok(body.observed.every((entry) => entry.matches), JSON.stringify(body.observed));
    assert.ok(body.written.includes('P237'));

    // This console has no LAN listener, so there is no URL to hand out — and no
    // token on any page after the write either way.
    const { state } = await (await fetch(`${console_.base}/api/state`)).json();
    assert.equal(state.provisioning.url, '');
    assert.ok(!JSON.stringify(state).includes('rotated-token'));
  } finally {
    await stop(console_);
    await new Promise((resolve) => legacy.close(resolve));
  }
});

test("a stock unit's cfg paths resolve to the same file", { skip }, async () => {
  const instance = await lanConsole({ deviceMac: 'c074ad390706' });
  try {
    const named = await fetch(`${instance.lanBase}/provision/cfgc074ad390706.xml?t=lan-token`);
    assert.equal(named.status, 200);
    assert.match(await named.text(), /<mac>C074AD390706<\/mac>/);

    // The generic fetch names no MAC: the console answers with this unit's own.
    const generic = await fetch(`${instance.lanBase}/provision/cfg.xml?t=lan-token`);
    assert.equal(generic.status, 200);
    assert.match(await generic.text(), /<mac>C074AD390706<\/mac>/);
  } finally {
    await stop(instance);
  }
});

test('the LAN listener is never opened without a token', { skip }, async () => {
  const instance = await lanConsole({ token: '' });
  try {
    // What the file carries is the line plan's passwords, so a socket with no token
    // is not opened at all: the connection is refused rather than answered.
    await assert.rejects(fetch(`${instance.lanBase}/provision/c074ad390706.xml`));
  } finally {
    await stop(instance);
  }
});

/* ── diagnostic ────────────────────────────────────────────────────────── */

test('the diagnostic rejects a port that does not exist', { skip }, async () => {
  const response = await fetch(`${good.base}/api/diagnose/registration`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port: 3 }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'port');
});

test('the diagnostic reports a silent registrar without failing the console', { skip }, async () => {
  const response = await fetch(`${good.base}/api/diagnose/registration`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ port: 2 }),
  });
  assert.equal(response.status, 200);

  const { result } = await response.json();
  assert.equal(result.username, '8579901777');
  assert.ok(['no_answer', 'answered', 'rejected'].includes(result.status), JSON.stringify(result));
  // Whatever it concluded, the secret must not come back with it.
  assert.ok(!JSON.stringify(result).includes('test-secret-two'));
});

test('an unknown API route is a 404 in JSON, not an HTML error page', { skip }, async () => {
  const response = await fetch(`${good.base}/api/nope`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'not_found');
});

/* ── names and caller IDs ──────────────────────────────────────────────── */

// A console of its own, with its own handset and plan, so a rename here cannot
// change what the earlier tests read back from the shared one.
let renaming;

async function renameConsole() {
  if (renaming) return renaming;
  const instance = await fakeHandset();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-rename-'));
  const lines = path.join(dir, 'lines.json');
  fs.writeFileSync(lines, JSON.stringify({
    tenant: 'Denovo Credit Corp',
    lines: [
      { port: 1, label: 'Denovo Credit Corp', user: '7745057135', authId: '7745057135', password: 'test-secret-one', server: '192.168.1.30' },
      { port: 2, label: 'US Agents Inc', user: '8579901777', authId: '8579901777', password: 'test-secret-two', server: '192.168.1.30' },
    ],
  }));
  const launch = await startConsole({ devicePort: instance.port, linesFile: lines, registrarPort: 1 });
  renaming = { ...launch, handset: instance, lines, close: () => stop(launch) };
  return renaming;
}

test('a live port needs confirmation, and its password is never written', { skip }, async () => {
  const instance = await renameConsole();
  const edit = { label: 'Lift line', displayName: 'Lift', userId: '8579901234' };
  const post = (body) => fetch(`${instance.base}/api/ports/2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Port 2 holds a server, so a blind write is refused and nothing reaches the unit.
  const before = instance.handset.writes.length;
  const refused = await post(edit);
  assert.equal(refused.status, 409);
  const refusal = await refused.json();
  assert.equal(refusal.error.code, 'confirm_live');
  assert.match(refusal.error.message, /in service/i);
  assert.equal(instance.handset.writes.length, before, 'the refusal must not touch the handset');

  const response = await post({ ...edit, confirmLivePort: true });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.deepEqual(body.failed, [], 'every field read back must match what was written');
  assert.equal(body.planUpdated, true);
  assert.deepEqual(body.untouched, ['sipPassword']);

  // The caller ID went to the port's own parameter, not just into a file, and the
  // authenticate ID followed it because the caller ID changed.
  const written = Object.assign({}, ...instance.handset.writes.slice(before));
  assert.equal(written.P735, '8579901234');
  assert.equal(written.P703, 'Lift');
  assert.equal(written.P736, '8579901234');
  assert.equal(written.P734, undefined, 'the SIP password must never be written');

  // A display-name edit leaves the authenticate ID alone, even though it is a live port.
  const beforeName = instance.handset.writes.length;
  const renamed = await post({ label: 'Lift line', displayName: 'Lift 2', userId: '8579901234', confirmLivePort: true });
  assert.equal(renamed.status, 200);
  const nameWrite = Object.assign({}, ...instance.handset.writes.slice(beforeName));
  assert.equal(nameWrite.P703, 'Lift 2');
  assert.equal(nameWrite.P736, undefined, 'an unchanged caller ID must not rewrite the auth ID');

  // And the plan on disk agrees, so a later apply cannot undo the edit.
  const plan = JSON.parse(fs.readFileSync(instance.lines, 'utf8'));
  const line = plan.lines.find((entry) => Number(entry.port) === 2);
  assert.equal(line.label, 'Lift line');
  assert.equal(line.user, '8579901234');
});

test('a caller ID with a space is refused before anything is written', { skip }, async () => {
  const instance = await renameConsole();
  const before = instance.handset.writes.length;
  const response = await fetch(`${instance.base}/api/ports/1`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: '7745 057135', displayName: 'Front desk' }),
  });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /space/i);
  assert.equal(instance.handset.writes.length, before, 'nothing may reach the handset');
});

test('a port that does not exist is named rather than guessed at', { skip }, async () => {
  const instance = await renameConsole();
  const response = await fetch(`${instance.base}/api/ports/3`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId: '7745057135' }),
  });
  assert.equal(response.status, 404);
  assert.match((await response.json()).error.message, /HT802 has 2 ports/);
});

test('the rename console and its handset both shut down', { skip }, async () => {
  if (!renaming) return;
  await renaming.close();
  // The fake handset is a listener of its own: closing only the console leaves
  // this file's process alive, and a suite that passes without exiting is a
  // suite CI cannot tell from a hang.
  await renaming.handset.close();
  renaming = null;
});

/* ── adding and removing a plan entry ──────────────────────────────────── */

const postJson = (base, pathname, body) => fetch(`${base}${pathname}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('adding a line writes the plan and leaves the handset untouched', { skip }, async () => {
  // A handset with no port account, so the server has somewhere real to place the line.
  const clean = await fakeHandset({ P67: 'C074AD390706', P89: 'HT802', P45: '1.0.21.33' });
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-add-'));
    const file = path.join(dir, 'lines.json');
    const console_ = await startConsole({ devicePort: clean.port, linesFile: file, registrarPort: 5060 });
    try {
      const writesBefore = clean.writes.length;
      const response = await postJson(console_.base, '/api/ports', {
        label: 'Front desk',
        userId: '7745057135',
        server: '192.168.1.30',
        proxy: '192.168.1.30',
        voicemail: '*97',
        password: 'added-secret',
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.port, 1);
      assert.equal(body.appliedToDevice, false);
      assert.equal(clean.writes.length, writesBefore, 'nothing is written to the handset');

      const plan = await (await fetch(`${console_.base}/api/plan`)).json();
      assert.equal(plan.plan.length, 1);
      assert.deepEqual(plan.disabled, []);
      assert.ok(!JSON.stringify(plan).includes('added-secret'));

      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(raw.lines[0].user, '7745057135');

      const applied = await (await postJson(console_.base, '/api/apply', {})).json();
      assert.ok(applied.written.includes('P35'));
      assert.equal(clean.stored.P35, '7745057135');
      assert.equal(clean.stored.P271, '1');
    } finally {
      await stop(console_);
    }
  } finally {
    await clean.close();
  }
});

test('adding a line works on a handset with no values API', { skip }, async () => {
  // The live HT802 build serves its settings on its own configuration pages only.
  // Identity has to come from that same page path, or the add is refused as though
  // the unit were unreadable before a port is ever considered.
  const pages = {
    '/cgi-bin/config': '<script>var model = "HT802";</script>\nC0:74:AD:39:07:06\n',
    '/cgi-bin/config_a1': '<input name="P35" value="15000"><input name="P47" value="192.168.1.113:5062">',
    '/cgi-bin/config_a2': '<input name="P735" value=""><input name="P747" value="">',
  };
  const legacy = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    const url = new URL(req.url, 'https://127.0.0.1');
    if (url.pathname === '/cgi-bin/dologin') {
      const out = Buffer.from(JSON.stringify({ response: 'success', body: { sid: 'SID-TEST' } }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'session-identity=abc; path=/' });
      return res.end(out);
    }
    if (pages[url.pathname]) {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(pages[url.pathname]);
    }
    // This build has no values API: the path is simply absent.
    res.writeHead(404);
    res.end('');
  });
  await new Promise((resolve) => legacy.listen(0, '127.0.0.1', resolve));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-legacy-add-'));
  const file = path.join(dir, 'lines.json');
  const console_ = await startConsole({ devicePort: legacy.address().port, linesFile: file, registrarPort: 5060 });
  try {
    const response = await postJson(console_.base, '/api/ports', {
      label: 'Back office',
      userId: '8579901777',
      server: '192.168.1.30',
      password: 'added-secret',
    });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.port, 2, 'port 1 holds the fax in this fixture, so the free port is 2');
    assert.equal(body.appliedToDevice, false);

    const plan = await (await fetch(`${console_.base}/api/plan`)).json();
    assert.deepEqual(plan.plan.map((line) => line.port), [2]);
  } finally {
    await stop(console_);
    await new Promise((resolve) => legacy.close(resolve));
  }
});

test('adding refuses a port the handset holds but the plan has never seen', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-used-'));
  const file = path.join(dir, 'lines.json');
  fs.writeFileSync(file, JSON.stringify({ lines: [{ port: 1, label: 'One', user: '7745057135', password: 'one-secret', server: '192.168.1.30' }] }));
  const console_ = await startConsole({ devicePort: handset.port, linesFile: file, registrarPort: 1 });
  try {
    const response = await postJson(console_.base, '/api/ports', {
      port: 2,
      label: 'Replacement',
      userId: '8579901999',
      server: '192.168.1.30',
      password: 'replacement-secret',
    });
    const body = await response.json();
    assert.equal(response.status, 409);
    assert.equal(body.error.code, 'line_in_use');
  } finally {
    await stop(console_);
  }
});

test('removing a port switches it off, writes no credential, and re-adding forgets it', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-remove-'));
  const file = path.join(dir, 'lines.json');
  fs.writeFileSync(file, JSON.stringify({
    lines: [
      { port: 1, label: 'One', user: '7745057135', authId: '7745057135', password: 'one-secret', server: '192.168.1.30' },
      { port: 2, label: 'Two', user: '8579901777', authId: '8579901777', password: 'two-secret', server: '192.168.1.30' },
    ],
  }));
  const console_ = await startConsole({ devicePort: handset.port, linesFile: file, registrarPort: 1 });
  try {
    const removed = await postJson(console_.base, '/api/ports/2/remove', {});
    const body = await removed.json();
    assert.equal(removed.status, 200);
    assert.equal(body.removedFromPlan, true);
    assert.equal(body.appliedToDevice, false);

    const plan = await (await fetch(`${console_.base}/api/plan`)).json();
    assert.deepEqual(plan.plan.map((line) => line.port), [1]);
    assert.deepEqual(plan.disabled, [2]);

    const enable = parameterMap(2).enable.pvalue;
    const applied = await (await postJson(console_.base, '/api/apply', {})).json();
    assert.ok(applied.written.includes(enable), 'the removed port is switched off');
    assert.ok(!applied.written.includes('P736'), 'the authenticate ID is not written');
    assert.ok(!applied.written.includes('P737'), 'the password is not written');
    assert.equal(handset.stored[enable], '0');

    const reAdded = await postJson(console_.base, '/api/ports', {
      port: 2,
      label: 'Two restored',
      userId: '8579901777',
      password: 'two-secret',
      server: '192.168.1.30',
    });
    assert.equal(reAdded.status, 200, 'a removed port can be put back without a second marker write');
    const after = await (await fetch(`${console_.base}/api/plan`)).json();
    assert.deepEqual(after.disabled, []);
    assert.equal(after.plan.length, 2);
  } finally {
    await stop(console_);
  }
});

test('a plan with only a removal applies instead of being called empty', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-only-remove-'));
  const file = path.join(dir, 'lines.json');
  fs.writeFileSync(file, JSON.stringify({
    lines: [{ port: 1, label: 'One', user: '7745057135', password: 'one-secret', server: '192.168.1.30' }],
  }));
  const console_ = await startConsole({ devicePort: handset.port, linesFile: file, registrarPort: 1 });
  try {
    await postJson(console_.base, '/api/ports/1/remove', {});
    const plan = await (await fetch(`${console_.base}/api/plan`)).json();
    assert.equal(plan.plan.length, 0);
    assert.deepEqual(plan.disabled, [1]);
    assert.deepEqual(plan.problems, []);

    const applied = await (await postJson(console_.base, '/api/apply', {})).json();
    assert.equal(applied.written.includes(parameterMap(1).enable.pvalue), true);
  } finally {
    await stop(console_);
  }
});

test('adding refuses when the handset cannot be read, rather than guessing a free port', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ht802-offline-add-'));
  const file = path.join(dir, 'lines.json');
  const offline = await startConsole({ devicePort: await freePort(), linesFile: file });
  try {
    const response = await postJson(offline.base, '/api/ports', {
      label: 'Nobody home',
      userId: '7745057135',
      server: '192.168.1.30',
      password: 'offline-secret',
    });
    assert.notEqual(response.status, 200, 'an unreadable handset is not an empty one');
    assert.equal(fs.existsSync(file), false, 'no plan is written');
  } finally {
    await stop(offline);
  }
});
