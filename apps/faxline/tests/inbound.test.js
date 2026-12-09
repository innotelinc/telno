/**
 * The inbound half of the Telno bridge.
 *
 * The switch, not this workspace, answers a fax. Boots the server against a
 * stub console that has already received two faxes — one page that arrived and
 * one reception that failed — and checks that the inbox shows exactly those,
 * with the page stored as the PDF the console rendered, that a second tick does
 * not import them again, and that a deletion on either side is a deletion on
 * both.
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
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telno-faxline-inbound-'));
const logs = [];

const TOKEN = 'test-console-token';
const RECEIVED_ID = 'fax_in_received01';
const FAILED_ID = 'fax_in_failed02';
const RECON_ID = 'fax_in_recon03';
const PDF = Buffer.from('%PDF-1.4\nreceived-page\n%%EOF\n', 'latin1');
const TIFF = Buffer.from('II*\u0000fake-tiff-page-bytes', 'latin1');

// The suite may run on a host without ghostscript. The route's contract is
// "ask the renderer for this page and serve what it wrote", so a stub that
// answers --version and writes a PNG is enough to test it.
const gsStub = path.join(workDir, 'fake-gs.sh');
fs.writeFileSync(
  gsStub,
  '#!/bin/sh\nif [ "$1" = "--version" ]; then echo 10.06.0; exit 0; fi\nout=""\nfor arg in "$@"; do case "$arg" in -sOutputFile=*) out="\${arg#-sOutputFile=}";; esac; done\nprintf "\\211PNG\\r\\n\\032\\n" > "$out"\n',
  { mode: 0o755 },
);
process.env.FAXLINE_GS = gsStub;

const receivedRow = (id, extra = {}) => ({
  id,
  from: '4132642700',
  to: '+14132951201',
  pages: 2,
  status: 'received',
  subject: 'Inbound fax',
  error: '',
  at: '2026-12-04T01:59:20.260Z',
  hasDocument: true,
  documentName: 'received.tif',
  documentMime: 'image/tiff',
  ...extra,
});

let port = 0;
let child = null;
let stub = null;
let stubPort = 0;
let listCalls = 0;
let consoleRows = [
  receivedRow(RECEIVED_ID),
  {
    id: FAILED_ID,
    from: 'anonymous',
    to: '+17745057135',
    pages: 0,
    status: 'failed',
    subject: 'Inbound fax failed',
    error: 'T.38 negotiation failed',
    at: '2026-12-04T01:36:12.648Z',
    hasDocument: false,
    documentName: '',
    documentMime: '',
  },
];
const deletedOnConsole = [];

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
    await sleep(100);
  }
  throw new Error(`server never became healthy\n${logs.join('')}`);
}

async function request(method, urlPath) {
  const res = await fetch(base() + urlPath, { method, headers: { 'x-faxline-token': TOKEN } });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  return { status: res.status, body, text };
}

async function inbound() {
  return (await request('GET', '/api/faxes?direction=in&limit=100')).body.items;
}

async function waitForInbound(predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    last = await inbound();
    if (predicate(last)) return last;
    await sleep(150);
  }
  throw new Error(`inbox never matched; last seen ${JSON.stringify(last)}`);
}

before(async () => {
  stubPort = await freePort();
  stub = http.createServer((req, res) => {
    const json = (status, payload) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    assert.equal(req.headers['x-faxline-token'], TOKEN, 'the console only answers its own token');
    if (req.method === 'GET' && req.url.startsWith('/api/faxline/inbound?')) {
      listCalls += 1;
      return json(200, { faxes: consoleRows, complete: true, generatedAt: '2026-12-04T02:00:00.000Z' });
    }
    if (req.method === 'GET' && req.url === `/api/faxline/inbound/${RECEIVED_ID}/pdf`) {
      res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': String(PDF.length) });
      res.end(PDF);
      return;
    }
    if (req.method === 'GET' && req.url === `/api/faxline/inbound/${RECEIVED_ID}/document`) {
      res.writeHead(200, { 'content-type': 'image/tiff', 'content-length': String(TIFF.length) });
      res.end(TIFF);
      return;
    }
    if (req.method === 'DELETE' && req.url.startsWith('/api/faxline/inbound/')) {
      const id = decodeURIComponent(req.url.split('/').pop());
      deletedOnConsole.push(id);
      consoleRows = consoleRows.filter((row) => row.id !== id);
      return json(200, { deleted: true, id });
    }
    if (req.method === 'GET' && req.url === '/api/faxline/numbers') {
      return json(200, { numbers: [], generatedAt: '2026-12-04T02:00:00.000Z' });
    }
    return json(404, { error: { message: 'not found' } });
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
      // The inbox under test holds the console's faxes, not invented ones.
      FAXLINE_SEED_DEMO: '0',
      INBOUND_SYNC_MS: '250',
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
    /* a WAL handle can outlive the process briefly */
  }
});

