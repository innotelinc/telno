/**
 * The internal staff plan, and the two ways a mailbox is reached.
 *
 * The Staff plan is comped, not sold: unlimited calling and every feature,
 * including the add-ons, and never on a pricing page. A mailbox is reached by a
 * provider sign-in named after its address, or by an app password for clients
 * that cannot speak OAuth.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-staff-plan-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ONBOARDING_REQUIRED = 'false';
process.env.STALWART_ADMIN_USER = '';
process.env.STALWART_ADMIN_PASSWORD = '';
process.env.AUTHENTIK_TOKEN = '';

const { db_ } = await import('../src/db/index.js');
const {
  seedCommerce,
  publicPricing,
  entitlementFor,
  planById,
  featuresForPlan,
  listPlans,
} = await import('../src/lib/subscriptions.js');
const { ensureMailboxIdentity } = await import('../src/lib/authentik.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const meRoutes = (await import('../src/routes/me.js')).default;

seedCommerce();
after(() => db_.run('DELETE FROM accounts'));

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_staff_plan', 'staff-plan@example.test', 'Staff Plan', 'x', 'owner', 'customer']
);

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(meRoutes, { prefix: '/api' });
after(() => app.close());

const cookie = () =>
  `${SESSION_COOKIE}=${signSession({ sub: 'acc_staff_plan', role: 'owner', tv: 0 })}`;

test('the staff plan is free, unlimited and carries every feature', () => {
  const plan = planById('staff');
  assert.ok(plan, 'the staff plan should be seeded');
  assert.equal(plan.internal, 1);
  assert.equal(plan.price_cents, 0);
  assert.equal(plan.minutes_unlimited, 1);

  const features = featuresForPlan(plan.id).map((feature) => feature.key);
  for (const key of [
    'calling',
    'voicemail',
    'fax',
    'sms',
    'video-calling',
    'encrypted-media',
    'secure-messaging',
    // The add-ons are included: an internal plan is not an upsell.
    'voice-agents',
    'ai-grading',
    'campaigns',
    'recording',
  ]) {
    assert.ok(features.includes(key), `${key} should be included`);
  }
});

test('the staff plan is never sold', () => {
  assert.equal(publicPricing().plans.some((plan) => plan.slug === 'staff'), false);
  assert.equal(listPlans().some((plan) => plan.slug === 'staff'), true);
});

test('the promotion plan grants every service and is assigned, not sold', () => {
  const plan = planById('promotion');
  assert.ok(plan, 'the promotion plan should be seeded');
  assert.equal(plan.internal, 1);
  assert.equal(plan.price_cents, 0);
  const features = featuresForPlan(plan.id).map((feature) => feature.key);
  for (const key of ['calling', 'voicemail', 'fax', 'sms', 'video-calling', 'scif', 'voice-agents']) {
    assert.ok(features.includes(key), `promotion should include ${key}`);
  }
  assert.equal(publicPricing().plans.some((row) => row.slug === 'promotion'), false);
});

test('voice agents ship on every base plan and are priced as an add-on', () => {
  for (const plan of listPlans()) {
    if (plan.audience === 'addon') continue;
    assert.ok(
      plan.features.some((feature) => feature.key === 'voice-agents'),
      `${plan.slug} should include voice agents`
    );
  }
  const addon = planById('voice-agents');
  assert.ok(addon.price_cents > 0, 'the add-on keeps a price in the catalogue');
});

test('a staff subscription unlocks every feature for the customer on it', () => {
  const plan = planById('staff');
  db_.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, currency,
                                interval, seats, status)
     VALUES (?, ?, ?, ?, ?, 0, 'USD', 'month', 1, 'active')`,
    ['sub_staff_plan', 'acc_staff_plan', plan.id, plan.name, plan.slug]
  );
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_staff_plan']);
  const entitlement = entitlementFor(account);
  assert.equal(entitlement.active, true);
  assert.ok(entitlement.features.includes('voice-agents'));
  assert.equal(entitlement.subscription.planSlug, 'staff');
});

test('an account can opt out of voice agents and lose nothing else', () => {
  db_.run('UPDATE accounts SET voice_agents_opt_out = 1 WHERE id = ?', ['acc_staff_plan']);
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_staff_plan']);
  const entitlement = entitlementFor(account);
  assert.equal(entitlement.features.includes('voice-agents'), false);
  assert.equal(entitlement.features.includes('calling'), true);
  db_.run('UPDATE accounts SET voice_agents_opt_out = 0 WHERE id = ?', ['acc_staff_plan']);
});

test('a mailbox with no mail server yet refuses an app password instead of inventing one', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/me/mailbox/app-passwords',
    headers: { cookie: cookie() },
    payload: { description: 'Phone' },
  });
  assert.equal(response.statusCode, 400, response.payload);
  assert.match(response.payload, /no Telno mailbox on the mail server/i);
});

test('without an identity provider token there is no sign-in to create', async () => {
  const result = await ensureMailboxIdentity('4132951200@telno.tel', 'Grandmas Place Inc');
  assert.deepEqual(result, { ok: false, reason: 'not_configured' });
});
