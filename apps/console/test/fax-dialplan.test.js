/**
 * The fax feed: a DID that takes fax must produce a dialplan context that
 * receives with res_fax and posts the result to the console. Without this the
 * inbox has nothing to receive, which is exactly how it looked before.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ac-faxdial-'));
const { ensureSchema, getDb, setSetting } = await import('../server/db.js');
const { generateConfigs } = await import('../server/asterisk.js');

ensureSchema();
const db = getDb();

function addDid(number, fax) {
  db.prepare(
    'INSERT INTO dids (number, description, carrier, country, enabled, fax_enabled, fax_destination) VALUES (?, ?, ?, ?, 1, ?, ?)'
  ).run(number, 'test', 'test', 'US', fax, 'https://example.test/fax');
}

test('a fax DID gets its own context, and from-trunk sends the number to it', () => {
  addDid('+1 (415) 555-0140', 1);
  addDid('+1 (415) 555-0141', 0);

  const config = generateConfigs();
  const ext = config.files.find((f) => f.name === 'extensions.conf').content;

  assert.match(ext, /\[fax-14155550140\]/);
  assert.match(ext, /ReceiveFAX\(\/var\/spool\/asterisk\/fax\/\$\{UNIQUEID\}\.tif\)/);
  // `c` is res_fax's caller-mode polling flag, not a gateway flag: ReceiveFAX
  // rejects it with "does not support polling" and aborts the fax.
  assert.doesNotMatch(ext, /ReceiveFAX\([^)]*,c\)/);
  assert.match(ext, /fax-post\.sh 14155550140/);
  // The number that does not take fax must not get a context.
  assert.doesNotMatch(ext, /\[fax-14155550141\]/);
  // Exact match, ahead of the route patterns.
  assert.match(ext, /exten => 14155550140,1,NoOp\(Fax DID 14155550140\)/);
  assert.match(ext, /same => n,Goto\(fax-14155550140,s,1\)/);
});

test('the post script targets the console and reads the token from a file', () => {
  setSetting('fax_inbound_token', 'tok_123');
  const config = generateConfigs();
  const script = config.files.find((f) => f.name === 'fax-post.sh');
  assert.ok(script, 'fax-post.sh should be generated when a fax DID exists');
  assert.match(script.content, /-H "x-fax-number: \$DID"/);
  assert.match(script.content, /-H "x-fax-from: \$FROM"/);
  assert.match(script.content, /--data-binary "@\$FILE"/);
  assert.match(script.content, /cat \/etc\/asterisk\/fax-token/);
  // A hand-built query is what breaks on a caller ID with spaces or a plus. See
  // the next test: this one only guards the shape of the script.
  assert.doesNotMatch(script.content, /\/api\/fax\/inbound\?/);
  const token = config.files.find((f) => f.name === 'fax-token');
  assert.equal(token?.content.trim(), 'tok_123');
});

test('the post script survives a caller ID with spaces, brackets and a plus', async (t) => {
  const { writeFileSync, mkdtempSync, chmodSync } = await import('node:fs');
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const http = await import('node:http');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const received = [];
  const server = http.createServer((req, res) => {
    received.push({ number: req.headers['x-fax-number'], from: req.headers['x-fax-from'], pages: req.headers['x-fax-pages'], url: req.url });
    req.resume();
    req.on('end', () => res.writeHead(201).end('{}'));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const config = generateConfigs();
  const script = config.files.find((f) => f.name === 'fax-post.sh');
  const dir = mkdtempSync(join(tmpdir(), 'ac-faxsh-'));
  // Bash and curl are given forward slashes: a Windows path passed through the
  // shell turns backslashes into escapes and the file is never found.
  const scriptPath = join(dir, 'fax-post.sh').replace(/\\/g, '/');
  const faxPath = join(dir, 'in.tif').replace(/\\/g, '/');
  writeFileSync(scriptPath, script.content);
  chmodSync(scriptPath, 0o755);
  writeFileSync(faxPath, Buffer.from('II*\0fake-tiff', 'binary'));

  // Asynchronous on purpose: a synchronous spawn would block this process's
  // event loop, so the listener above could never answer the script's curl.
  const run = await promisify(execFile)('bash', [scriptPath, '14155550102', 'SUCCESS', '', '1', faxPath, '+1 (413) 364-2700'], {
    env: { ...process.env, FAX_CONSOLE_URL: `http://127.0.0.1:${port}` },
    encoding: 'utf8'
  }).catch((err) => err);
  server.close();
  if (run.code === 'ENOENT' || /bash.*not found/i.test(String(run.message))) {
    return t.skip(`bash unavailable: ${run.message}`);
  }

  assert.equal(received.length, 1, run.stderr);
  assert.equal(received[0].number, '14155550102');
  // The whole point: a plus is not a space, and spaces and brackets must survive.
  assert.equal(received[0].from, '+1 (413) 364-2700');
  assert.equal(received[0].pages, '1');
  assert.equal(received[0].url, '/api/fax/inbound');
});

test('no token is a warning, not a silently broken feed', () => {
  setSetting('fax_inbound_token', '');
  const config = generateConfigs();
  assert.ok(config.warnings.some((w) => /no fax inbound token/i.test(w)), config.warnings.join(' | '));
});
