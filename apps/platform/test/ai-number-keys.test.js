/**
 * Per-number credentials for AI Numbers.
 *
 * The install key opens every agent tool, including the ones that mail an
 * address a caller chose. A number sold to a customer cannot come with that
 * key, so each AI Number gets its own. These tests pin what "its own" means:
 *
 *   * the key authenticates on the agent surface, and lists only its number;
 *   * reading or writing another AI Number with it is refused;
 *   * the customer can issue one from the portal, and a new key revokes the old;
 *   * assigning a spare DID hands back a key exactly once.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-ai-number-keys-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.AGENT_TOOL_KEY = 'install-wide-agent-key';
process.env.ONBOARDING_REQUIRED = 'false';

const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const { default: aiNumbersRoutes } = await import('../src/routes/ai-numbers.js');
const { default: agentRoutes } = await import('../src/routes/agent.js');
const { default: meRoutes } = await import('../src/routes/me.js');

const accountId = newId('acc_');
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [accountId, 'ai@example.test', 'AI Customer', 'x', 'owner', 'staff']
);

const first = newId('num_');
const second = newId('num_');
const spare = newId('num_');
for (const [id, e164] of [
  [first, '+14138808180'],
  [second, '+14135550100'],
  [spare, '+14135550200'],
]) {
  db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, ?, 'active', ?)", [id, e164, accountId]);
}

const firstAgent = newId('vag_');
const secondAgent = newId('vag_');
for (const [id, name, numberId] of [
  [firstAgent, 'Reception', first],
  [secondAgent, 'Booking', second],
]) {
  db_.run(
    `INSERT INTO voice_agents (id, name, greeting, number_id, status)
     VALUES (?, ?, 'Thanks for calling.', ?, 'active')`,
    [id, name, numberId]
  );
}

/** The console: staff role is decorated, as the console test does. */
async function consoleApp(t) {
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

/** The portal: a real session, so ownership is decided by the account. */
const portal = Fastify();
await portal.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(portal);
portal.setErrorHandler(errorHandler);
await portal.register(meRoutes, { prefix: '/api' });
await portal.register(agentRoutes, { prefix: '/api/public/agent' });
after(() => portal.close());

const cookie = () => `${SESSION_COOKIE}=${signSession({ sub: accountId, role: 'owner', tv: 0 })}`;
const portalGet = (url) => portal.inject({ method: 'GET', url, headers: { cookie: cookie() } });
const portalPost = (url) =>
  portal.inject({ method: 'POST', url, headers: { cookie: cookie() }, payload: {} });

const agentGet = (url, key) =>
  portal.inject({ method: 'GET', url: `/api${url}`, headers: { 'x-telno-agent-key': key } });

test('the install key still sees every AI Number', async () => {
  const response = await agentGet('/public/agent/ai-numbers', 'install-wide-agent-key');
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(response.json().items.length, 2);
});

test('a number key is scoped to its own line', async (t) => {
  const server = await consoleApp(t);
  const issued = await server.inject({ method: 'POST', url: `/ai-numbers/${firstAgent}/key` });
  assert.equal(issued.statusCode, 200, issued.payload);
  const key = issued.json().key;
  assert.match(key, /^tnai_[0-9a-f]{48}$/);
  assert.equal(issued.json().hint, key.slice(-4));

  const list = await agentGet('/public/agent/ai-numbers', key);
  assert.equal(list.statusCode, 200, list.payload);
  assert.deepEqual(
    list.json().items.map((row) => row.e164),
    ['+14138808180'],
    'the key lists only the number it was issued for'
  );

  const own = await agentGet('/public/agent/ai-numbers/+14138808180/messages', key);
  assert.equal(own.statusCode, 200, own.payload);

  const other = await agentGet('/public/agent/ai-numbers/+14135550100/messages', key);
  assert.equal(other.statusCode, 403, other.payload);
});

test('assigning a spare DID hands back a key that works on that number', async (t) => {
  const server = await consoleApp(t);
  const response = await server.inject({
    method: 'POST',
    url: '/ai-numbers',
    payload: { numberId: spare, name: 'Sales' },
  });
  assert.equal(response.statusCode, 201, response.payload);
  const body = response.json();
  assert.ok(body.key, 'the key is in the assignment reply');
  assert.equal(body.item.keyHint, body.key.slice(-4));

  const listed = await agentGet('/public/agent/ai-numbers', body.key);
  assert.deepEqual(listed.json().items.map((row) => row.e164), ['+14135550200']);
});

test('the customer issues a key in the portal, and a new one revokes the old', async () => {
  const listed = await portalGet('/api/me/ai-numbers');
  assert.equal(listed.statusCode, 200, listed.payload);
  const body = listed.json();
  assert.equal(body.enabled, true);
  assert.deepEqual(body.items.map((row) => row.number).sort(), [
    '+1 413 555 0100',
    '+1 413 555 0200',
    '+1 413 880 8180',
  ]);
  assert.ok(
    body.items.every((row) => !('key' in row)),
    'the portal read never carries the key itself'
  );
  assert.ok(body.mcp.baseUrl !== undefined);

  const issued = await portalPost(`/api/me/ai-numbers/${secondAgent}/key`);
  assert.equal(issued.statusCode, 200, issued.payload);
  const key = issued.json().key;

  const oldKeyWorks = await agentGet('/public/agent/ai-numbers', 'tnai_000000000000000000000000000000000000000000000000');
  assert.equal(oldKeyWorks.statusCode, 401);

  const works = await agentGet('/public/agent/ai-numbers', key);
  assert.equal(works.statusCode, 200, works.payload);
  assert.deepEqual(works.json().items.map((row) => row.e164), ['+14135550100']);

  const rotated = await portalPost(`/api/me/ai-numbers/${secondAgent}/key`);
  assert.equal(rotated.statusCode, 200, rotated.payload);
  assert.notEqual(rotated.json().key, key);

  const revoked = await agentGet('/public/agent/ai-numbers', key);
  assert.equal(revoked.statusCode, 401, 'the previous key stops working');
});

test("another account's AI Number is not in scope", async () => {
  const stranger = newId('acc_');
  db_.run(
    'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
    [stranger, 'stranger@example.test', 'Stranger', 'x', 'owner', 'staff']
  );
  const response = await portal.inject({
    method: 'POST',
    url: `/api/me/ai-numbers/${firstAgent}/key`,
    headers: { cookie: `${SESSION_COOKIE}=${signSession({ sub: stranger, role: 'owner', tv: 0 })}` },
    payload: {},
  });
  assert.equal(response.statusCode, 404, response.payload);
});
