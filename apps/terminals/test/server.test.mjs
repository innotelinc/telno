/**
 * The T54W console as an HTTP service.
 *
 * Started the way an operator starts it, with PHONE_* pointed at a fake handset, so
 * the tests drive the real router. The behaviour worth pinning is the guard around
 * dialling: the handset will refuse a call on an unregistered line with a bare
 * `ret: failed`, so the console has to check the line first and name it.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { fakePhone, testCertificate } from '../test-support/fake-phone.mjs';
import { leakedSecrets, unmaskedProvisionUrls } from '../shared/provisioning/audit.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const certificate = testCertificate();
const skip = certificate ? false : 'openssl is not available to mint a test certificate';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const freePort = async () => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

async function startConsole({ phonePort, accountsFile, token = '', publicUrl = '', stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 't54w-state-')) }) {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/index.mjs'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: String(port),
      PHONE_HOST: '127.0.0.1',
      PHONE_PORT: String(phonePort),
      PHONE_SCHEME: 'https',
      PHONE_USER: 'admin',
      PHONE_PASS: 'test-phone-pass',
      PHONE_FINGERPRINT: '',
      PHONE_TIMEOUT_MS: '5000',
      PROVISION_ACCOUNTS_FILE: accountsFile,
      PROVISION_TOKEN: token,
      PROVISION_PUBLIC_URL: publicUrl,
      // Each run records its fetches in a directory of its own: a record left by an
      // earlier run would make "nothing has fetched yet" false.
      TELNO_STATE_DIR: stateDir,
      SIP_REGISTRAR: '192.168.1.30',
      SIP_PORT: '5060',
      SIP_TRANSPORT: 'udp',
      LOCAL_TIME_ZONE: '-5',
      LOCAL_TIME_ZONE_NAME: 'United States-New York',
      TELNO_URL: '',
      TELNO_API_KEY: '',
      ALLOWED_HOSTS: '',
    },
  });

  let log = '';
  child.stdout.on('data', (chunk) => (log += chunk));
  child.stderr.on('data', (chunk) => (log += chunk));

  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i += 1) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) return { base, port, child, log: () => log, stateDir };
    } catch {
      /* not listening yet */
    }
    await sleep(100);
  }
  child.kill();
  throw new Error(`console did not start:\n${log}`);
}

const stop = async (instance) => {
  if (!instance?.child || instance.child.exitCode !== null) return;
  instance.child.kill();
  await new Promise((resolve) => instance.child.once('exit', resolve));
};

let handset;
let console_;
let accountsFile;

before(async () => {
  if (!certificate) return;
  handset = await fakePhone(certificate);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't54w-accounts-'));
  const accounts = path.join(dir, 'provisioning.json');
  fs.writeFileSync(accounts, JSON.stringify({
    device: { name: 'Front desk' },
    accounts: [
      { account: 1, extension: '7745057135', label: 'Denovo Credit Corp', password: 'sip-secret-one' },
      { account: 2, extension: '8579901777', label: 'US Agents Inc', password: 'sip-secret-two' },
    ],
  }));
  accountsFile = accounts;

  console_ = await startConsole({ phonePort: handset.port, accountsFile, token: 'expected-token' });
});

after(async () => {
  await stop(console_);
  if (handset) await handset.close();
});

/* ── assets and transport-level refusals ───────────────────────────────── */

test('serves the console page', { skip }, async () => {
  const response = await fetch(`${console_.base}/`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Telno T54W2026/);
});

test('a repeat fetch of an asset is a 304', { skip }, async () => {
  const first = await fetch(`${console_.base}/styles.css`);
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.equal((await fetch(`${console_.base}/styles.css`, { headers: { 'if-none-match': etag } })).status, 304);
});

test('the console serves the design system both products share', { skip }, async () => {
  const response = await fetch(`${console_.base}/ui/console.css`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/css/);
  // Byte-for-byte the one stylesheet: this is what stops the two consoles from
  // quietly becoming two design languages again.
  assert.equal(await response.text(), fs.readFileSync(path.join(root, 'shared', 'ui', 'console.css'), 'utf8'));
});

test('a static path cannot escape the web root', { skip }, async () => {
  const response = await fetch(`${console_.base}/../.env`);
  assert.notEqual(response.status, 200);
});

