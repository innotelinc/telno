/**
 * Rent is part of the number, and it can be corrected where it is read.
 *
 * A DID bought from the carrier carries a price that the bill is built from. An
 * operator who typed the wrong figure — or inherited a row with no figure at all
 * — should not need a database session to fix it, so the number patch accepts
 * the price and books it into the current month in the same action.
 *
 * What is asserted here is the booking, not the field: the month's row is
 * created when there was none, rewritten while it is still pending, and voided
 * when the line is set back to costing nothing.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-number-rent-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.TELEPHONY_ENABLED = 'false';
process.env.TELEPHONY_SIMULATE = 'true';

const Fastify = (await import('fastify')).default;
const { db_, newId, now } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { monthPeriod } = await import('../src/lib/rentals.js');
const { default: registryRoutes } = await import('../src/routes/registry.js');

const numberId = newId('num_');
db_.run(
  `INSERT INTO numbers (id, e164, status, provider, provider_ref, rented_at, monthly_cost_cents, cost_currency)
   VALUES (?, '+14132643964', 'active', 'voipms', '4132643964', ?, 0, 'USD')`,
  [numberId, now()]
);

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

const chargesFor = (period) =>
  db_.all('SELECT * FROM number_charges WHERE number_id = ? AND period = ?', [numberId, period]);

test('setting a price books this month, and correcting it rewrites that month', async (t) => {
  const server = await app(t);
  const period = monthPeriod();

  const first = await server.inject({
    method: 'PATCH',
    url: `/numbers/${numberId}`,
    payload: { monthlyCostCents: 85 },
  });
  assert.equal(first.statusCode, 200, JSON.stringify(first.json()));
  assert.equal(first.json().number.monthlyCostCents, 85);
  assert.equal(first.json().rent?.amountCents, 85);
  assert.equal(first.json().rent?.period, period);

  let rows = chargesFor(period);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].amount_cents, 85);
  assert.equal(rows[0].status, 'pending');

  const second = await server.inject({
    method: 'PATCH',
    url: `/numbers/${numberId}`,
    payload: { monthlyCostCents: 120 },
  });
  assert.equal(second.statusCode, 200, JSON.stringify(second.json()));

  rows = chargesFor(period);
  assert.equal(rows.length, 1, 'the same month is one row, not two');
  assert.equal(rows[0].amount_cents, 120);
});

test('a line set back to costing nothing has this month voided, not billed at zero', async (t) => {
  const server = await app(t);
  const period = monthPeriod();

  const response = await server.inject({
    method: 'PATCH',
    url: `/numbers/${numberId}`,
    payload: { monthlyCostCents: 0 },
  });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));
  assert.equal(response.json().number.monthlyCostCents, 0);
  assert.equal(response.json().rent, null);

  const rows = chargesFor(period);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'void');
});
