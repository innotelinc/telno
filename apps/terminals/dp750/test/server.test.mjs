/**
 * The DP750 console as an HTTP service, end to end.
 *
 * The console is started the way an operator starts it — `node server/index.mjs` —
 * with its device settings pointed at a fake base serving HTTPS. That covers the
 * wiring a unit test cannot: routing, status codes, the Host check, the
 * provisioning gate, and that an apply is reported from a read-back rather than
 * from what was sent.
 *
 * Nothing here touches the real base or the real account plan: the device is fake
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

import { leakedSecrets, unmaskedProvisionUrls } from '../../shared/provisioning/audit.mjs';

const dp750 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const certificate = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp750-console-'));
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

/** What the fake base reports before anything is written. */
const DEVICE_VALUES = {
  P67: 'C074AD390706',
  P89: 'DP750',
  P45: '1.0.21.33',
  P917: 'V1.0',
  P1397: 'SN0000001',
  P121: '127.0.0.1',
  P199: ' 03:08:44 up 9 min',
  P30: 'pool.ntp.org',
  P64: 'EST5EDT',
  P1395: 'Innotel',
  P4060: '201',
  P4090: '201',
  P4120: 'account-one-secret',
  P4180: 'Front desk',
  P47: '192.168.1.30',
  P48: '192.168.1.30',
  P4150: '0',
};

/** A base that keeps what it is told, so a write can be read back. */
async function fakeBase() {
  const writes = [];
  const operations = [];
  const stored = {};
  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'https://127.0.0.1');
      const form = new URLSearchParams(body);
      const reply = (payload) => {
        const out = Buffer.from(JSON.stringify(payload));
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Length': out.length,
          'Set-Cookie': 'session-identity=abc; path=/',
        });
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
          else if (name in DEVICE_VALUES) found[name] = DEVICE_VALUES[name];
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
        return reply({ response: 'success', body: { core: '1' } });
      }
      if (url.pathname === '/cgi-bin/api-sys_operation') {
        operations.push(form.get('request') ?? '');
        return reply({ response: 'success', body: { status: 'right' } });
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"response":"error"}');
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    writes,
    operations,
    stored,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** A plan on disk, in a temporary directory. */
function writePlan(accounts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp750-plan-'));
  const file = path.join(dir, 'accounts.json');
  fs.writeFileSync(file, JSON.stringify({ accounts }));
  return file;
}

