/**
 * Pre-built voice agent templates are priced add-ons that become agents.
 *
 * Proves the whole path: the starter templates seed with linked add-on plans,
 * a template price edit moves its plan price, a customer subscription to the
 * add-on marks the template owned in My Telno, and using it creates a draft
 * voice agent on the account.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-voice-templates-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';
process.env.ONBOARDING_REQUIRED = 'false';
process.env.STRIPE_SECRET_KEY = '';
process.env.PAYMENTS_ENABLED = 'false';

mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const { db_, newId } = await import('../src/db/index.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const { seedCommerce } = await import('../src/lib/subscriptions.js');
const {
  listAdminTemplates,
  saveVoiceTemplate,
  retireVoiceTemplate,
  templateCatalogFor,
  templateFeatureKey,
  templatePlanSlug,
  templateView,
} = await import('../src/lib/voice-templates.js');
const { entitlementFor, planById } = await import('../src/lib/subscriptions.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const meRoutes = (await import('../src/routes/me.js')).default;
const portalRoutes = (await import('../src/routes/portal.js')).default;

seedCommerce();

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(meRoutes, { prefix: '/api' });
await app.register(portalRoutes, { prefix: '/api' });
after(() => app.close());

const future = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_tpl_customer', 'tpl@example.test', 'Template Customer', 'x', 'owner', 'customer']
);
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_tpl_staff', 'tpl-staff@example.test', 'Template Staff', 'x', 'owner', 'staff']
);
const basePlan = db_.get("SELECT * FROM plans WHERE slug = 'business'");
db_.run(
  `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, status, current_period_end)
   VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
  ['sub_tpl_base', 'acc_tpl_customer', basePlan.id, basePlan.name, basePlan.slug, basePlan.price_cents, future]
);

const customerCookie = () =>
  `${SESSION_COOKIE}=${signSession({ sub: 'acc_tpl_customer', role: 'owner', tv: 0 })}`;
const staffCookie = () => `${SESSION_COOKIE}=${signSession({ sub: 'acc_tpl_staff', role: 'owner', tv: 0 })}`;

test('starter templates seed with an add-on plan and feature each', () => {
  const items = listAdminTemplates();
  assert.ok(items.length >= 5, 'starter templates seeded');
  const reception = items.find((item) => item.slug === 'receptionist');
  assert.ok(reception, 'receptionist template exists');
  assert.equal(reception.planSlug, templatePlanSlug('receptionist'));
  assert.equal(reception.featureKey, templateFeatureKey('receptionist'));
  assert.ok(reception.priceCents > 0, 'receptionist is priced');
  const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [reception.planSlug]);
  assert.ok(plan, 'add-on plan exists');
  assert.equal(plan.audience, 'addon');
  assert.equal(plan.price_cents, reception.priceCents);
  const feature = db_.get('SELECT * FROM features WHERE key = ?', [reception.featureKey]);
  assert.ok(feature, 'add-on feature exists');
  assert.equal(feature.addon, 1);
});

test('editing a template price moves its add-on plan price', () => {
  const reception = listAdminTemplates().find((item) => item.slug === 'receptionist');
  const saved = saveVoiceTemplate({ priceCents: 2500, tagline: 'A better front desk.' }, { id: reception.id });
  assert.equal(saved.priceCents, 2500);
  const plan = planById(templatePlanSlug('receptionist'));
  assert.equal(plan.price_cents, 2500);
  assert.equal(plan.name, 'Receptionist template');
});

test('the admin routes require staff and expose the templates', async () => {
  const denied = await app.inject({ method: 'GET', url: '/api/templates', headers: { cookie: customerCookie() } });
  assert.ok([401, 403].includes(denied.statusCode), denied.payload);
  const allowed = await app.inject({ method: 'GET', url: '/api/templates', headers: { cookie: staffCookie() } });
  assert.equal(allowed.statusCode, 200, allowed.payload);
  const body = JSON.parse(allowed.payload);
  assert.ok(body.items.some((item) => item.slug === 'receptionist'));
});

test('a customer cannot use a template before buying its add-on', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/me/templates/receptionist/use',
    headers: { cookie: customerCookie() },
    payload: {},
  });
  assert.equal(response.statusCode, 403, response.payload);
  assert.match(response.payload, /buy this template/i);
});

test('purchase with card payment off explains why instead of failing silently', async () => {
  const response = await app.inject({
    method: 'POST',
    url: '/api/me/templates/receptionist/purchase',
    headers: { cookie: customerCookie() },
    payload: {},
  });
  assert.equal(response.statusCode, 400, response.payload);
  assert.match(response.payload, /card payment is not switched on/i);
});

test('a live add-on subscription unlocks the template and creates a draft agent', async () => {
  const templatePlan = planById(templatePlanSlug('receptionist'));
  db_.run(
    `INSERT INTO subscriptions (id, account_id, plan_id, plan_name, plan_slug, price_cents, status, current_period_end)
     VALUES (?, ?, ?, ?, ?, ?, 'active', ?)`,
    ['sub_tpl_addon', 'acc_tpl_customer', templatePlan.id, templatePlan.name, templatePlan.slug, templatePlan.price_cents, future]
  );

  const me = await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: customerCookie() } });
  assert.equal(me.statusCode, 200, me.payload);
  const meBody = JSON.parse(me.payload);
  const catalog = meBody.templates.find((item) => item.slug === 'receptionist');
  assert.ok(catalog, 'template appears in My Telno');
  assert.equal(catalog.owned, true, 'the add-on makes the template owned');
  assert.equal(catalog.priceCents, 2500);
  assert.equal(meBody.addonPlans.some((plan) => plan.slug === templatePlanSlug('receptionist')), false);

  const used = await app.inject({
    method: 'POST',
    url: '/api/me/templates/receptionist/use',
    headers: { cookie: customerCookie() },
    payload: { name: 'Front desk' },
  });
  assert.equal(used.statusCode, 201, used.payload);
  const created = JSON.parse(used.payload);
  assert.equal(created.agent.name, 'Front desk');
  assert.equal(created.agent.status, 'draft');
  assert.equal(created.agent.fromTemplate, true);
  const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [created.agent.id]);
  assert.equal(row.account_id, 'acc_tpl_customer');
  assert.equal(row.template_id, catalog.id);
  assert.match(row.greeting, /How can I help/);

  const list = await app.inject({ method: 'GET', url: '/api/me/agents', headers: { cookie: customerCookie() } });
  assert.equal(list.statusCode, 200, list.payload);
  assert.ok(JSON.parse(list.payload).items.some((agent) => agent.id === created.agent.id));
});

test('retiring a template stops new sales but keeps existing buyers entitled', () => {
  const retired = retireVoiceTemplate('receptionist');
  assert.equal(retired.active, false);
  assert.equal(retired.onSale, false);
  assert.equal(planById(templatePlanSlug('receptionist')).active, 0);
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_tpl_customer']);
  const entitlement = entitlementFor(account);
  assert.ok(entitlement.features.includes(templateFeatureKey('receptionist')));
  const catalog = templateCatalogFor(account, entitlement);
  assert.equal(catalog.some((item) => item.slug === 'receptionist'), false, 'retired template leaves the shop');
  // Put it back for the next run.
  const saved = saveVoiceTemplate({ active: 1 }, { id: retired.id });
  assert.equal(saved.onSale, true);
});
