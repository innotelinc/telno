/**
 * Add-ons are sold one capability at a time, and only where the plan lacks it.
 *
 * Two things are proved here because both are easy to get wrong quietly:
 *
 *  * Every feature flagged as an add-on in the catalogue has a plan of its own,
 *    with a price and that single capability — an add-on with no plan is a
 *    price a customer can never be charged.
 *  * An offer is filtered by what the customer already holds: a Business plan
 *    already includes campaigns and grading, so neither may appear as an
 *    add-on there, while the capabilities it does not include must.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-addons-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { addonOffersFor, featuresForPlan, listFeatures, planById, publicPricing, seedCommerce } = await import(
  '../src/lib/subscriptions.js'
);

seedCommerce();

const featureKeys = (slug) => featuresForPlan(planById(slug).id).map((feature) => feature.key);

test('every add-on capability is its own plan, priced and on sale', () => {
  const addonFeatures = listFeatures().filter((feature) => feature.addon);
  assert.ok(addonFeatures.length >= 6, 'the catalogue marks the add-on capabilities');

  for (const feature of addonFeatures) {
    const plan = planById(feature.key);
    assert.ok(plan, `${feature.key} should have an add-on plan`);
    assert.equal(plan.audience, 'addon', `${feature.key} must sit on the add-on shelf`);
    assert.ok(plan.price_cents > 0, `${feature.key} should carry a price`);
    assert.deepEqual(featureKeys(feature.key), [feature.key], `${feature.key} should add exactly that capability`);
    assert.ok(
      publicPricing().addonPlans.some((row) => row.slug === feature.key),
      `${feature.key} should reach the public catalogue`
    );
  }
});

test('an add-on is offered only where the plan does not already include it', () => {
  const business = featureKeys('business');
  const offered = addonOffersFor(business).map((plan) => plan.slug);

  for (const included of ['voice-agents', 'campaigns', 'ai-grading']) {
    assert.ok(!offered.includes(included), `${included} is already in Business and must not be offered`);
  }
  for (const missing of ['marketing-autopilot', 'rostering', 'recording']) {
    assert.ok(offered.includes(missing), `${missing} is not in Business and should be offered`);
  }
});

test('a plan that holds every capability is offered no add-on at all', () => {
  const everything = listFeatures().map((feature) => feature.key);
  assert.deepEqual(addonOffersFor(everything), []);
});