async function startConsole({ devicePort, planFile, token = '', publicUrl = '', stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp750-state-')) }) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: dp750,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CONSOLE_HOST: '127.0.0.1',
      DP750_PORT: String(port),
      DEVICE_HOST: '127.0.0.1',
      DEVICE_PORT: String(devicePort),
      DEVICE_SCHEME: 'https',
      DEVICE_USER: 'admin',
      DEVICE_PASS: 'test-device-pass',
      DEVICE_TIMEOUT_MS: '8000',
      PROVISION_ACCOUNTS_FILE: planFile,
      PROVISION_TOKEN: token,
      DP750_PROVISION_PUBLIC_URL: publicUrl,
      // A fresh record per run, so "nothing has fetched yet" means that.
      TELNO_STATE_DIR: stateDir,
      SIP_REGISTRAR: '192.168.1.30',
      SIP_PORT: '5060',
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
      const response = await fetch(`${base}/api/plan`);
      if (response.ok || response.status === 409) return { base, child, port, log: () => log, stateDir };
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

const json = async (response) => ({ status: response.status, body: await response.json() });

/* ── the pair this suite runs against ──────────────────────────────────── */

const ACCOUNTS = [
  { account: 1, label: 'Front desk', user: '201', authId: '201', password: 'plan-secret-one', server: '192.168.1.30', proxy: '192.168.1.30' },
  { account: 2, label: 'Store room', user: '202', authId: '202', password: 'plan-secret-two', server: '192.168.1.30', proxy: '192.168.1.30' },
];

let device;
let console_;
let planFile;

before(async () => {
  if (skip) return;
  device = await fakeBase();
  planFile = writePlan(ACCOUNTS);
  console_ = await startConsole({ devicePort: device.port, planFile });
});

after(async () => {
  await stop(console_);
  await device?.close();
});

/* ── the console ───────────────────────────────────────────────────────── */

test('the state is read from the base and never carries a password', { skip }, async () => {
  const { body } = await json(await fetch(`${console_.base}/api/state`));
  assert.equal(body.ok, true);
  const state = body.state;

  // The audit every console runs on its own `/api/state`, not only the hub's card:
  // a page opened directly must not be the place a credential gets out.
  assert.deepEqual(leakedSecrets(state, {
    'SIP password': 'plan-secret-one',
    'base password': 'test-device-pass',
  }), []);
  assert.deepEqual(unmaskedProvisionUrls(state), []);

  assert.equal(state.device.mac, 'C074AD390706');
  assert.equal(state.device.model, 'DP750');
  assert.equal(state.device.firmware, '1.0.21.33');
  assert.equal(state.device.host, '127.0.0.1');

  const one = state.accounts.find((account) => account.account === 1);
  assert.equal(one.user, '201');
  assert.equal(one.server, '192.168.1.30');
  assert.equal(one.configured, true);
  assert.equal(one.passwordSet, true, 'the fact that a password is set is reported');

  const two = state.accounts.find((account) => account.account === 2);
  assert.equal(two.configured, false, 'account 2 is empty on this fake base');

  assert.ok(!JSON.stringify(state).includes('account-one-secret'), 'a password must not reach the browser');
  assert.ok(!JSON.stringify(state).includes('test-device-pass'));

  assert.equal(state.handsets.exposed, false);
  assert.ok(state.handsets.reason.length > 20, 'the console explains why there is no handset list');
});

test('health answers without touching the base', { skip }, async () => {
  // The landing page asks every console this every 10 s. If it read the device, the
  // status board itself would evict sessions on a base that allows one per admin.
  const before = device.writes.length;
  const { body } = await json(await fetch(`${console_.base}/api/health`));
  assert.equal(body.ok, true);
  assert.equal(typeof body.uptimeSec, 'number');
  assert.equal(device.writes.length, before);
});

test('the plan preview masks secrets and names each parameter', { skip }, async () => {
  const { body } = await json(await fetch(`${console_.base}/api/plan`));
  assert.equal(body.ok, true);
  assert.equal(body.plan.length, 2);
  const password = body.plan[0].fields.find((field) => field.key === 'password');
  assert.equal(password.value, '••••••');
  assert.equal(password.pvalue, 'P4120');
  assert.ok(!JSON.stringify(body).includes('plan-secret-one'));
  assert.deepEqual(body.accounts, [1, 2]);
});

test('applying the plan writes both accounts and reports the read-back', { skip }, async () => {
  const response = await fetch(`${console_.base}/api/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const { ok, written, observed, failed } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(ok, true);

  // Both families are written, at their own strides.
  for (const parameter of ['P47', 'P48', 'P4060', 'P4090', 'P4120', 'P4180', 'P747', 'P748', 'P4061', 'P4091', 'P4121', 'P4181']) {
    assert.ok(written.includes(parameter), `${parameter} must be written`);
  }
  assert.equal(failed.length, 0, 'every parameter read back as written');
  const user2 = observed.find((entry) => entry.parameter === 'P4061');
  assert.equal(user2.observed, '202');
  assert.equal(user2.matches, true);

  // The device kept it, not just the reply.
  assert.equal(device.stored.P4061, '202');
  assert.equal(device.stored.P747, '192.168.1.30');

  // And the state now shows the second account as configured.
  const { body } = await json(await fetch(`${console_.base}/api/state`));
  const two = body.state.accounts.find((account) => account.account === 2);
  assert.equal(two.user, '202');
  assert.equal(two.configured, true);
});

test('a probe is served but is not recorded as the base fetch', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/c074ad390706.xml`, {
    headers: { 'x-telno-probe': 'health' },
  });
  assert.equal(response.status, 200);
  const after = await (await fetch(`${console_.base}/api/plan`)).json();
  assert.equal(after.lastFetch, null, 'the health probe must not become the base fetch');
  assert.match(console_.log(), /\[provision\] C074AD390706 probe by/);
});

test('the base can fetch its provisioning file, addressed by MAC', { skip }, async () => {
  const before = await (await fetch(`${console_.base}/api/plan`)).json();
  assert.equal(before.lastFetch, null, 'nothing has fetched the file yet');

  // A base identifies itself; a bare HTTP client would be classed as a probe.
  const response = await fetch(`${console_.base}/provision/c074ad390706.xml`, {
    headers: { 'user-agent': 'Grandstream Model HW DP750 SW 1.0.21.33 DevId c074ad390706' },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /xml/);
  const xml = await response.text();
  assert.match(xml, /<mac>C074AD390706<\/mac>/);
  assert.match(xml, /<P4060>201<\/P4060>/);
  assert.ok(!xml.includes('plan-secret-one') === false, 'the base must receive its password');

  // A 200 is not proof on its own; the console has to record that the request
  // happened, both in the journal and in what the page reads back.
  const after = await (await fetch(`${console_.base}/api/plan`)).json();
  assert.equal(after.lastFetch.mac, 'C074AD390706');
  assert.ok(after.lastFetch.at, 'the fetch is stamped');
  assert.match(console_.log(), /\[provision\] C074AD390706 fetched by/);
});

test('a console restart keeps the fetch it recorded', { skip }, async () => {
  // The journal is what survives a deploy; this file is what survives the console
  // being restarted under the supervisor, and it must not read back as "never".
  const recorded = (await (await fetch(`${console_.base}/api/plan`)).json()).lastFetch;
  const restarted = await startConsole({ devicePort: device.port, planFile, token: 'expected-token', stateDir: console_.stateDir });
  try {
    const after = await (await fetch(`${restarted.base}/api/plan`)).json();
    assert.deepEqual(after.lastFetch, recorded);
  } finally {
    await stop(restarted);
  }
});

test('asking the base to fetch reports the file request, not the command', { skip }, async () => {
  const response = await fetch(`${console_.base}/api/provision/now`, { method: 'POST', body: '{}' });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.command, 'PROV');
  assert.equal(body.accepted, true, 'the base’s own answer is reported');
  assert.deepEqual(device.operations, ['PROV'], 'the base is asked, not told it happened');
  // This base accepts the command and never asks for the file, which is the case an
  // operator needs told apart from a real fetch.
  assert.equal(body.fetched, false);
  assert.ok(body.hint.length > 20, 'a miss explains what to check');
});

test('a stock base asking for cfg<mac>.xml gets the same file', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/cfgc074ad390706.xml`);
  assert.equal(response.status, 200);
  const xml = await response.text();
  assert.match(xml, /<mac>C074AD390706<\/mac>/);
  assert.match(xml, /<P4060>201<\/P4060>/);
});

test('a provisioning file is addressed by MAC, so a name is refused', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/not-a-mac.xml`);
  assert.equal(response.status, 404);
});

