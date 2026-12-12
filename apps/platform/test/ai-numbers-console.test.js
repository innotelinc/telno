/**
 * AI Numbers in the console: the join, made and released.
 *
 * The subscription is a number plus the persona that answers it. These tests
 * pin the three things the page does with that join: it lists the AI Numbers
 * and the spare DIDs, assigning a spare DID creates an active agent on it, and
 * releasing keeps the persona but stops the number answering.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-ai-numbers-console-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.AGENT_TOOL_KEY = 'test-agent-key';

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: aiNumbersRoutes } = await import('../src/routes/ai-numbers.js');

const takenId = newId('num_');
const spareId = newId('num_');
for (const [id, e164] of [
  [takenId, '+14138808180'],
  [spareId, '+14135550100'],
]) {
  db_.run("INSERT INTO numbers (id, e164, status) VALUES (?, ?, 'active')", [id, e164]);
}

const agentId = newId('vag_');
db_.run(
  `INSERT INTO voice_agents (id, name, greeting, number_id, status)
   VALUES (?, 'Reception', 'Thanks for calling.', ?, 'active')`,
  [agentId, takenId]
);

async function app(t) {
  const instance = Fastify();
  instance.decorateRequest('account', null);
  instance.decorate('requireRole', () => async (request) => {
    request.account = { email: 'owner@test', role: 'owner' };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(aiNumbersRoutes);
  t.after(() => instance.close());
  return instance;
}

test('the console lists the AI Numbers and the spare DIDs separately', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: '/ai-numbers' });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));

  const body = response.json();
  assert.deepEqual(body.items.map((row) => row.e164), ['+14138808180']);
  assert.equal(body.items[0].agent.name, 'Reception');
  assert.equal(body.items[0].display, '+1 413 880 8180');
  // The other number is assignable, and the assigned one is not.
  assert.deepEqual(body.available.map((row) => row.e164), ['+14135550100']);
  assert.equal(body.mcp.args[0], '/app/mcp/ai-numbers.js');
  assert.equal(body.mcp.hasKey, true);
  assert.equal(body.plan.priceCents, 3900);
});

test('the agent key is readable only through its own endpoint', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: '/ai-numbers/key' });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().key, 'test-agent-key');
});

test('assigning a spare DID creates an active agent and moves it into the list', async (t) => {
  const server = await app(t);
  const response = await server.inject({
    method: 'POST',
    url: '/ai-numbers',
    payload: { numberId: spareId, name: 'Sales AI', greeting: 'Sales, how can I help?' },
  });
  assert.equal(response.statusCode, 201, JSON.stringify(response.json()));

  const body = response.json();
  assert.equal(body.item.e164, '+14135550100');
  assert.equal(body.item.agent.name, 'Sales AI');
  assert.equal(body.item.agent.status, 'active');
  assert.equal(body.items.length, 2);
  assert.deepEqual(body.available, []);

  const row = db_.get('SELECT * FROM voice_agents WHERE number_id = ?', [spareId]);
  assert.equal(row.status, 'active');
  assert.equal(row.greeting, 'Sales, how can I help?');
});

test('a number already answered by an agent is refused', async (t) => {
  const server = await app(t);
  const response = await server.inject({
    method: 'POST',
    url: '/ai-numbers',
    payload: { numberId: takenId, name: 'Duplicate' },
  });
  assert.equal(response.statusCode, 409, JSON.stringify(response.json()));
  assert.match(response.json().error.message, /already an AI Number/);
});

test('releasing keeps the persona, pauses it and frees the DID', async (t) => {
  const server = await app(t);
  const row = db_.get('SELECT * FROM voice_agents WHERE number_id = ?', [takenId]);
  const response = await server.inject({ method: 'DELETE', url: `/ai-numbers/${row.id}` });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));

  const body = response.json();
  assert.equal(body.released, true);
  assert.equal(body.e164, '+14138808180');

  const after = db_.get('SELECT * FROM voice_agents WHERE id = ?', [row.id]);
  assert.equal(after.number_id, null);
  assert.equal(after.status, 'paused');
  assert.ok(body.available.some((entry) => entry.e164 === '+14138808180'));
});
