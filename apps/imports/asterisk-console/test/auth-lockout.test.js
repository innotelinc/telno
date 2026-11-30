/**
 * The login throttle, as the code actually behaves.
 *
 * The point of this file is the status code: a locked address gets 429 with its
 * own message, never 401. So a 401 cannot be a lockout — it is the credential
 * check saying no. That distinction is the whole reason the throttle is tested
 * rather than read.
 *
 * The server is the real entry point (`node server/index.js`) on a temp DATA_DIR,
 * because the throttle lives in per-process memory and the login route reads its
 * limit from the settings table. Both facts are asserted below, not assumed.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(join(tmpdir(), 'ac-lockout-'));
// This process opens the same database the server child will, so a setting written
// here is what the running server reads on its next login.
process.env.DATA_DIR = dataDir;
const PASSWORD = 'lockout-test-password';
const LOCKED = /Too many attempts\. Try again in 15 minutes\./;

let server;
let base;

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer() {
  const port = await freePort();
  const child = spawn(process.execPath, [join(root, 'server', 'index.js')], {
    // TRUST_PROXY is cleared, not inherited: the assertion on the startup line below
    // is about the default mode, and a build or a shell that exports a deployment's
    // value (Coolify hands its build one) would otherwise fail it for the right
    // reason at the wrong time. An empty value is what the server treats as unset.
    env: { ...process.env, TRUST_PROXY: '', DATA_DIR: dataDir, PORT: String(port), HOST: '127.0.0.1', ADMIN_PASSWORD: PASSWORD },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}\n${log}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return { child, base: `http://127.0.0.1:${port}`, log: () => log };
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error(`server did not answer within 20s\n${log}`);
}

async function stopServer() {
  if (!server) return;
  const child = server.child;
  server = null;
  if (child.exitCode !== null) return;
  const done = new Promise((resolve) => child.once('exit', resolve));
  child.kill('SIGTERM');
  await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 5000))]);
}

async function login(username, password, forwardedFor) {
  const res = await fetch(`${base}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      // What openresty sends: the client address, appended to whatever the
      // client already put in the header.
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {})
    },
    body: JSON.stringify({ username, password })
  });
  return { status: res.status, body: await res.json(), cookie: res.headers.get('set-cookie') };
}

before(async () => {
  server = await startServer();
  base = server.base;
});

after(stopServer);

test('eight wrong passwords are 401, the ninth is a 429 lockout', async () => {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const res = await login('admin', `wrong-password-${attempt}`);
    assert.equal(res.status, 401, `attempt ${attempt} should still be a credential rejection`);
    assert.equal(res.body.error, 'Invalid username or password');
  }
  const locked = await login('admin', 'wrong-password-9');
  assert.equal(locked.status, 429);
  assert.match(locked.body.error, LOCKED);
});

test('the right password is also refused while locked, and still with 429 rather than 401', async () => {
  const res = await login('admin', PASSWORD);
  assert.equal(res.status, 429, 'the lock is checked before the password is verified');
  assert.match(res.body.error, LOCKED);
  assert.equal(res.cookie, null, 'no session is issued while locked');
});

test('the lock is per username, not per server: another name is answered normally', async () => {
  const other = await login('somebody-else', 'wrong-password');
  assert.equal(other.status, 401, 'a different name from the same address must not inherit the lock');
});

test('login_max_attempts is what decides the limit, not a constant', async () => {
  const { setSetting } = await import('../server/db.js');
  setSetting('login_max_attempts', '2');

  const first = await login('limited-user', 'wrong');
  const second = await login('limited-user', 'wrong');
  assert.deepEqual([first.status, second.status], [401, 401], 'two failures are still allowed');

  const third = await login('limited-user', 'wrong');
  assert.equal(third.status, 429, 'the third crosses the setting of 2');
  assert.match(third.body.error, LOCKED);

  setSetting('login_max_attempts', '8');
});

test('two clients behind one proxy are two buckets, not one shared bucket', async () => {
  // The console sees the proxy on loopback and the client only in the header, so
  // this is the shape a proxied deployment has.
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    await login('admin', 'wrong', '203.0.113.7');
  }
  const first = await login('admin', PASSWORD, '203.0.113.7');
  assert.equal(first.status, 429, 'the first client is locked');

  const second = await login('admin', PASSWORD, '203.0.113.9');
  assert.equal(second.status, 200, 'a different client behind the same proxy must still be able to sign in');
});

test('the startup log states the trust mode, and a failure names client and hop', async () => {
  await login('log-probe', 'wrong', '203.0.113.44');
  const log = server.log();
  assert.match(
    log,
    /\[auth\] client address trust: loopback, linklocal, uniquelocal/,
    'the resolved mode must be readable in the first lines of the log'
  );
  assert.match(
    log,
    /\[auth\] login failed for "log-probe" from 203\.0\.113\.44 via 127\.0\.0\.1/,
    'client and peer must both appear, so a proxied instance is visible as such'
  );
});

test('the audit entry carries the client and the hop, so the console shows them', async () => {
  const { getDb } = await import('../server/db.js');
  const latest = (actor) =>
    getDb()
      .prepare("SELECT * FROM audit_log WHERE action = 'login_failed' AND actor = ? ORDER BY id DESC LIMIT 1")
      .get(actor);

  await login('audited-user', 'wrong', '203.0.113.77');
  const proxied = latest('audited-user');
  assert.deepEqual(JSON.parse(proxied.detail), { client: '203.0.113.77', via: '127.0.0.1' });
  assert.equal(String(proxied.ip).replace(/^::ffff:/, ''), '203.0.113.77');

  await login('direct-user', 'wrong');
  const direct = latest('direct-user');
  assert.deepEqual(JSON.parse(direct.detail), { client: '127.0.0.1' }, 'no hop is invented when there is none');
});

test('a made-up X-Forwarded-For prefix does not buy a fresh bucket', async () => {
  // The rightmost address is the one the trusted proxy appended; everything to
  // its left came from the client and is ignored.
  const spoofed = await login('admin', PASSWORD, '198.51.100.99, 203.0.113.7');
  assert.equal(spoofed.status, 429, 'the spoofed prefix must not move the client to a new key');
});

test('the lock lives in memory: a restart forgets it', async () => {
  const before = await login('admin', PASSWORD);
  assert.equal(before.status, 429, 'still locked from the first test');

  await stopServer();
  const restarted = await startServer();
  server = restarted;
  base = restarted.base;

  const after = await login('admin', PASSWORD);
  assert.equal(after.status, 200, 'the same credentials are accepted once the process is new');
  assert.match(String(after.cookie), /ac_session=/);
});

test('login_max_attempts=0 switches the lock off rather than meaning 8', async () => {
  const { setSetting } = await import('../server/db.js');
  setSetting('login_max_attempts', '0');
  try {
    for (let attempt = 1; attempt <= 12; attempt += 1) {
      const res = await login('unlocked-user', `wrong-${attempt}`);
      assert.equal(res.status, 401, `attempt ${attempt} must stay a rejection, never a lock`);
    }
    const correct = await login('unlocked-user', 'not-a-real-account');
    assert.equal(correct.status, 401);
  } finally {
    setSetting('login_max_attempts', '8');
  }
});
