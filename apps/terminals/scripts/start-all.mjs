#!/usr/bin/env node
/**
 * Start every Telno console in one terminal.
 *
 * This file is presentation and wiring: it prints, it wires the stop gestures,
 * and it refuses to start when a port is already taken. The part that matters —
 * starting the set, noticing when one ends, stopping them together — lives in
 * `supervisor.mjs`, where a test can drive it. Nothing here re-derives a port:
 * each console's own config reader is asked where it will listen.
 */

import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { pathToFileURL } from 'node:url';
import path from 'node:path';

import { supervise, stopOnQuit } from './supervisor.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

const PRODUCTS = [
  // The hub is started first so its address is printed before the consoles finish
  // booting: it is the one URL an operator is meant to open.
  { label: 'HUB', cwd: path.join(ROOT, 'hub'), entry: path.join(ROOT, 'hub', 'server', 'index.mjs'), config: path.join(ROOT, 'hub', 'server', 'config.mjs') },
  { label: 'T54W', cwd: ROOT, entry: path.join(ROOT, 'server', 'index.mjs'), config: path.join(ROOT, 'server', 'config.mjs') },
  { label: 'HT802', cwd: path.join(ROOT, 'ht802'), entry: path.join(ROOT, 'ht802', 'server', 'index.mjs'), config: path.join(ROOT, 'ht802', 'server', 'config.mjs') },
  { label: 'DP750', cwd: path.join(ROOT, 'dp750'), entry: path.join(ROOT, 'dp750', 'server', 'index.mjs'), config: path.join(ROOT, 'dp750', 'server', 'config.mjs') },
];

const width = Math.max(...PRODUCTS.map((product) => product.label.length));
const colour = process.stdout.isTTY && !process.env.NO_COLOR;
const tint = (code) => (text) => (colour ? `\x1b[${code}m${text}\x1b[0m` : text);
const TINTS = { HUB: tint('34'), T54W: tint('36'), HT802: tint('35'), DP750: tint('32') };

/** "T54W  │ " — fixed width so every stream lines up in one column pair. */
const prefix = (product, warn = false) => {
  const tag = (TINTS[product.label] ?? String)(product.label.padEnd(width));
  const bar = warn ? tint('33')('!') : tint('90')('│');
  return `${tag} ${bar} `;
};

const note = (message = '') => process.stdout.write(`${message}\n`);
const urls = new Map();
let summaryShown = false;

/**
 * Where a console will listen, according to that console's own configuration.
 * Run in a separate process so a `.env` it loads cannot leak into this one, and
 * so an unrelated config failure here cannot take the launcher down with it.
 */
function probeServer(product) {
  const code = `const { server } = await import(${JSON.stringify(pathToFileURL(product.config).href)});process.stdout.write(JSON.stringify({ host: server.host, port: server.port }));`;
  return new Promise((resolve) => {
    const probe = spawn(process.execPath, ['--input-type=module', '-e', code], {
      cwd: product.cwd,
      env: process.env,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let out = '';
    const timer = setTimeout(() => probe.kill('SIGKILL'), 8000);
    probe.stdout.on('data', (chunk) => (out += chunk));
    probe.on('error', () => {
      clearTimeout(timer);
      resolve(null);
    });
    probe.on('exit', (exitCode) => {
      clearTimeout(timer);
      if (exitCode !== 0) return resolve(null);
      try {
        resolve(JSON.parse(out.trim()));
      } catch {
        resolve(null);
      }
    });
  });
}

/** true when nothing is bound to that address. */
function isFree({ host, port }) {
  return new Promise((resolve) => {
    const socket = createServer();
    socket.unref();
    socket.once('error', () => resolve(false));
    socket.listen(port, host, () => socket.close(() => resolve(true)));
  });
}

function showSummary() {
  if (summaryShown || urls.size !== PRODUCTS.length) return;
  summaryShown = true;
  // A console prints the rest of its banner right after the URL line, so let
  // that burst finish rather than dropping the summary through the middle of it.
  setTimeout(() => {
    note();
    note(tint('90')('─'.repeat(52)));
    note(`All ${PRODUCTS.length} services are up, one process each:`);
    for (const product of PRODUCTS) note(`  ${product.label.padEnd(width)}  ${urls.get(product.label) ?? 'unknown'}`);
    note('');
    note(`Open ${tint('1')(urls.get('HUB') ?? 'the hub')} — every console from one page.`);
    note('Ctrl+C stops them all (or type q and press Enter).');
    note();
  }, 250).unref();
}

// Nothing is started unless every port is free: half a system is worse than
// none, and a port already in use almost always means that console is running.
const busy = [];
for (const product of PRODUCTS) {
  const where = await probeServer(product);
  if (!where) continue; // Cannot tell: let that console start and speak for itself.
  if (!(await isFree(where))) busy.push({ product, where });
}

if (busy.length) {
  for (const { product, where } of busy) note(`${prefix(product, true)}http://${where.host}:${where.port} is already in use.`);
  note();
  note('Nothing was started — that console (or something else) is already listening there.');
  note('Stop the process on that port and run this command again.');
  process.exit(1);
}

// Each console links back to the hub, so tell the children where it actually is:
// an overridden HUB_PORT on this command line has to reach them too, or their
// header link would point at the default port and nowhere.
const hubWhere = await probeServer(PRODUCTS[0]);
if (hubWhere) {
  const host = hubWhere.host === '0.0.0.0' || hubWhere.host === '::' ? '127.0.0.1' : hubWhere.host;
  process.env.HUB_URL = `http://${host}:${hubWhere.port}`;
}

note(tint('90')(`Starting all ${PRODUCTS.length} services from ${path.relative(process.cwd(), ROOT) || '.'} — Ctrl+C stops them all.`));
note();

const pair = supervise({
  products: PRODUCTS,
  note,
  onLine: (product, text, warn) => {
    process.stdout.write(`${prefix(product, warn)}${text}\n`);
    // The banner is the console's own statement of where it listens, and it is
    // printed only once the socket is bound — so it is also the readiness signal.
    if (!warn && !urls.has(product.label)) {
      const url = text.match(/https?:\/\/[^\s]+/);
      if (url) {
        urls.set(product.label, url[0]);
        showSummary();
      }
    }
  },
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => pair.stop(0, '\nStopping all consoles…'));
}
const closeQuit = stopOnQuit(process.stdin, pair.stop);

const code = await pair.done;
closeQuit();
process.exitCode = code;
// Flush whatever the stop printed before the process goes; the stdin reader that
// was waiting for `q` no longer holds the event loop open.
const leave = () => process.exit(code);
process.stdout.write('', leave);
setTimeout(leave, 250).unref();