test('the console serves its own UI, and the shared design system with it', { skip }, async () => {
  const page = await fetch(`${console_.base}/`);
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.match(html, /Telno DP7502026/);
  assert.match(html, /\/ui\/console\.css/, 'the shared sheet must be linked');

  const sheet = await fetch(`${console_.base}/ui/console.css`);
  assert.equal(sheet.status, 200);
  assert.match(sheet.headers.get('content-type'), /text\/css/);
  assert.ok((await sheet.text()).includes('--accent'), 'the design tokens come through');

  const script = await fetch(`${console_.base}/app.js`);
  assert.equal(script.status, 200);
});

test('a foreign Host is rejected', { skip }, async () => {
  // fetch() will not let a caller set Host, so this goes out raw: the point is the
  // request a rebound DNS name or a hostile Host header would produce.
  const { status, body } = await new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port: console_.port, path: '/api/state', method: 'GET', headers: { Host: 'attacker.example' } },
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

test('an unknown API route is JSON, not an HTML error page', { skip }, async () => {
  const { status, body } = await json(await fetch(`${console_.base}/api/nope`));
  assert.equal(status, 404);
  assert.equal(body.ok, false);
});

test('an unreachable base is reported as state, not as an error page', { skip }, async () => {
  const offline = await startConsole({ devicePort: await freePort(), planFile: writePlan(ACCOUNTS) });
  try {
    const { status, body } = await json(await fetch(`${offline.base}/api/state`));
    assert.equal(status, 200);
    assert.equal(body.state.device.reachable, false);
    assert.match(body.state.device.error, /Cannot reach the base/);
    assert.deepEqual(body.state.accounts, []);
  } finally {
    await stop(offline);
  }
});

test('a plan with no password applies without touching the secret, and is not served', { skip }, async () => {
  // A hand-written plan may leave a password out, so the console must still be able to
  // correct everything else on the account without touching the secret.
  const planFile = writePlan([{ account: 1, user: '201', password: '', server: '192.168.1.30' }]);
  const partial = await startConsole({ devicePort: device.port, planFile });
  try {
    const secret = device.stored.P4120;
    const apply = await fetch(`${partial.base}/api/apply`, { method: 'POST', body: '{}' });
    const body = await apply.json();
    assert.equal(apply.status, 200);
    assert.ok(body.written.includes('P4180'), 'the name is written');
    assert.ok(!body.written.includes('P4120'), 'the password is left exactly as it was');
    assert.equal(device.stored.P4120, secret);

    const file = await fetch(`${partial.base}/provision/c074ad390706.xml`);
    assert.equal(file.status, 409, 'the base must never fetch a plan with no credential');
  } finally {
    await stop(partial);
  }
});

test('a plan with a missing server is refused outright', { skip }, async () => {
  const planFile = writePlan([{ account: 1, user: '201', password: 'x', server: '' }]);
  const broken = await startConsole({ devicePort: device.port, planFile });
  try {
    const before = device.writes.length;
    const apply = await fetch(`${broken.base}/api/apply`, { method: 'POST', body: '{}' });
    assert.equal(apply.status, 409);
    assert.equal(device.writes.length, before, 'nothing is written when the plan cannot be trusted');
  } finally {
    await stop(broken);
  }
});

test('a provisioning token gates the file', { skip }, async () => {
  const gated = await startConsole({ devicePort: device.port, planFile: writePlan(ACCOUNTS), token: 'let-me-in' });
  try {
    const refused = await fetch(`${gated.base}/provision/c074ad390706.xml`);
    assert.equal(refused.status, 401);

    const allowed = await fetch(`${gated.base}/provision/c074ad390706.xml?t=let-me-in`);
    assert.equal(allowed.status, 200);
  } finally {
    await stop(gated);
  }
});

test('the printed provisioning URL carries the token the gate asks for', { skip }, async () => {
  const gated = await startConsole({
    devicePort: device.port,
    planFile: writePlan(ACCOUNTS),
    token: 'let-me-in',
    publicUrl: 'http://192.168.1.53:8909',
  });
  try {
    // Masked wherever a page can see it: the old URL was unusable, not secret.
    const plan = await (await fetch(`${gated.base}/api/plan`)).json();
    assert.equal(plan.provisioning.tokenRedacted, true);
    assert.match(plan.provisioning.url, /\?t=<token>$/);
    assert.ok(!plan.provisioning.url.includes('let-me-in'));
    const stateText = await (await fetch(`${gated.base}/api/state`)).text();
    assert.ok(!stateText.includes('let-me-in'), 'state must never carry the token');

    // Real only through the confirmed POST.
    assert.equal((await fetch(`${gated.base}/api/provision/reveal`)).status, 404);
    assert.equal((await fetch(`${gated.base}/api/provision/reveal`, { method: 'POST', body: '{}' })).status, 400);
    const response = await fetch(`${gated.base}/api/provision/reveal`, {
      method: 'POST',
      body: JSON.stringify({ confirm: true }),
    });
    assert.equal(response.status, 200);
    const answer = await response.json();
    assert.equal(answer.expiresInSec, 30);
    assert.match(answer.url, /\?t=let-me-in$/);

    // The URL names the base's MAC and carries the token the gate asks for.
    const url = new URL(answer.url);
    assert.equal(url.pathname, '/provision/c074ad390706.xml');
    assert.equal(url.searchParams.get('t'), 'let-me-in');

    // ...and that path is one this console serves. The public host is a LAN address
    // another deployment may own, so ask this console for the same path instead of
    // whatever answers there; the probe header keeps the check from being recorded
    // as the base's own fetch.
    const file = await fetch(`${gated.base}${url.pathname}${url.search}`, {
      headers: { 'x-telno-probe': 'health' },
    });
    assert.equal(file.status, 200);
  } finally {
    await stop(gated);
  }
});

/* ── editing names and caller IDs ──────────────────────────────────────── */

const rename = (base, account, body) => fetch(`${base}/api/accounts/${account}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('a name and caller ID are written to the base and read back', { skip }, async () => {
  const response = await rename(console_.base, 2, { userId: '250', displayName: 'Reception' });
  const { ok, observed, failed, planUpdated } = await response.json();
  assert.equal(response.status, 200);
  assert.equal(ok, true);
  assert.equal(failed.length, 0, 'every field read back as written');

  const byParam = Object.fromEntries(observed.map((entry) => [entry.parameter, entry.observed]));
  assert.equal(byParam.P4061, '250', 'the caller ID lands on account 2’s own parameter');
  assert.equal(byParam.P4091, '250', 'the authenticate ID follows it');
  assert.equal(byParam.P4181, 'Reception');
  assert.equal(planUpdated, true, 'the plan file follows the base');

  assert.equal(device.stored.P4061, '250');
  assert.equal(device.stored.P4181, 'Reception');

  // The base now shows the new name, and so does the plan.
  const state = await (await fetch(`${console_.base}/api/state`)).json();
  const two = state.state.accounts.find((account) => account.account === 2);
  assert.equal(two.user, '250');
  assert.equal(two.displayName, 'Reception');

  const plan = await (await fetch(`${console_.base}/api/plan`)).json();
  const line = plan.plan.find((entry) => entry.account === 2);
  assert.equal(line.user, '250');
  assert.equal(line.label, 'Reception');
});

test('a caller ID with a space is refused, and nothing is written', { skip }, async () => {
  const before = device.writes.length;
  const response = await rename(console_.base, 1, { userId: 'not a number', displayName: 'X' });
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.ok, false);
  assert.match(body.error.message, /cannot contain spaces/);
  assert.equal(device.writes.length, before, 'a refused rename must not reach the base');
});

test('an empty caller ID is refused', { skip }, async () => {
  const response = await rename(console_.base, 1, { userId: '   ', displayName: 'Front desk' });
  assert.equal(response.status, 400);
});

test('an account this console cannot address is refused', { skip }, async () => {
  const response = await rename(console_.base, 3, { userId: '203' });
  assert.equal(response.status, 404);
});

/* ── starting a plan from the base ─────────────────────────────────────── */

const emptyPlanPath = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dp750-empty-plan-'));
  return path.join(dir, 'accounts.json');
};

test('a plan can be started from what the base holds', { skip }, async () => {
  const planFile = emptyPlanPath();
  const seeded = await startConsole({ devicePort: device.port, planFile });
  try {
    const before = await (await fetch(`${seeded.base}/api/plan`)).json();
    assert.equal(before.missing, true, 'there is no plan on disk yet');

    const response = await fetch(`${seeded.base}/api/plan/seed`, { method: 'POST', body: '{}' });
    const body = await response.json();
    assert.equal(response.status, 200);
    assert.equal(body.created, true);
    assert.equal(body.accounts, 2);
    // This base answers P4120 / P4121 in plain text, so nothing is left to type.
    assert.equal(body.passwordsCopied, 2);
    assert.deepEqual(body.needs, []);

    const after = await (await fetch(`${seeded.base}/api/plan`)).json();
    assert.equal(after.missing, false);
    assert.equal(after.plan.length, 2, 'both accounts the base holds are in the plan');

    assert.ok(!after.problems.some((problem) => /password/i.test(problem.message)), 'the plan needs no password typed in');

    // The file it wrote is a normal plan file, readable by the generator.
    const written = JSON.parse(fs.readFileSync(planFile, 'utf8'));
    assert.deepEqual(written.accounts.map((account) => account.user), [
      device.stored.P4060 ?? '201',
      device.stored.P4061 ?? '202',
    ]);
  } finally {
    await stop(seeded);
  }
});

test('seeding never silently overwrites a plan that exists', { skip }, async () => {
  const response = await fetch(`${console_.base}/api/plan/seed`, { method: 'POST', body: '{}' });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'plan_exists');
});

/* ── adding and removing a plan entry ──────────────────────────────────── */

const postJson = (base, pathname, body) => fetch(`${base}${pathname}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

test('adding an account writes the plan and leaves the base untouched', { skip }, async () => {
  const base = await fakeBase();
  try {
    const file = writePlan([ACCOUNTS[0]]);
    const console_ = await startConsole({ devicePort: base.port, planFile: file });
    try {
      const writesBefore = base.writes.length;
      const response = await postJson(console_.base, '/api/accounts', {
        userId: '202',
        label: 'Store room',
        server: '192.168.1.30',
        proxy: '192.168.1.30',
        password: 'added-secret',
      });
      const body = await response.json();
      assert.equal(response.status, 200);
      assert.equal(body.account, 2, 'the free slot is picked by the server');
      assert.equal(body.appliedToDevice, false, 'an add is a plan write');
      assert.equal(base.writes.length, writesBefore, 'nothing is written to the base');

      const plan = await (await fetch(`${console_.base}/api/plan`)).json();
      assert.equal(plan.plan.length, 2);
      assert.deepEqual(plan.disabled, []);
      assert.ok(!JSON.stringify(plan).includes('added-secret'), 'the password stays out of the preview');

      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.equal(raw.accounts.find((entry) => entry.account === 2).user, '202');

      // Apply is the write, and the base keeps what it was sent.
      const applied = await (await postJson(console_.base, '/api/apply', {})).json();
      assert.ok(applied.written.includes('P4061'));
      assert.equal(base.stored.P4061, '202');
    } finally {
      await stop(console_);
    }
  } finally {
    await base.close();
  }
});

test('adding refuses a slot the base holds but the plan has never seen', { skip }, async () => {
  const base = await fakeBase();
  try {
    const console_ = await startConsole({ devicePort: base.port, planFile: writePlan([ACCOUNTS[1]]) });
    try {
      const response = await postJson(console_.base, '/api/accounts', {
        account: 1,
        userId: '999',
        server: '192.168.1.30',
      });
      const body = await response.json();
      assert.equal(response.status, 409);
      assert.equal(body.error.code, 'line_in_use');
      assert.ok(!base.writes.some((entry) => 'P4060' in entry), 'the live account is not overwritten');
    } finally {
      await stop(console_);
    }
  } finally {
    await base.close();
  }
});

test('removing an account marks it and apply clears it on the base', { skip }, async () => {
  const base = await fakeBase();
  try {
    const file = writePlan(ACCOUNTS);
    const console_ = await startConsole({ devicePort: base.port, planFile: file });
    try {
      const removed = await postJson(console_.base, '/api/accounts/2/remove', {});
      const body = await removed.json();
      assert.equal(removed.status, 200);
      assert.equal(body.removedFromPlan, true);
      assert.equal(body.appliedToDevice, false);

      const plan = await (await fetch(`${console_.base}/api/plan`)).json();
      assert.deepEqual(plan.plan.map((line) => line.account), [1]);
      assert.deepEqual(plan.disabled, [2]);

      const applied = await (await postJson(console_.base, '/api/apply', {})).json();
      assert.equal(applied.failed.length, 0);
      for (const parameter of ['P4061', 'P4091', 'P4121', 'P4181', 'P747', 'P748']) {
        assert.ok(applied.written.includes(parameter), `${parameter} is cleared`);
        assert.equal(base.stored[parameter], '');
      }

      // Re-adding the slot forgets the marker; there is no second write to remember.
      const reAdded = await postJson(console_.base, '/api/accounts', {
        account: 2,
        userId: '202',
        label: 'Store room',
        server: '192.168.1.30',
        password: 'restored-secret',
      });
      assert.equal(reAdded.status, 200);
      const after = await (await fetch(`${console_.base}/api/plan`)).json();
      assert.deepEqual(after.disabled, []);
      assert.equal(after.plan.length, 2);
    } finally {
      await stop(console_);
    }
  } finally {
    await base.close();
  }
});

test('a plan with only a removal applies instead of being called empty', { skip }, async () => {
  const base = await fakeBase();
  try {
    const file = writePlan([ACCOUNTS[0]]);
    const console_ = await startConsole({ devicePort: base.port, planFile: file });
    try {
      await postJson(console_.base, '/api/accounts/1/remove', {});
      const plan = await (await fetch(`${console_.base}/api/plan`)).json();
      assert.equal(plan.plan.length, 0);
      assert.deepEqual(plan.disabled, [1]);
      assert.deepEqual(plan.problems, []);

      const applied = await (await postJson(console_.base, '/api/apply', {})).json();
      assert.equal(applied.written.includes('P4060'), true);
      assert.equal(base.stored.P4060, '');
    } finally {
      await stop(console_);
    }
  } finally {
    await base.close();
  }
});

test('adding refuses when the base cannot be read, rather than guessing a free slot', { skip }, async () => {
  const file = writePlan([ACCOUNTS[0]]);
  const offline = await startConsole({ devicePort: await freePort(), planFile: file });
  try {
    const response = await postJson(offline.base, '/api/accounts', {
      userId: '202',
      server: '192.168.1.30',
    });
    assert.notEqual(response.status, 200, 'an unreadable base is not an empty one');
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(raw.accounts.length, 1, 'the plan is not changed');
  } finally {
    await stop(offline);
  }
});
