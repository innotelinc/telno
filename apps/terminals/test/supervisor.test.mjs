/**
 * The launcher's shutdown path, tested where a test can reach it.
 *
 * A Windows script cannot deliver a real Ctrl+C to another process: `kill` from
 * Git Bash cannot address a Windows PID, and Node's `process.kill` on Windows
 * terminates the target rather than raising a signal. So the launcher's SIGINT
 * handler is one line calling `stop()`, and `stop()` — the part that actually
 * has to work — is exercised here directly, and once end to end through the real
 * command via its `q` trigger.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { connect, createServer } from 'node:net';
import path from 'node:path';

import { supervise } from '../scripts/supervisor.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

/** A child process as far as the supervisor is concerned: streams, kill, exit. */
class FakeConsole extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.kills = [];
  }

  kill(signal) {
    this.kills.push(signal);
    return true;
  }

  say(text) {
    this.stdout.write(`${text}\n`);
  }

  complain(text) {
    this.stderr.write(`${text}\n`);
  }

  exit(code = null, signal = 'SIGTERM') {
    this.emit('exit', code, signal);
  }
}

const settle = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

function pairOf(options = {}) {
  const t54w = new FakeConsole();
  const ht802 = new FakeConsole();
  const notes = [];
  const pair = supervise({
    products: [{ label: 'T54W' }, { label: 'HT802' }],
    spawnChild: (product) => (product.label === 'T54W' ? t54w : ht802),
    note: (message) => notes.push(message),
    stopTimeoutMs: 40,
    ...options,
  });
  return { t54w, ht802, notes, pair };
}

test('a stop signals both consoles and resolves with the requested code', async () => {
  const { t54w, ht802, pair } = pairOf();

  pair.stop(0, 'Stopping both consoles…');
  assert.deepEqual(t54w.kills, ['SIGTERM'], 'the first console is asked to stop');
  assert.deepEqual(ht802.kills, ['SIGTERM'], 'so is the second');

  t54w.exit();
  ht802.exit();
  assert.equal(await pair.done, 0);
});

test('stopping twice does not signal a console twice', async () => {
  const { t54w, ht802, pair } = pairOf();

  pair.stop(0);
  pair.stop(0);
  assert.deepEqual(t54w.kills, ['SIGTERM']);
  assert.deepEqual(ht802.kills, ['SIGTERM']);

  t54w.exit();
  ht802.exit();
  assert.equal(await pair.done, 0);
});

test('a console dying takes the other one with it, and its code is reported', async () => {
  const { t54w, ht802, notes, pair } = pairOf();

  t54w.exit(3, null);
  assert.deepEqual(ht802.kills, ['SIGTERM'], 'the surviving console is stopped');
  assert.match(notes.at(-1), /T54W console stopped \(code 3\)/);

  ht802.exit();
  assert.equal(await pair.done, 3, 'the failure is what the operator sees');
});

test('a console exiting cleanly is a stop, not a failure', async () => {
  const { t54w, ht802, notes, pair } = pairOf();

  // Ctrl+C on Windows reaches the consoles directly as well as the launcher, so
  // a child can win the race and exit 0 before the launcher handles its own.
  t54w.exit(0, null);
  assert.match(notes.at(-1), /exited on its own/);
  assert.deepEqual(ht802.kills, ['SIGTERM']);

  ht802.exit(0, null);
  assert.equal(await pair.done, 0);
});

test('a port taken after the check is named in the reason', async () => {
  const { t54w, ht802, notes, pair } = pairOf();

  t54w.complain('Error: listen EADDRINUSE: address already in use 127.0.0.1:8787');
  await settle();
  t54w.exit(1, null);

  assert.match(notes.at(-1), /port is in use/, 'the operator is told what to look for');
  ht802.exit();
  assert.equal(await pair.done, 1);
});

test('a console that ignores SIGTERM is killed after the grace period', async () => {
  const { t54w, ht802, pair } = pairOf({ stopTimeoutMs: 40 });

  pair.stop(0);
  assert.deepEqual(t54w.kills, ['SIGTERM'], 'asked nicely first');
  await settle(80);
  assert.deepEqual(t54w.kills, ['SIGTERM', 'SIGKILL'], 'then forced');

  t54w.exit();
  ht802.exit();
  assert.equal(await pair.done, 0);
});

test('every stopped console is reported, not just the last', async () => {
  const { t54w, ht802, notes, pair } = pairOf();

  pair.stop(0, 'Stopping both consoles…');
  t54w.exit();
  ht802.exit();
  await pair.done;

  assert.equal(notes.filter((note) => /stopped/.test(note)).length, 2);
});

