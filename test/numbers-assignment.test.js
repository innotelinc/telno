/**
 * Every DID on a line says which line it rings.
 *
 * A customer's account can hold several numbers; one is the line's direct
 * number and the rest ring it too. The Numbers screen showed the first as
 * assigned and the others as "available", which reads as a number nobody owns.
 * Both reads — the list and the detail — have to look at `extensions.number_id`
 * and `extension_numbers`, or the operator sees a mismatch with Extensions.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-numbers-assignment-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: registryRoutes } = await import('../src/routes/registry.js');

const accountId = newId('acc_');
db_.run('INSERT INTO accounts (id, email, name, password_hash) VALUES (?, ?, ?, ?)', [
  accountId,
  'lines@example.com',
  'Lines',
  'x',
]);

const primaryId = newId('num_');
const extraId = newId('num_');
const poolId = newId('num_');
for (const [id, e164] of [
  [primaryId, '+14132642700'],
  [extraId, '+14138808180'],
  [poolId, '+14134210134'],
]) {
  db_.run('INSERT INTO numbers (id, e164, status, account_id) VALUES (?, ?, ?, ?)', [
    id,
    e164,
    e164 === '+14134210134' ? 'registered' : 'active',
    e164 === '+14134210134' ? null : accountId,
  ]);
}

const lineId = newId('ext_');
db_.run(
  `INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail, account_id)
   VALUES (?, '101', 'Reception', ?, 1, 1, ?)`,
  [lineId, primaryId, accountId]
);
db_.run('INSERT INTO extension_numbers (extension_id, number_id) VALUES (?, ?)', [lineId, extraId]);

async function app(t) {
  const instance = Fastify();
  instance.decorateRequest('account', null);
  instance.decorate('requireRole', () => async (request) => {
    request.account = { email: 'owner@test' };
  });
  instance.decorate('authenticateAny', async (request) => {
    request.account = { email: 'owner@test' };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(registryRoutes);
  t.after(() => instance.close());
  return instance;
}

test('the list names the extension for the direct number and for the extra ones', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: '/numbers?limit=100' });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));

  const byNumber = new Map(response.json().items.map((row) => [row.e164, row]));
  assert.equal(byNumber.get('+14132642700').extension, '101');
  assert.equal(byNumber.get('+14138808180').extension, '101');
  assert.equal(byNumber.get('+14134210134').extension, '');
});

test('the detail screen resolves the same line for an extra number', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: `/numbers/${extraId}` });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));
  assert.equal(response.json().extension?.extension, '101');
  assert.equal(response.json().extension?.name, 'Reception');
});
