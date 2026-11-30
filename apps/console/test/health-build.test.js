/**
 * What `/api/health` says is running.
 *
 * The two fields this file exists for are checked against their sources rather
 * than against a literal: `bundle` must be the entry file the built SPA names,
 * and `commit` must be `SOURCE_COMMIT` — the variable Coolify puts in the
 * running container — and `null` when nothing supplies it. The server is the
 * real entry point on a temp DATA_DIR, so `web/dist` is read the same way the
 * image reads it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const COMMIT = '936cb87d794bdc683e0470f4036883e9831c2992';

/** The entry bundle named by the built SPA, or null in a tree that has no build. */
function builtBundle() {
  try {
    const html = readFileSync(join(root, 'web', 'dist', 'index.html'), 'utf8');
    const match = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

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

/** Start the real server with a temp DATA_DIR; a null override removes that variable. */
async function startServer(overrides = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'ac-health-'));
  const port = await freePort();
  const env = {
    ...process.env,
    DATA_DIR: dataDir,
    PORT: String(port),
    HOST: '127.0.0.1',
    SESSION_SECRET: 'health-test-secret'
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null) delete env[key];
    else env[key] = value;
  }

  const child = spawn(process.execPath, [join(root, 'server', 'index.js')], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let log = '';
  child.stdout.on('data', (chunk) => { log += chunk; });
  child.stderr.on('data', (chunk) => { log += chunk; });

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      rmSync(dataDir, { recursive: true, force: true });
      throw new Error(`server exited ${child.exitCode}\n${log}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        return { child, dataDir, health: await res.json() };
      }
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  rmSync(dataDir, { recursive: true, force: true });
  throw new Error(`server did not answer within 20s\n${log}`);
}

async function stopServer(server) {
  const { child, dataDir } = server;
  if (child.exitCode === null) {
    const done = new Promise((resolve) => child.once('exit', resolve));
    child.kill('SIGTERM');
    await Promise.race([done, new Promise((resolve) => setTimeout(resolve, 5000))]);
  }
  rmSync(dataDir, { recursive: true, force: true });
}

test('health names the built entry bundle and the supplied commit', async () => {
  const server = await startServer({ SOURCE_COMMIT: COMMIT });
  try {
    assert.deepEqual(
      { ok: server.health.ok, needsSetup: server.health.needsSetup },
      { ok: true, needsSetup: true }
    );
    assert.equal(server.health.bundle, builtBundle());
    assert.equal(server.health.commit, COMMIT);
  } finally {
    await stopServer(server);
  }
});

test('health reports no commit when the platform supplies none', async () => {
  const server = await startServer({ SOURCE_COMMIT: null, GIT_COMMIT: null });
  try {
    assert.equal(server.health.commit, null);
    assert.equal(server.health.bundle, builtBundle());
  } finally {
    await stopServer(server);
  }
});