test('a foreign Host header is refused', { skip }, async () => {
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

/* ── state ─────────────────────────────────────────────────────────────── */

test('the state report describes the handset and its lines', { skip }, async () => {
  const state = await (await fetch(`${console_.base}/api/state`)).json();
  assert.equal(state.ok, true);
  assert.equal(state.device.model, 'T54W');
  assert.equal(state.lines.active.length, 2);
  assert.equal(state.lines.registered, 1);
  assert.equal(state.lines.failed, 1, 'the second line is failing to register');
});

test('registration status is taken from the handset vocabulary, not a boolean', { skip }, async () => {
  const state = await (await fetch(`${console_.base}/api/state`)).json();
  const [first, second] = state.lines.active;
  assert.equal(first.statusKey, 'registered');
  assert.equal(second.statusKey, 'failed');
  assert.equal(second.registered, false);
});

test('a plan line the handset has not fetched is reported as pending', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't54w-pending-'));
  const accounts = path.join(dir, 'provisioning.json');
  fs.writeFileSync(accounts, JSON.stringify({
    accounts: [{ account: 3, extension: '203', label: 'Store room', registrar: '192.168.1.30' }],
  }));
  const instance = await startConsole({ phonePort: handset.port, accountsFile: accounts });
  try {
    const state = await (await fetch(`${instance.base}/api/state`)).json();
    // The phone reports its own two lines; the third exists only in the plan.
    assert.equal(state.lines.active.length, 2);
    assert.deepEqual(state.lines.planned.map((line) => line.id), ['3']);
    const [line] = state.lines.planned;
    assert.equal(line.extension, '203');
    assert.equal(line.server, '192.168.1.30');
    assert.equal(line.pending, true);
    assert.equal(line.statusLabel, 'Pending fetch');
  } finally {
    await stop(instance);
  }
});

test('no password reaches the browser in the state report', { skip }, async () => {
  const body = await (await fetch(`${console_.base}/api/state`)).text();
  assert.ok(!body.includes('sip-secret-one'));
  assert.ok(!body.includes('test-phone-pass'));
});

test('the console state carries no provisioning token either', { skip }, async () => {
  // A URL a handset can reach, so the state has a token to remove in the first place.
  const instance = await startConsole({
    phonePort: handset.port,
    accountsFile,
    token: 'expected-token',
    publicUrl: 'http://127.0.0.1:8787',
  });
  try {
    const state = await (await fetch(`${instance.base}/api/state`)).json();

    // The hub masks what it republishes, but this is the console's own answer. It has
    // to be clean on its own, and it has to say that it was cleaned.
    assert.equal(state.provision.tokenRequired, true);
    assert.equal(state.provision.tokenRedacted, true);
    assert.match(state.provision.url, /\?t=<token>$/);
    assert.deepEqual(leakedSecrets(state, {
      'provisioning token': 'expected-token',
      'SIP password': 'sip-secret-one',
      'phone password': 'test-phone-pass',
    }), []);
    assert.deepEqual(unmaskedProvisionUrls(state), []);
  } finally {
    await stop(instance);
  }
});