// --- the same path against real processes ---------------------------------

function freePort() {
  return new Promise((resolve, reject) => {
    const socket = createServer();
    socket.once('error', reject);
    socket.listen(0, '127.0.0.1', () => {
      const { port } = socket.address();
      socket.close(() => resolve(port));
    });
  });
}

async function fourFreePorts() {
  const ports = [await freePort()];
  while (ports.length < 4) {
    const next = await freePort();
    if (!ports.includes(next)) ports.push(next);
  }
  return ports;
}

/**
 * true when something answers on the port. Connecting rather than binding on
 * purpose: binding here would race the console we are waiting for and could be
 * the thing that makes it fail with EADDRINUSE.
 */
function listening(port) {
  return new Promise((resolve) => {
    const socket = connect({ port, host: '127.0.0.1' });
    const answer = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(1000, () => answer(false));
    socket.once('connect', () => answer(true));
    socket.once('error', () => answer(false));
  });
}

async function waitFor(check, what, ms = 20000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return;
    await settle(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const allListening = (ports) => async () => {
  for (const port of ports) if (!(await listening(port))) return false;
  return true;
};

/**
 * Each service reads its own name: HUB_PORT for the landing page, PORT for the
 * T54W, CONSOLE_PORT for the ATA, DP750_PORT for the base. Distinct names are what
 * let them share a process table and a launcher without landing on each other's
 * port.
 */
const portsEnv = (hubPort, t54wPort, ht802Port, dp750Port) => ({
  ...process.env,
  HUB_PORT: String(hubPort),
  PORT: String(t54wPort),
  CONSOLE_PORT: String(ht802Port),
  DP750_PORT: String(dp750Port),
});

test('a stop really ends every service process and frees their ports', { timeout: 30000 }, async () => {
  const [hubPort, t54wPort, ht802Port, dp750Port] = await fourFreePorts();

  const pair = supervise({
    products: [
      { label: 'HUB', cwd: path.join(ROOT, 'hub'), entry: path.join(ROOT, 'hub', 'server', 'index.mjs') },
      { label: 'T54W', cwd: ROOT, entry: path.join(ROOT, 'server', 'index.mjs') },
      { label: 'HT802', cwd: path.join(ROOT, 'ht802'), entry: path.join(ROOT, 'ht802', 'server', 'index.mjs') },
      { label: 'DP750', cwd: path.join(ROOT, 'dp750'), entry: path.join(ROOT, 'dp750', 'server', 'index.mjs') },
    ],
    spawnChild: (product) =>
      spawn(process.execPath, [product.entry], {
        cwd: product.cwd,
        // An exported value wins over the .env file, so this is safe on a machine
        // that already has these services configured on their usual ports.
        env: portsEnv(hubPort, t54wPort, ht802Port, dp750Port),
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
  });

  await waitFor(allListening([hubPort, t54wPort, ht802Port, dp750Port]), 'every service to listen');

  pair.stop(0, 'stopping');
  assert.equal(await pair.done, 0);
  assert.equal(await listening(hubPort), false, 'nothing answers on the hub port any more');
  assert.equal(await listening(t54wPort), false, 'nothing answers on the T54W port any more');
  assert.equal(await listening(ht802Port), false, 'nothing answers on the HT802 port any more');
  assert.equal(await listening(dp750Port), false, 'nothing answers on the DP750 port any more');
});

test('the launcher stops every service when told to quit', { timeout: 40000 }, async () => {
  const [hubPort, t54wPort, ht802Port, dp750Port] = await fourFreePorts();
  const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'start-all.mjs')], {
    cwd: ROOT,
    env: portsEnv(hubPort, t54wPort, ht802Port, dp750Port),
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));

  try {
    await waitFor(allListening([hubPort, t54wPort, ht802Port, dp750Port]), 'every service to listen', 30000);
    await waitFor(() => /All 4 services are up/.test(output), 'the launcher to report every service up', 10000);
    assert.match(output, /every console from one page/, 'the launcher must point at the landing page');

    // The same stop() the SIGINT handler calls, reached through a pipe — the only
    // way to ask a Windows process to shut down without a terminal.
    child.stdin.write('q\n');
    const [code] = await once(child, 'exit');

    assert.equal(code, 0, `the launcher should exit cleanly:\n${output}`);
    assert.equal(await listening(hubPort), false, 'no service was left answering on the hub port');
    assert.equal(await listening(t54wPort), false, 'no console was left answering on the T54W port');
    assert.equal(await listening(ht802Port), false, 'no console was left answering on the HT802 port');
    assert.equal(await listening(dp750Port), false, 'no console was left answering on the DP750 port');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
  }
});
