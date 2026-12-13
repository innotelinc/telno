/**
 * AI Numbers usage: the monthly text allowance, measured per line.
 *
 * The plan sells a line with a bundle of texts. These tests pin what the meter
 * means: only texts on an AI Number count, only the current month counts, and
 * the console and the customer portal read the same allowance from the plan.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-ai-number-usage-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.AGENT_TOOL_KEY = 'test-agent-key';
process.env.ONBOARDING_REQUIRED = 'false';

const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { seedCommerce, planById } = await import('../src/lib/subscriptions.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const { default: aiNumbersRoutes } = await import('../src/routes/ai-numbers.js');
const { default: meRoutes } = await import('../src/routes/me.js');
const { messageUsageByNumber, usageHistory, usageWindow, DEFAULT_INCLUDED_MESSAGES } = await import(
  '../src/lib/ai-number-usage.js'
);

seedCommerce();

const accountId = newId('acc_');
const otherAccountId = newId('acc_');
for (const [id, email] of [
  [accountId, 'meter@example.test'],
  [otherAccountId, 'other@example.test'],
]) {
  db_.run(
    'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
    [id, email, email.split('@')[0], 'x', 'owner', 'staff']
  );
}

const myNumber = newId('num_');
const otherNumber = newId('num_');
for (const [id, e164, owner] of [
  [myNumber, '+14138808180', accountId],
  [otherNumber, '+14135550100', otherAccountId],
]) {
  db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, ?, 'active', ?)", [id, e164, owner]);
}

for (const [id, name, numberId] of [
  [newId('vag_'), 'Reception', myNumber],
  [newId('vag_'), 'Sales', otherNumber],
]) {
  db_.run(
    `INSERT INTO voice_agents (id, name, greeting, number_id, status)
     VALUES (?, ?, 'Thanks for calling.', ?, 'active')`,
    [id, name, numberId]
  );
}

function addText(numberId, direction, sentAt, body = 'hello', status = '') {
  db_.run(
    `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status, sent_at)
     VALUES (?, 'sms', ?, ?, '', '', ?, ?, ?)`,
    [newId('msg_'), direction, numberId, body, status || (direction === 'inbound' ? 'received' : 'sent'), sentAt]
  );
}

const { start } = usageWindow();
const thisMonth = new Date(Date.parse(start) + 3_600_000).toISOString();
const lastMonth = new Date(Date.parse(start) - 86_400_000).toISOString();

// Two in, one out on my line this month; one in last month; five on a line that
// is not mine at all.
addText(myNumber, 'inbound', thisMonth);
addText(myNumber, 'inbound', thisMonth);
addText(myNumber, 'outbound', thisMonth);
// A send the carrier refused is a row, but not a text the line carried.
addText(myNumber, 'outbound', thisMonth, 'refused by the carrier', 'failed');
addText(myNumber, 'inbound', lastMonth, 'before the meter');
for (let i = 0; i < 5; i += 1) addText(otherNumber, 'inbound', thisMonth);

/** The console: staff role decorated, as the other AI Numbers tests do. */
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

/** The portal: a real session, so scope comes from the account's numbers. */
const portal = Fastify();
await portal.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(portal);
portal.setErrorHandler(errorHandler);
await portal.register(meRoutes, { prefix: '/api' });
after(() => portal.close());

test('the plan carries a monthly text allowance', () => {
  // Stored on the plan row, so checkout, the console and the public page read
  // the same number.
  assert.equal(planById('ai-numbers').included_messages, DEFAULT_INCLUDED_MESSAGES);
});

test('usage counts this month on the requested numbers only', () => {
  const usage = messageUsageByNumber([myNumber]);
  assert.deepEqual(
    { sent: usage.get(myNumber).sent, received: usage.get(myNumber).received, total: usage.get(myNumber).total },
    { sent: 1, received: 2, total: 3 },
    'last month, the other line and the carrier-refused send are not counted'
  );
});

test('history keeps one bucket per month, oldest first, with zero months kept', () => {
  const history = usageHistory([myNumber], 6);
  assert.equal(history.length, 6);
  assert.deepEqual(
    history.map((row) => row.total),
    [0, 0, 0, 0, 1, 3],
    'four months with nothing, then last month, then this month'
  );
  const current = history[history.length - 1];
  assert.deepEqual(
    { sent: current.sent, received: current.received, month: current.month },
    { sent: 1, received: 2, month: start.slice(0, 7) },
    'the failed send is not a text the line carried'
  );
  assert.ok(history[0].periodStart < history[1].periodStart, 'buckets run oldest to newest');
  assert.deepEqual(
    usageHistory([], 3).map((row) => row.total),
    [0, 0, 0],
    'a line with no numbers still answers with the months asked for'
  );
});

test('the console reports usage per line and against the allowance', async (t) => {
  const server = await consoleApp(t);
  const response = await server.inject({ method: 'GET', url: '/ai-numbers' });
  assert.equal(response.statusCode, 200, response.payload);

  const body = response.json();
  assert.equal(body.plan.includedMessages, 1000);
  assert.equal(body.usage.total, 8, 'both lines counted across the console');
  assert.equal(body.usage.remaining, 992);

  const mine = body.items.find((row) => row.e164 === '+14138808180');
  assert.equal(mine.usage.total, 3);
  assert.equal(mine.usage.allowance, 1000);
  assert.equal(mine.usage.remaining, 997);

  assert.equal(body.history.length, 6);
  assert.equal(body.history[body.history.length - 1].total, 8, 'every line, this month');
});

test('the portal shows the account its own usage, not the estate\'s', async () => {
  const cookie = `${SESSION_COOKIE}=${signSession({ sub: accountId, role: 'owner', tv: 0 })}`;
  const response = await portal.inject({
    method: 'GET',
    url: '/api/me/ai-numbers',
    headers: { cookie },
  });
  assert.equal(response.statusCode, 200, response.payload);

  const body = response.json();
  assert.equal(body.allowance, 1000);
  assert.deepEqual(
    body.items.map((row) => row.number),
    ['+1 413 880 8180'],
    'only the line this account holds'
  );
  assert.equal(body.items[0].usage.total, 3);
  assert.equal(body.items[0].usage.periodStart, start);
  assert.equal(body.history.length, 6);
  assert.equal(body.history[body.history.length - 1].total, 3, 'only this account\'s line');
  assert.equal(body.history[body.history.length - 2].total, 1);
});

test('a line over its allowance reports the overage instead of a negative remainder', async (t) => {
  const { usageView } = await import('../src/lib/ai-number-usage.js');
  const view = usageView({ sent: 800, received: 400, total: 1200 }, 1000);
  assert.equal(view.remaining, 0);
  assert.equal(view.overage, 200);
  assert.equal(view.percent, 120);
});