test('health reports the console and its optional estate link', { skip }, async () => {
  const health = await (await fetch(`${console_.base}/api/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.telno.configured, false);
  assert.ok(Number.isFinite(health.uptimeSec));
});

/* ── dialling ──────────────────────────────────────────────────────────── */

const dial = (body) =>
  fetch(`${console_.base}/api/dial`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

test('a dial with no number is refused', { skip }, async () => {
  const response = await dial({ number: '' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'bad_request');
});

test('a number the handset cannot dial is refused before it is sent', { skip }, async () => {
  const before = handset.hits('/api/contacts/dial');
  const response = await dial({ number: 'call-me/maybe?x=1' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, 'bad_request');
  assert.equal(handset.hits('/api/contacts/dial'), before, 'the handset must not see it');
});

test('a line that does not exist is named', { skip }, async () => {
  const response = await dial({ number: '18005550100', account: '99' });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error.message, /no line 99/i);
});

test('an unused account slot is empty, not a line that is still registering', { skip }, async () => {
  // The handset reports 16 slots regardless, so slot 9 arrives with no extension
  // and no server. Calling that "still registering" would send an operator to
  // debug a registrar that this line was never pointed at.
  const response = await dial({ number: '18005550100', account: '9' });
  assert.equal(response.status, 400);
  const { error } = await response.json();
  assert.equal(error.code, 'bad_request');
  assert.match(error.message, /no SIP account configured/i);
  assert.ok(!/registering/i.test(error.message));
});

test('an unregistered line is refused by the console, with the reason', { skip }, async () => {
  // The handset itself answers a bare `ret: failed` here, so this guard is the only
  // thing that tells an operator which line cannot register and where it points.
  const before = handset.hits('/api/contacts/dial');
  const response = await dial({ number: '18005550100', account: '2' });

  assert.equal(response.status, 409);
  const { error } = await response.json();
  assert.equal(error.code, 'line_unavailable');
  assert.match(error.message, /US Agents Inc/);
  assert.match(error.message, /192\.168\.1\.30/);
  assert.equal(handset.hits('/api/contacts/dial'), before, 'nothing may be dialled');
});

test('a registered line is dialled through the handset contract', { skip }, async () => {
  const response = await dial({ number: '18005550100', account: '1', type: '1' });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.number, '18005550100');
  assert.equal(body.account, '1');

  const sent = handset.at('/api/contacts/dial');
  assert.equal(sent.query.num, '18005550100');
  assert.equal(sent.query.acc, '1');
  assert.equal(sent.query.token, 'TOKEN-9f2');
});

/* ── host actions ──────────────────────────────────────────────────────── */

test('a reboot needs explicit confirmation', { skip }, async () => {
  const response = await fetch(`${console_.base}/api/reboot`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 400);
  assert.equal(handset.hits('/api/system/reboot'), 0);
});

/* ── provisioning ──────────────────────────────────────────────────────── */

test('the provisioning file is token-gated', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/c074ad390706.cfg`);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, 'forbidden');
});