test('a received fax appears in the inbox with its page as a real PDF', async () => {
  const items = await waitForInbound((rows) => rows.some((row) => row.provider_ref === RECEIVED_ID));
  const fax = items.find((row) => row.provider_ref === RECEIVED_ID);

  assert.equal(fax.direction, 'in');
  assert.equal(fax.status, 'received');
  assert.equal(fax.pages, 2);
  assert.equal(fax.from_number, '+1 (413) 264-2700');
  assert.equal(fax.to_number, '+1 (413) 295-1201');
  assert.equal(fax.read, false, 'a new inbound fax is unread');
  assert.equal(fax.provider, 'telno');
  assert.equal(fax.created_at, '2026-12-04T01:59:20.260Z', 'the console’s time is the record');
  assert.equal(fax.timeline[0].detail, '2 page(s) from +1 (413) 264-2700');

  assert.equal(fax.documents.length, 1, 'the received page is kept with the row');
  assert.equal(fax.documents[0].mime, 'application/pdf', 'the console converts the TIFF to a PDF');

  const stored = await fetch(`${base()}/api/files/${fax.documents[0].id}`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.deepEqual(Buffer.from(await stored.arrayBuffer()), PDF);

  const download = await fetch(`${base()}/api/faxes/${fax.id}/pdf`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.equal(download.headers.get('content-type'), 'application/pdf');
  assert.match(download.headers.get('content-disposition') || '', /^attachment/, 'the download link saves the file');
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), PDF, 'the PDF is the received page, not a composed cover');

  // The drawer previews the same PDF in an iframe, and a browser downloads an
  // attachment instead of rendering it. ?inline=1 is what keeps the preview a
  // preview.
  const preview = await fetch(`${base()}/api/faxes/${fax.id}/pdf?inline=1`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('content-type'), 'application/pdf');
  assert.match(preview.headers.get('content-disposition') || '', /^inline/);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), PDF);
});

test('a received page can be shown as an image instead of a PDF download', async () => {
  const fax = (await waitForInbound((rows) => rows.some((row) => row.provider_ref === RECEIVED_ID))).find(
    (row) => row.provider_ref === RECEIVED_ID,
  );
  const image = await fetch(`${base()}/api/faxes/${fax.id}/page/0.png`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.equal(image.status, 200);
  assert.equal(image.headers.get('content-type'), 'image/png');
  const bytes = Buffer.from(await image.arrayBuffer());
  assert.deepEqual(bytes.subarray(0, 4), Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'the page is a PNG');

  const thumb = await fetch(`${base()}/api/faxes/${fax.id}/page/1.png?size=thumb`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.equal(thumb.status, 200, 'the rail asks for smaller pages');

  const missing = await fetch(`${base()}/api/faxes/${fax.id}/page/9.png`, {
    headers: { 'x-faxline-token': TOKEN },
  });
  assert.equal(missing.status, 404, 'a page the fax does not have is not invented');
});

test('a failed reception is shown, not invented as a page', async () => {
  const items = await waitForInbound((rows) => rows.some((row) => row.provider_ref === FAILED_ID));
  const fax = items.find((row) => row.provider_ref === FAILED_ID);
  assert.equal(fax.status, 'failed');
  assert.equal(fax.error_message, 'T.38 negotiation failed');
  assert.equal(fax.documents.length, 0);
});

test('a second tick does not import the same fax again', async () => {
  await sleep(1200);
  assert.equal((await inbound()).length, 2, 'expected the two console faxes once each');
  assert.ok(listCalls > 2, 'the scheduler kept polling');
});

test('deleting a received fax deletes it on the console too', async () => {
  const items = await inbound();
  const failed = items.find((row) => row.provider_ref === FAILED_ID);

  const deleted = await request('DELETE', `/api/faxes/${failed.id}`);
  assert.equal(deleted.status, 200, deleted.text);
  assert.deepEqual(deletedOnConsole, [FAILED_ID], 'the console is asked first');
  assert.equal((await inbound()).length, 1);
});

test('a fax deleted on the console disappears from the inbox', async () => {
  consoleRows = [...consoleRows, receivedRow(RECON_ID, { at: '2026-12-04T02:05:00.000Z' })];
  await waitForInbound((rows) => rows.some((row) => row.provider_ref === RECON_ID));

  consoleRows = consoleRows.filter((row) => row.id !== RECON_ID);
  await waitForInbound((rows) => !rows.some((row) => row.provider_ref === RECON_ID));
  assert.equal((await inbound()).length, 1, 'only the fax the console still has remains');
});
