/**
 * Supervision of a pair of console processes.
 *
 * This is the part of the launcher that matters — start both, notice when one
 * ends, and stop them as a single operation — kept free of terminal formatting,
 * signal wiring and config lookups. A Windows script cannot deliver a real
 * Ctrl+C to another process, so the shutdown path cannot be verified by poking
 * the launcher from outside: it has to be callable. `stop()` is exactly what the
 * launcher's SIGINT handler calls.
 */

import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

/** The real thing: one console per product, exactly as `npm start` runs it. */
export function defaultSpawn(product) {
  return spawn(process.execPath, [product.entry], {
    cwd: product.cwd,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * @param {object} options
 * @param {Array<{label: string}>} options.products
 * @param {(product: object) => import('node:child_process').ChildProcess} [options.spawnChild]
 * @param {(product: object, text: string, warn: boolean) => void} [options.onLine]
 * @param {(message: string) => void} [options.note] — launcher-level messages, unprefixed
 * @param {number} [options.stopTimeoutMs] — how long a console gets to honour SIGTERM
 * @returns {{ stop: (code?: number, reason?: string) => void, done: Promise<number> }}
 */
export function supervise({
  products,
  spawnChild = defaultSpawn,
  onLine = () => {},
  note = () => {},
  stopTimeoutMs = 4000,
}) {
  const running = new Map(); // child -> product
  const stderr = new Map();
  let stopping = false;
  let code = 0;
  let escalate = null;
  let settle;
  const done = new Promise((resolve) => (settle = resolve));

  /** Read a child's output as lines, and keep its stderr so a failure can be explained. */
  function pump(child, product) {
    for (const [stream, warn] of [
      [child.stdout, false],
      [child.stderr, true],
    ]) {
      if (!stream) continue;
      createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
        if (!line) return;
        if (warn) stderr.set(product.label, `${stderr.get(product.label) ?? ''}${line}\n`.slice(-4000));
        onLine(product, line, warn);
      });
    }
  }

  function finish() {
    if (!stopping || running.size > 0) return;
    if (escalate) clearTimeout(escalate);
    escalate = null;
    settle(code);
  }

  function stop(nextCode = 0, reason) {
    if (stopping) return;
    stopping = true;
    code = nextCode;
    if (reason) note(reason);
    if (running.size === 0) return finish();
    for (const child of running.keys()) child.kill('SIGTERM');
    // A console that ignores SIGTERM must not outlive the terminal.
    escalate = setTimeout(() => {
      for (const child of running.keys()) child.kill('SIGKILL');
    }, stopTimeoutMs);
    escalate.unref?.();
  }

  for (const product of products) {
    let child;
    try {
      child = spawnChild(product);
    } catch (error) {
      note(`Could not start the ${product.label} console: ${error.message}`);
      stop(1);
      break;
    }

    running.set(child, product);
    pump(child, product);

    child.on('error', (error) => note(`The ${product.label} console could not be started: ${error.message}`));

    child.on('exit', (exitCode, signal) => {
      running.delete(child);
      if (!stopping) {
        // A console that exits cleanly shut itself down on purpose (a signal, or
        // Ctrl+C reaching it directly as it does on Windows); anything else is a
        // failure whose code the operator should see.
        const detail = signal ? `signal ${signal}` : `code ${exitCode}`;
        if (!signal && exitCode === 0) {
          stop(0, `The ${product.label} console exited on its own; stopping the other one.`);
        } else {
          const taken = /EADDRINUSE/.test(stderr.get(product.label) ?? '');
          const hint = taken ? ' Its port is in use, so something else took it after the check.' : '';
          stop(exitCode || 1, `The ${product.label} console stopped (${detail})${hint}`);
        }
      } else {
        note(`The ${product.label} console stopped (${signal ? `signal ${signal}` : `code ${exitCode}`}).`);
      }
      finish();
    });
  }

  return { stop, done };
}

/**
 * Ask a running console to stop, in a way every platform can deliver: `q` on
 * stdin. Ctrl+C is the natural gesture, but a pipe is the only trigger a test
 * can produce on Windows. The returned function detaches the reader again — a
 * stdin listener would otherwise keep the launcher alive after both consoles
 * are gone, which is exactly what a stop is meant to end.
 */
export function stopOnQuit(stream, stop) {
  if (!stream) return () => {};
  const reader = createInterface({ input: stream, crlfDelay: Infinity });
  reader.on('line', (line) => {
    if (line.trim().toLowerCase() === 'q') stop(0, 'Stopping both consoles…');
  });
  return () => {
    reader.close();
    stream.pause?.();
  };
}
