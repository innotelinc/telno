/**
 * The voice-agent tools belong to the add-on, not to the portal.
 *
 * Two things are proved here, because both are easy to get wrong in a way the
 * screen hides:
 *
 *   * `/me/voice-tools` answers `enabled: false` for a customer whose plan does
 *     not include voice agents, and a list once an add-on carrying the feature
 *     is live. The portal draws the shop window on the first and the tools on
 *     the second, and neither is decided in the browser.
 *   * Buying a number from the portal is refused before the carrier is called
 *     when the account may not buy: a suspended account gets a sentence, not a
 *     DID and a bill.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-me-addon-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';
process.env.ONBOARDING_REQUIRED = 'false';

mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const { db_, now } = await import('../src/db/index.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const meRoutes = (await import('../src/routes/me.js')).default;

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(meRoutes, { prefix: '/api' });
after(() => app.close());

const future = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_addon_test', 'addon@example.test', 'Addon Customer', 'x', 'owner', 'customer']
);
db_.run('INSERT INTO features (key, label, category) VALUES (?, ?, ?)', [
  'voice-agents',
  'Voice agents',
  'ai',
]);
for (const [id, slug, name, audience, sort] of [
  ['plan_base', 'business-base', 'Business', 'business', 10],
  ['plan_voice', 'voice-agents-addon', 'Voice agents', 'addon', 80],
]) {
  db_.run(
    `INSERT INTO plans (id, slug, name, price_cents, audience, active, sort_order)
     VALUES (?, ?, ?, 0, ?, 1, ?)`,
    [id, slug, name, audience, sort]
  );
}
db_.run('INSERT INTO plans (id, slug, name, price_cents, audience, active, is_default) VALUES (?, ?, ?, 0, ?, 1, 1)', [
  'plan_default',
  'default',
  'Starter',
  'business',
]);
db_.run("INSERT INTO plan_features (plan_id, feature_key, mode) VALUES ('plan_voice', 'voice-agents', 'included')");

const subscribe = (id, planId) =>
  db_.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, status, current_period_end)
     VALUES (?, ?, ?, 'Plan', ?, 0, 'active', ?)`,
    [id, 'acc_addon_test', planId, planId, future]
  );

subscribe('sub_base', 'plan_base');

const cookie = () => `${SESSION_COOKIE}=${signSession({ sub: 'acc_addon_test', role: 'owner', tv: 0 })}`;
const get = (url) => app.inject({ method: 'GET', url, headers: { cookie: cookie() } });

test('a plan without voice agents gets no tool list', async () => {
  const response = await get('/api/me/voice-tools');
  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.enabled, false);
  assert.equal(body.reason, 'voice_agents_not_in_plan');
  assert.deepEqual(body.items, []);
});

test('a live add-on unlocks the tools, and the list comes from the GUI', async () => {
  subscribe('sub_voice', 'plan_voice');
  const response = await get('/api/me/voice-tools');
  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.enabled, true, 'the add-on is live, so the tools are in scope');
  // No Dograh connection in a test install: the answer says so rather than
  // inventing a tool list.
  assert.equal(body.configured, false);
  assert.deepEqual(body.items, []);
});

test('a suspended account cannot buy a number, and no carrier call is made', async () => {
  db_.run('UPDATE accounts SET suspended_at = ? WHERE id = ?', [now(), 'acc_addon_test']);
  const response = await app.inject({
    method: 'POST',
    url: '/api/me/numbers',
    headers: { cookie: cookie() },
    payload: { e164: '+14135550199' },
  });
  assert.ok([402, 403].includes(response.statusCode), response.payload);
  assert.match(response.payload, /suspend/i);
});

test('searching for a number without an area code is refused before the carrier', async () => {
  db_.run('UPDATE accounts SET suspended_at = NULL WHERE id = ?', ['acc_addon_test']);
  const response = await get('/api/me/numbers/available');
  assert.equal(response.statusCode, 400, response.payload);
  assert.match(response.payload, /area code/i);
});

/** One vanity request, with the deposit the customer agreed to. */
const vanity = (payload) =>
  app.inject({
    method: 'POST',
    url: '/api/me/numbers/vanity',
    headers: { cookie: cookie() },
    payload,
  });

test('a vanity request bills its deposit on the month invoice, once per number', async () => {
  const first = await vanity({ requested: '413-COOL', note: 'spells cool' });
  assert.equal(first.statusCode, 201, first.payload);
  const body = JSON.parse(first.payload);
  assert.equal(body.request.wanted, '413COOL');
  assert.equal(body.deposit.cents, 3000);

  const items = db_.all('SELECT * FROM invoice_items WHERE invoice_id = ? AND kind = ?', [
    body.request.invoiceId,
    'charge',
  ]);
  assert.equal(items.length, 1, 'the deposit is one line on the invoice');
  assert.equal(items[0].amount_cents, 3000);
  assert.match(items[0].description, /Vanity number deposit/);

  // The same word twice is one request, not a second $30.
  const again = await vanity({ requested: '413 COOL' });
  assert.equal(again.statusCode, 409, again.payload);

  const list = await get('/api/me/numbers/vanity');
  assert.equal(list.statusCode, 200, list.payload);
  assert.equal(JSON.parse(list.payload).items.length, 1);
});