test('with the token, the handset gets a file that can register', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/c074ad390706.cfg?t=expected-token`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/plain/);

  const body = await response.text();
  assert.match(body, /^account\.1\.user_name = 7745057135$/m);
  assert.match(body, /^account\.1\.password = sip-secret-one$/m);
  assert.match(body, /^account\.1\.sip_server\.1\.address = 192\.168\.1\.30$/m);
  // The clock reaches the file the handset actually fetches. The template used to
  // carry the constant `+0`, so a phone in Massachusetts showed UTC until an
  // operator corrected it by hand; this route also has to pass the zone through,
  // which is exactly the step that was missed on the first try.
  assert.match(body, /^local_time\.time_zone = -5$/m);
  assert.match(body, /^local_time\.time_zone_name = United States-New York$/m);
  assert.doesNotMatch(body, /^local_time\.time_zone = \+0$/m);
});

test('a monitoring probe is served but is not a handset fetch', { skip }, async () => {
  // The health timer sends a handset user agent; only the marker separates it from
  // the phone, and without that the Last fetch row would always name this host.
  const before = await (await fetch(`${console_.base}/api/provisioning`)).json();
  const response = await fetch(`${console_.base}/provision/c074ad390706.cfg?t=expected-token`, {
    headers: { 'x-telno-probe': 'health' },
  });
  assert.equal(response.status, 200);
  const after = await (await fetch(`${console_.base}/api/provisioning`)).json();
  assert.deepEqual(after.lastFetch, before.lastFetch);
  assert.equal(after.lastFetch, null, 'nothing has fetched this file yet');
});

test('a handset fetch is recorded as the last fetch', { skip }, async () => {
  const response = await fetch(`${console_.base}/provision/c074ad390706.cfg?t=expected-token`, {
    headers: { 'user-agent': 'Yealink SIP-T54W 96.86.0.85' },
  });
  assert.equal(response.status, 200);
  const after = await (await fetch(`${console_.base}/api/provisioning`)).json();
  assert.equal(after.lastFetch.mac, 'C074AD390706');
  assert.ok(after.lastFetch.at, 'the fetch is stamped');
});

test('a console restart keeps the fetch it recorded', { skip }, async () => {
  // The record is the operator's evidence that the handset pulled its file. A
  // supervisor restart must not turn it back into "never".
  const recorded = (await (await fetch(`${console_.base}/api/provisioning`)).json()).lastFetch;
  const restarted = await startConsole({ phonePort: handset.port, accountsFile, token: 'expected-token', stateDir: console_.stateDir });
  try {
    const after = await (await fetch(`${restarted.base}/api/provisioning`)).json();
    assert.deepEqual(after.lastFetch, recorded);
  } finally {
    await stop(restarted);
  }
});

test('a provisioning path that is not a MAC is a 404', { skip }, async () => {
  assert.equal((await fetch(`${console_.base}/provision/whatever.cfg?t=expected-token`)).status, 404);
});

test('the preview masks passwords while the raw view does not', { skip }, async () => {
  const preview = await (await fetch(`${console_.base}/api/provisioning`)).text();
  assert.ok(!preview.includes('sip-secret-one'), 'the preview must never carry a password');

  const raw = await (await fetch(`${console_.base}/api/provisioning/raw`)).text();
  assert.ok(raw.includes('sip-secret-one'), 'the operator view is the real file');
});

test('the provisioning preview warns that a loopback URL cannot be fetched', { skip }, async () => {
  const preview = await (await fetch(`${console_.base}/api/provisioning`)).json();
  assert.ok(preview.warnings.some((w) => /loopback/i.test(w.text)), JSON.stringify(preview.warnings));
});

test('the page is not given the token, but can ask for the URL', { skip }, async () => {
  const preview = await (await fetch(`${console_.base}/api/provisioning`)).json();
  assert.equal(preview.tokenRedacted, true);
  assert.match(preview.url, /[?&]t=<token>$/);
  assert.ok(!preview.url.includes('expected-token'), 'the page must not receive the token');

  // The reveal exists only as a deliberate, confirmed POST.
  assert.equal((await fetch(`${console_.base}/api/provision/reveal`)).status, 404);
  assert.equal((await fetch(`${console_.base}/api/provision/reveal`, { method: 'POST', body: '{}' })).status, 400);

  const response = await fetch(`${console_.base}/api/provision/reveal`, {
    method: 'POST',
    body: JSON.stringify({ confirm: true }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const answer = await response.json();
  assert.equal(answer.expiresInSec, 30);
  assert.match(answer.url, /\?t=expected-token$/);

  // The string an operator is handed is the one the gate accepts; the probe header
  // keeps this check from becoming the handset's last fetch.
  const file = await fetch(answer.url, { headers: { 'x-telno-probe': 'health' } });
  assert.equal(file.status, 200);
});

test('an unknown endpoint is a JSON 404', { skip }, async () => {
  const response = await fetch(`${console_.base}/api/nope`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'not_found');
});

/* ── names and caller IDs ──────────────────────────────────────────────── */

// A console of its own, so an edit here does not change the plan the earlier
// provisioning tests read.
let editing;

async function editingConsole() {
  if (editing) return editing;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't54w-rename-'));
  const accounts = path.join(dir, 'provisioning.json');
  fs.writeFileSync(accounts, JSON.stringify({
    device: { name: 'Front desk' },
    accounts: [
      { account: 1, extension: '7745057135', label: 'Denovo Credit Corp', password: 'sip-secret-one' },
      { account: 2, extension: '8579901777', label: 'US Agents Inc', password: 'sip-secret-two' },
    ],
  }));
  const launch = await startConsole({ phonePort: handset.port, accountsFile: accounts });
  editing = { ...launch, accounts, close: () => stop(launch) };
  return editing;
}

test('a line is renamed in the plan, and the console does not claim the handset changed', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines/2`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'Lift line', displayName: 'Lift', extension: '8579901234' }),
  });
  assert.equal(response.status, 200);

  const body = await response.json();
  assert.equal(body.appliedToDevice, false, 'this firmware has no config-write route to claim');
  assert.match(body.note, /next fetch/i);

  const plan = JSON.parse(fs.readFileSync(instance.accounts, 'utf8'));
  const account = plan.accounts.find((entry) => Number(entry.account) === 2);
  assert.equal(account.label, 'Lift line');
  assert.equal(account.displayName, 'Lift');
  assert.equal(account.extension, '8579901234');
  // The password already on the handset is untouched by a rename.
  assert.equal(account.password, 'sip-secret-two');
});

