/**
 * Billing suspends a customer, and the console can do it by hand.
 *
 * Three things have to line up or a suspension is only cosmetic:
 *
 *  - the invoice says whether a real account stands behind it, so a demo bill
 *    is not offered buttons that would fail;
 *  - the toggle switches the account off (lines disabled, billing State
 *    suspended) and back on;
 *  - the switch answers the suspended line with the suspension message instead
 *    of ringing a phone or taking a voicemail.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-billing-suspend-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.TELEPHONY_ENABLED = 'false';

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: workspaceRoutes } = await import('../src/routes/workspace.js');
const { generateConfigs } = await import('../src/telephony/provision.js');

const accountId = newId('acc_');
db_.run(
  "INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, 'operator', 'customer')",
  [accountId, 'paying@example.com', 'Paying Customer', 'x']
);

const numberId = newId('num_');
db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, '+14135550100', 'active', ?)", [
  numberId,
  accountId,
]);
const lineId = newId('ext_');
db_.run(
  `INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail, account_id, email)
   VALUES (?, '201', 'Paying Line', ?, 1, 1, ?, 'paying@example.com')`,
  [lineId, numberId, accountId]
);

// A bill for a real account, and one left over from a deleted demo account.
const realInvoice = newId('inv_');
db_.run(
  `INSERT INTO invoices (id, invoice_no, account_name, email, account_id, amount_cents, status, period_start, period_end)
   VALUES (?, 'INV-2026-0100', 'Paying Customer', 'paying@example.com', ?, 2900, 'open', '2026-12-01', '2026-12-31')`,
  [realInvoice, accountId]
);
db_.run(
  `INSERT INTO invoice_items (id, invoice_id, kind, description, quantity, unit_amount_cents, amount_cents)
   VALUES (?, ?, 'plan', 'Plan — Starter', 1, 2900, 2900)`,
  [newId('itm_'), realInvoice]
);
const demoInvoice = newId('inv_');
db_.run(
  `INSERT INTO invoices (id, invoice_no, account_name, email, account_id, amount_cents, status, period_start, period_end)
   VALUES (?, 'INV-2026-0101', 'Demo', 'demo@example.com', 'acc_deleted', 1000, 'draft', '2026-12-01', '2026-12-31')`,
  [demoInvoice]
);

async function app(t) {
  const instance = Fastify();
  instance.decorateRequest('account', null);
  instance.decorate('requireRole', () => async (request) => {
    request.account = { id: 'acc_owner', email: 'owner@test' };
  });
  instance.decorate('authenticateAny', async (request) => {
    request.account = { id: 'acc_owner', email: 'owner@test' };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(workspaceRoutes);
  t.after(() => instance.close());
  return instance;
}

test('an invoice says whether a real account stands behind it', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: '/billing/invoices' });
  assert.equal(response.statusCode, 200, JSON.stringify(response.json()));
  const byNo = new Map(response.json().items.map((row) => [row.invoiceNo, row]));
  assert.equal(byNo.get('INV-2026-0100').billable, true);
  assert.equal(byNo.get('INV-2026-0101').billable, false);
  // A plan line is not a month of rent, so the row must not claim one.
  assert.equal(byNo.get('INV-2026-0100').rentLines, 0);
});

test('the admin panel suspends an account, and the line answers with the message', async (t) => {
  const server = await app(t);
  const suspended = await server.inject({ method: 'POST', url: `/billing/customers/${accountId}/suspend`, payload: {} });
  assert.equal(suspended.statusCode, 200, JSON.stringify(suspended.json()));
  assert.equal(suspended.json().action, 'suspended');

  const line = db_.get('SELECT enabled, suspended_by_billing FROM extensions WHERE id = ?', [lineId]);
  assert.equal(line.enabled, 0);
  assert.equal(line.suspended_by_billing, 1);
  assert.equal(db_.get('SELECT state FROM billing_accounts WHERE email = ?', ['paying@example.com']).state, 'suspended');

  const list = await server.inject({ method: 'GET', url: '/billing/customers' });
  const row = list.json().items.find((entry) => entry.id === accountId);
  assert.equal(row.state, 'suspended');

  // The switch stops serving the number: no ring, no voicemail, the message.
  const configs = generateConfigs();
  const dialplan = configs['extensions.conf'];
  assert.match(dialplan, /\[telno-suspended\]/);
  assert.match(dialplan, /Playback\(\/var\/spool\/asterisk\/telno\/telno-suspension\)/);
  assert.match(dialplan, /Service suspended <- \+14135550100/);
  assert.match(dialplan, /Goto\(telno-suspended,s,1\)/);

  const reinstated = await server.inject({ method: 'POST', url: `/billing/customers/${accountId}/reinstate`, payload: {} });
  assert.equal(reinstated.statusCode, 200, JSON.stringify(reinstated.json()));
  const back = db_.get('SELECT enabled, suspended_by_billing FROM extensions WHERE id = ?', [lineId]);
  assert.equal(back.enabled, 1);
  assert.equal(back.suspended_by_billing, 0);
  assert.equal(db_.get('SELECT state FROM billing_accounts WHERE email = ?', ['paying@example.com']).state, 'current');
  assert.doesNotMatch(generateConfigs()['extensions.conf'], /Service suspended <- \+14135550100/);
});

test('the owner account cannot be suspended from the panel', async (t) => {
  const ownerId = newId('acc_');
  db_.run("INSERT INTO accounts (id, email, name, password_hash, role) VALUES (?, 'owner@example.com', 'Owner', 'x', 'owner')", [
    ownerId,
  ]);
  const server = await app(t);
  const response = await server.inject({ method: 'POST', url: `/billing/customers/${ownerId}/suspend`, payload: {} });
  assert.equal(response.statusCode, 409);
});
