/**
 * Magnate owns the commercial catalog, so a plan saved here is only really
 * saved once Magnate has it.
 *
 * These tests drive the real sync against a stand-in admin API and assert the
 * two things that are easy to get wrong: a slug matches an existing plan (so a
 * re-save updates instead of duplicating), and a price the operator never set
 * is sent as zero rather than invented.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-magnate-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
// The old webhook address is accepted on purpose: the catalog lives at
// /api/admin/plans on the same host, and a stale value must not break a save.
process.env.MAGNATE_API_URL = 'https://magnate.test/api/webhook';
process.env.MAGNATE_API_TOKEN = 'mag_admin_test';

const { db_ } = await import('../src/db/index.js');
const { savePlan, syncPlanToMagnate } = await import('../src/lib/subscriptions.js');

const sent = [];
let catalog = [];

global.fetch = async (url, init = {}) => {
  const method = init.method || 'GET';
  sent.push({ url: String(url), method, body: init.body ? JSON.parse(init.body) : null });
  const reply = (status, payload) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
  if (method === 'GET') return reply(200, { plans: catalog });
  if (method === 'POST') {
    const plan = { id: 1064, ...JSON.parse(init.body) };
    catalog.push(plan);
    return reply(201, { plan });
  }
  const id = Number(String(url).split('/').pop());
  return reply(200, { plan: { id, ...JSON.parse(init.body) } });
};

db_.run(
  "INSERT INTO features (key, label, description) VALUES (?, ?, ?)",
  ['carrier-fax', 'Carrier fax', 'Send and receive faxes over a real DID']
);

test('a new plan is created under the telno service with a monthly-only price', async () => {
  const plan = savePlan({
    slug: 'starter',
    name: 'Starter',
    tagline: 'Everything a small office needs',
    priceCents: 4900,
    interval: 'month',
    audience: 'business',
    active: 1,
  });
  const result = await syncPlanToMagnate(plan);

  assert.equal(result.ok, true);
  assert.equal(result.action, 'created');
  const create = sent.at(-1);
  assert.equal(create.method, 'POST');
  assert.equal(create.url, 'https://magnate.test/api/admin/plans');
  assert.equal(create.body.slug, 'starter');
  assert.equal(create.body.service, 'telno');
  assert.equal(create.body.priceMonthlyCents, 4900);
  assert.equal(create.body.priceYearlyCents, 0, 'a monthly plan must not invent an annual price');
  assert.equal(create.body.description, 'Everything a small office needs');
  assert.deepEqual(create.body.features, []);
  assert.equal(create.body.active, true);
});

test('a plan Magnate already holds is updated by slug, not created twice', async () => {
  catalog = [{ id: 1057, slug: 'starter', service: 'telno' }];
  const plan = savePlan(
    { slug: 'starter', name: 'Starter', tagline: 'Now with more minutes', priceCents: 5900, interval: 'month' },
    { id: 'starter' }
  );
  const result = await syncPlanToMagnate(plan);

  assert.equal(result.ok, true);
  assert.equal(result.action, 'updated');
  assert.equal(result.id, 1057);
  const update = sent.at(-1);
  assert.equal(update.method, 'PUT');
  assert.equal(update.url, 'https://magnate.test/api/admin/plans/1057');
  assert.equal(update.body.priceMonthlyCents, 5900);
});

test('an annual plan sends its price as yearly and monthly as zero', async () => {
  catalog = [];
  const plan = savePlan({
    slug: 'annual',
    name: 'Annual',
    priceCents: 49000,
    interval: 'year',
    active: 0,
  });
  await syncPlanToMagnate(plan);
  const body = sent.at(-1).body;
  assert.equal(body.priceMonthlyCents, 0);
  assert.equal(body.priceYearlyCents, 49000);
  assert.equal(body.active, false);
});

test('a feature description becomes a bullet, and a missing token refuses to push', async () => {
  catalog = [];
  const plan = savePlan({
    slug: 'with-feature',
    name: 'With feature',
    priceCents: 9900,
    interval: 'month',
  });
  db_.run("INSERT OR IGNORE INTO plan_features (plan_id, feature_key, mode) VALUES (?, ?, 'included')", [
    plan.id,
    'carrier-fax',
  ]);
  const fresh = (await import('../src/lib/subscriptions.js')).planById(plan.id);
  await syncPlanToMagnate(fresh);
  assert.deepEqual(sent.at(-1).body.features, ['Send and receive faxes over a real DID']);

  delete process.env.MAGNATE_API_TOKEN;
  const refused = await syncPlanToMagnate(fresh);
  process.env.MAGNATE_API_TOKEN = 'mag_admin_test';
  assert.deepEqual(refused, { ok: false, error: 'magnate_token_missing' });
});
