/**
 * AI Numbers: the plan an AI agent's line is sold on.
 *
 * The catalog is the product page, the checkout and the entitlement source at
 * once, so this pins the three things a customer is buying: the name and price,
 * the featured placement, and a feature list that includes the agent number.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.DB_FILE = join(mkdtempSync(join(tmpdir(), 'telno-ai-numbers-')), 'test.db');

const { getDb } = await import('../src/db/index.js');
const { seedCommerce, publicPricing, listPlans, planById } = await import('../src/lib/subscriptions.js');

getDb();
seedCommerce();

test('AI Numbers is seeded, priced and on the public catalog', () => {
  const plan = publicPricing().plans.find((row) => row.slug === 'ai-numbers');
  assert.ok(plan, 'the plan is on sale');
  assert.equal(plan.name, 'AI Numbers');
  assert.equal(plan.priceCents, 3900);
  // The bundle is part of the product: a line for an agent texts.
  assert.equal(plan.includedMessages, 1000);
  assert.equal(plan.currency, 'USD');
  assert.equal(plan.interval, 'month');
  assert.equal(plan.audience, 'business');
  assert.equal(plan.featured, true);
  assert.ok(
    plan.features.some((feature) => feature.key === 'ai-numbers'),
    'the plan carries the AI agent number feature'
  );
});

test('a featured plan leads the catalog without becoming the signup default', () => {
  assert.equal(listPlans({ activeOnly: true })[0].slug, 'ai-numbers');
  // "Prominent" is not "everybody's default": Business stays the plan an
  // account with no subscription lands on.
  assert.equal(planById('business').is_default, 1);
  assert.equal(planById('ai-numbers').is_default, 0);
});