test('a caller ID with a space or a quote never reaches the plan', { skip }, async () => {
  const instance = await editingConsole();
  const before = fs.readFileSync(instance.accounts, 'utf8');
  for (const extension of ['8579 901234', '8579"01234']) {
    const response = await fetch(`${instance.base}/api/lines/1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ label: 'Front desk', displayName: 'Front desk', extension }),
    });
    assert.equal(response.status, 400, `${extension} must be refused`);
  }
  assert.equal(fs.readFileSync(instance.accounts, 'utf8'), before);
});

test('a slot the handset does not have is a 404, not a new account', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines/17`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ extension: '7745057135' }),
  });
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, 'line');
});

test('a line is added to a free slot with its own SIP server', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'Overflow',
      displayName: 'Overflow',
      extension: '6465551212',
      registrar: '10.0.0.9',
      port: 5070,
      transport: 'tls',
      password: 'overflow-secret',
    }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.account, 3, 'the handset reports lines 1 and 2 in use');
  assert.equal(body.appliedToDevice, false, 'this firmware has no config-write route to claim');

  const plan = JSON.parse(fs.readFileSync(instance.accounts, 'utf8'));
  const entry = plan.accounts.find((candidate) => Number(candidate.account) === 3);
  assert.equal(entry.registrar, '10.0.0.9');
  assert.equal(entry.port, 5070);
  assert.equal(entry.transport, 'tls');
  assert.equal(entry.password, 'overflow-secret');

  const preview = await (await fetch(`${instance.base}/api/provisioning`)).json();
  assert.match(preview.preview, /^account\.3\.sip_server\.1\.address = 10\.0\.0\.9$/m);
  assert.match(preview.preview, /^account\.3\.sip_server\.1\.port = 5070$/m);
  assert.ok(!preview.preview.includes('overflow-secret'), 'the preview masks the new secret too');
});

test('a slot already in the plan is not added twice', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: 2, extension: '6465551213' }),
  });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).error.code, 'line_exists');
});

test('an added line refuses a server or port the file cannot carry', { skip }, async () => {
  const instance = await editingConsole();
  const before = fs.readFileSync(instance.accounts, 'utf8');
  for (const payload of [
    { extension: '6465551214', registrar: 'bad server' },
    { extension: '6465551214', port: 70000 },
    { extension: '6465551214', password: 'two\nlines' },
  ]) {
    const response = await fetch(`${instance.base}/api/lines`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(response.status, 400, `${JSON.stringify(payload)} must be refused`);
  }
  assert.equal(fs.readFileSync(instance.accounts, 'utf8'), before);
});

test('removing a line deletes it from the plan and disables the slot in the file', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines/2/remove`, { method: 'POST' });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.removedFromPlan, true);
  assert.equal(body.appliedToDevice, false);

  const plan = JSON.parse(fs.readFileSync(instance.accounts, 'utf8'));
  assert.ok(!plan.accounts.some((entry) => Number(entry.account) === 2), 'the entry is gone');
  assert.deepEqual(plan.disabledAccounts, [2], 'the slot is remembered as removed');

  const preview = await (await fetch(`${instance.base}/api/provisioning`)).json();
  assert.match(preview.preview, /^account\.2\.enable = 0$/m);
  assert.ok(!preview.preview.includes('sip-secret-two'), 'the password leaves with the line');
});

test('a removed line can be added again, which clears its disable', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/lines`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ account: 2, label: 'Lift line', extension: '8579901234', password: 'lift-secret' }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).account, 2);

  const plan = JSON.parse(fs.readFileSync(instance.accounts, 'utf8'));
  assert.ok(plan.accounts.some((entry) => Number(entry.account) === 2), 'the line is back in the plan');
  assert.ok(!plan.disabledAccounts, 'the disable marker is cleared with it');
});

test('asking the handset to fetch its configuration reports a refusal in its own words', { skip }, async () => {
  const instance = await editingConsole();
  const response = await fetch(`${instance.base}/api/provision/now`, { method: 'POST' });
  // The fake handset answers this route with `ret: failed`, like a firmware that
  // does not offer it: the console must not turn that into a success.
  assert.notEqual(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, false);
  assert.ok(body.error.message.length > 0);
});

test('the editing console is stopped again', { skip }, async () => {
  if (editing) await editing.close();
});
