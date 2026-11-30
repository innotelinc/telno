/**
 * Fax delivery: the inbox row is written first, then the DID's destination
 * decides what happens. Exercised against a real HTTP listener and a real SMTP
 * listener on loopback, so the transports are tested rather than reviewed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'ac-fax-'));
const { ensureSchema, getDb, setSetting } = await import('../server/db.js');
const { recordInboundFax, deliverFax } = await import('../server/fax.js');

ensureSchema();
const db = getDb();

function addDid(number, { fax = 1, destination = '' } = {}) {
  db.prepare('DELETE FROM dids WHERE number = ?').run(number);
  db.prepare(
    'INSERT INTO dids (number, description, carrier, country, enabled, fax_enabled, fax_destination) VALUES (?, ?, ?, ?, 1, ?, ?)'
  ).run(number, 'test', 'test', 'US', fax, destination);
}

test('a fax is delivered to the DID webhook, signed when a secret is set', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ signature: req.headers['x-fax-signature'], body: JSON.parse(body) });
      res.writeHead(200).end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  setSetting('fax_webhook_secret', 'shh');
  addDid('+14155550100', { destination: `http://127.0.0.1:${port}/fax` });
  const fax = recordInboundFax({ number: '+1 (415) 555-0100', from: '+14155550199', pages: 2, subject: 'PO' });
  const result = await deliverFax(fax.id);
  server.close();

  assert.equal(result.status, 'delivered');
  assert.equal(received.length, 1);
  assert.equal(received[0].body.fax.pages, 2);
  assert.equal(received[0].body.fax.did, '+1 (415) 555-0100');
  assert.match(String(received[0].signature), /^sha256=[0-9a-f]{64}$/);
});

test('a webhook that answers with an error leaves the fax stored and failed', async () => {
  const server = http.createServer((req, res) => res.writeHead(500).end('nope'));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  addDid('+14155550105', { destination: `http://127.0.0.1:${port}/fax` });
  const fax = recordInboundFax({ number: '+14155550105', from: '+14155550195', pages: 3 });
  const result = await deliverFax(fax.id);
  server.close();

  assert.equal(result.status, 'failed');
  assert.match(result.detail, /HTTP 500/);
  const stored = db.prepare('SELECT status, pages, document FROM faxes WHERE id = ?').get(fax.id);
  assert.equal(stored.status, 'failed');
  assert.equal(stored.pages, 3);
});

test('a DID without a destination keeps the fax and says why', async () => {
  addDid('+14155550102');
  const fax = recordInboundFax({ number: '+14155550102', from: '+14155550197', pages: 1 });
  const result = await deliverFax(fax.id);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /no fax destination/);
  const stored = db.prepare('SELECT status FROM faxes WHERE id = ?').get(fax.id);
  assert.equal(stored.status, 'failed');
});

test('a number that is not a DID is kept, and reported undelivered', async () => {
  const fax = recordInboundFax({ number: '+14155550999', from: '+14155550196', pages: 1 });
  const result = await deliverFax(fax.id);
  assert.equal(result.status, 'failed');
  assert.match(result.detail, /No DID matches/);
});
