/**
 * The Telno provider: this workspace must not be a second fax pipeline.
 *
 * Boots the server with `FAX_PROVIDER=telno` against a stub that answers the way
 * the console does (`POST /api/faxline/outbound` then `GET …/:id`), and checks
 * that a composed fax is handed to the console with the shared token and that
 * the workspace's row settles from the console's answer instead of a simulated
 * timer.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telno-faxline-telno-'));
const logs = [];

const TOKEN = 'test-console-token';
const FAX_ID = 'fax_bridge0001';

let port = 0;
let child = null;
let stub = null;
let stubPort = 0;
let submission = null;
let submitReply = null;
let statusReply = null;

const base = () => `http://127.0.0.1:${port}`;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const chosen = probe.address().port;
      probe.close(() => resolve(chosen));
    });
  });
}

async function waitForHealth(timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode})\n${logs.join('')}`);
    try {
      const res = await fetch(`${base()}/api/health`, { headers: { 'x-faxline-token': TOKEN } });
      if (res.ok) return;
    } catch {
      /* not listening yet */
    }
    await sleep(150);
  }
  throw new Error(`server never became healthy\n${logs.join('')}`);
}

async function request(method, urlPath, json) {
  const init = {
    method,
    headers: { 'x-faxline-token': TOKEN, ...(json === undefined ? {} : { 'content-type': 'application/json' }) },
  };
  if (json !== undefined) init.body = JSON.stringify(json);
  const res = await fetch(base() + urlPath, init);
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function waitForFax(id, predicate, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const res = await request('GET', `/api/faxes/${id}`);
    last = res.body?.fax ?? null;
    if (last && predicate(last)) return last;
    await sleep(200);
  }
  throw new Error(`fax ${id} never reached the expected state; last seen ${JSON.stringify(last)}`);
}

before(async () => {
  stubPort = await freePort();
  stub = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      const reply = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'POST' && req.url === '/api/faxline/outbound') {
        submission = {
          token: req.headers['x-faxline-token'],
          body: (() => {
            try {
              return JSON.parse(raw);
            } catch {
              return null;
            }
          })(),
        };
        return reply(submitReply.status, submitReply.payload);
      }
      if (req.method === 'GET' && req.url === `/api/faxline/outbound/${FAX_ID}`) {
        return reply(statusReply.status, statusReply.payload);
      }
      // The console also owns the number inventory: without this the composer
      // has nothing to send from and never reaches the provider at all.
      if (req.method === 'GET' && req.url === '/api/faxline/numbers') {
        return reply(200, {
          numbers: [
            {
              id: 'num_bridge',
              e164: '+14132642700',
              label: 'Bridge line',
              region: 'Springfield',
              country: 'US',
              status: 'active',
              faxMode: 'fax',
              monthlyCostCents: 0,
            },
          ],
          generatedAt: new Date().toISOString(),
        });
      }
      return reply(404, { error: { message: 'not found' } });
    });
  });
  await new Promise((resolve) => stub.listen(stubPort, '127.0.0.1', resolve));

  port = await freePort();
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'server.js')], {
    cwd: workDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      FAX_PROVIDER: 'telno',
      TELNO_URL: `http://127.0.0.1:${stubPort}`,
      FAXLINE_TOKEN: TOKEN,
      FAX_WEBHOOK_SECRET: '',
      PUBLIC_BASE_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()));
  await waitForHealth();
});

after(async () => {
  if (child && child.exitCode === null) {
    child.kill();
    await Promise.race([new Promise((resolve) => child.once('exit', resolve)), sleep(3000)]);
  }
  if (stub) await new Promise((resolve) => stub.close(resolve));
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    /* a Windows WAL handle can outlive the process briefly */
  }
});

test('the active provider is the switch, not the simulator', async () => {
  const res = await request('GET', '/api/bootstrap');
  const provider = res.body?.provider ?? null;
  assert.ok(provider, res.text);
  assert.equal(provider.active, 'telno');
  assert.equal(provider.mode, 'live');
  assert.equal(provider.fallback, false);
});

test('an outbound fax is handed to the console and settles from its answer', async () => {
  submitReply = { status: 201, payload: { fax: { id: FAX_ID, status: 'sending', pages: 1 }, sent: true } };
  statusReply = { status: 200, payload: { fax: { id: FAX_ID, status: 'delivered', pages: 2, error: '' } } };

  const created = await request('POST', '/api/faxes', {
    to: '+1 (415) 555-0123',
    subject: 'Bridge check',
    note: 'One page, handed to the switch.',
  });
  assert.equal(created.status, 201, created.text);

  const settled = await waitForFax(created.body.fax.id, (fax) => fax.status === 'delivered');
  assert.equal(settled.provider, 'telno');
  assert.equal(settled.provider_ref, FAX_ID);
  assert.equal(settled.pages, 2, 'the console is the authority on how many pages went out');
  assert.equal(settled.cost_cents, 0, 'the switch transmits over the trunk, so nothing is billed per page');

  assert.ok(submission, 'the workspace never called the console');
  assert.equal(submission.token, TOKEN, 'the console only accepts its own proxy token');
  assert.ok(submission.body.ref, 'the console needs the workspace id to recognise a retry');
  assert.equal(submission.body.to, '14155550123');
  assert.equal(submission.body.subject, 'Bridge check');
  assert.equal(submission.body.body, 'One page, handed to the switch.');
});

test('a refusal from the console fails the row with the console’s reason', async () => {
  submitReply = { status: 409, payload: { error: { code: 'fax_not_sent', message: 'no enabled trunk to send the fax over' } } };
  statusReply = { status: 404, payload: { error: { message: 'not found' } } };

  const created = await request('POST', '/api/faxes', {
    to: '+1 (415) 555-0124',
    subject: 'No trunk',
    note: 'This one must not look delivered.',
  });
  assert.equal(created.status, 201, created.text);

  const failed = await waitForFax(created.body.fax.id, (fax) => fax.status === 'failed');
  assert.match(String(failed.error_message), /no enabled trunk/);
  assert.equal(failed.cost_cents, 0);
});
