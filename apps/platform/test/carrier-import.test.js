/**
 * The carrier's numbers are ours whether or not the console knows about them.
 *
 * Import is what closes that gap: it reads VoIP.ms' inventory and creates the
 * missing rows in the pool. The money follows the row — assigning puts this
 * month's rent on the customer, releasing takes it off their unpaid bill, and
 * the platform keeps its own cost. Both are tested here, because a number that
 * changes hands but not bills is an invoice nobody can explain.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-carrier-import-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.VOIPMS_API_USERNAME = 'api-user';
process.env.VOIPMS_API_PASSWORD = 'api-pass';

const DID = '+14155550199';

/** The two reads an import performs, and a balance check for the page. */
const voipms = createServer((request, response) => {
  const url = new URL(request.url, 'http://stub');
  const method = url.searchParams.get('method');
  const json = (payload) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(payload));
  };
  if (method === 'getDIDsInfo') {
    return json({
      status: 'success',
      dids: [{ did: '4155550199', description: 'San Francisco, CA', next_billing: '2026-12-20' }],
    });
  }
  if (method === 'getBalance') {
    return json({ status: 'success', balance: { current_balance: '42.50', currency: 'USD' } });
  }
  return json({ status: 'success' });
});
await new Promise((resolve) => voipms.listen(0, '127.0.0.1', resolve));
// Before the carrier module is imported: config reads the URL once, at boot.
process.env.VOIPMS_API_URL = `http://127.0.0.1:${voipms.address().port}/rest.php`;

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: carrierRoutes } = await import('../src/routes/carriers.js');
const { assignNumberBilling, releaseNumberBilling } = await import('../src/lib/number-lifecycle.js');
const { monthPeriod } = await import('../src/lib/rentals.js');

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
  await instance.register(carrierRoutes);
  t.after(() => instance.close());
  return instance;
}

test('a purchased number the platform has never seen is imported once, into the pool', async (t) => {
  const server = await app(t);

  const first = await server.inject({
    method: 'POST',
    url: '/provider/voipms/inventory/import',
    payload: { monthlyCostCents: 250 },
  });
  assert.equal(first.statusCode, 200, JSON.stringify(first.json()));
  assert.equal(first.json().imported.length, 1);
  assert.equal(first.json().imported[0].e164, DID);
  assert.equal(first.json().imported[0].accountId, '');
  assert.match(first.json().message, /imported into the pool/);

  const row = db_.get('SELECT * FROM numbers WHERE e164 = ?', [DID]);
  assert.equal(row.provider, 'voipms');
  assert.equal(row.status, 'active');
  assert.equal(row.visibility, 'unlisted');
  assert.ok(row.rented_at, 'the carrier has been billing it, so it is a rental');
  assert.ok(row.next_billing_at?.startsWith('2026-12-20'));
  const charge = db_.get('SELECT * FROM number_charges WHERE number_id = ? AND period = ?', [
    row.id,
    monthPeriod(),
  ]);
  assert.ok(charge, 'the month it is held in is rent that is owed');
  assert.equal(charge.account_id, null, 'in the pool until somebody is assigned');

  const second = await server.inject({
    method: 'POST',
    url: '/provider/voipms/inventory/import',
    payload: { monthlyCostCents: 250 },
  });
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().imported.length, 0);
  assert.equal(second.json().skipped.length, 1);
  assert.equal(db_.all('SELECT id FROM numbers WHERE e164 = ?', [DID]).length, 1);
});

test('assigning a number puts its rent on the customer; releasing takes it off their unpaid bill', async (t) => {
  const accountId = newId('acc_');
  db_.run(
    "INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, 'x', 'viewer', 'customer')",
    [accountId, 'customer@example.com', 'Customer']
  );
  const number = db_.get('SELECT * FROM numbers WHERE e164 = ?', [DID]);

  const assigned = assignNumberBilling(number.id, accountId);
  assert.equal(assigned.charges, 1);
  const charge = db_.get('SELECT * FROM number_charges WHERE number_id = ? AND period = ?', [
    number.id,
    monthPeriod(),
  ]);
  assert.equal(charge.account_id, accountId);
  assert.equal(charge.amount_cents, 250);

  const invoiceId = newId('inv_');
  db_.run(
    `INSERT INTO invoices (id, invoice_no, account_name, email, account_id, period_start, period_end,
                           amount_cents, status)
     VALUES (?, ?, 'Customer', 'customer@example.com', ?, '2026-12-01', '2026-12-31', 250, 'open')`,
    [invoiceId, `INV-TEST-${Date.now()}`, accountId]
  );
  db_.run(
    `INSERT INTO invoice_items (id, invoice_id, kind, description, quantity, unit_amount_cents,
                               amount_cents, number_id, period)
     VALUES (?, ?, 'number_rent', 'Number rent', 1, 250, 250, ?, ?)`,
    [newId('itm_'), invoiceId, number.id, monthPeriod()]
  );
  db_.run("UPDATE number_charges SET status = 'invoiced', invoice_id = ? WHERE id = ?", [invoiceId, charge.id]);
  db_.run('UPDATE invoices SET amount_cents = 250 WHERE id = ?', [invoiceId]);

  const released = releaseNumberBilling(number.id);
  assert.equal(released.charges, 1, 'the pending rent leaves the account');
  assert.equal(released.invoiceLines, 1, 'the unpaid bill loses the line');
  assert.equal(released.invoices, 1);

  const afterCharge = db_.get('SELECT * FROM number_charges WHERE id = ?', [charge.id]);
  assert.equal(afterCharge.account_id, null, 'the platform still owes the carrier');
  assert.equal(afterCharge.status, 'pending', 'it is no longer billed to anybody');
  assert.equal(
    db_.all('SELECT id FROM invoice_items WHERE invoice_id = ?', [invoiceId]).length,
    0,
    'the customer is not asked for a number they no longer hold'
  );
  assert.equal(db_.get('SELECT amount_cents FROM invoices WHERE id = ?', [invoiceId]).amount_cents, 0);
});

test.after(() => new Promise((resolve) => voipms.close(resolve)));
