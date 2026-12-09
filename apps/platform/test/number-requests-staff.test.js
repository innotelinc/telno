/**
 * A vanity request is answered from the console, and the money follows.
 *
 * The customer paid a deposit when they asked, so both answers have to settle
 * it on the bill that charged it:
 *
 *   * fulfilled — the carrier is ordered, the DID becomes a line on the
 *     account, and the deposit turns into a discount on the same invoice;
 *   * declined — nothing is bought, and the deposit is credited back.
 *
 * Neither may happen twice: a second click, or a decline after a fulfil, must
 * not buy two numbers or credit money the customer only paid once. The carrier
 * here is a local stub, so what is asserted is this platform's side of the
 * bargain: what it orders, what it writes, and what the invoice then says.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The carrier, stood in for: orderDID succeeds the way VoIP.ms does, and
// getDIDsInfo describes the DID that was just bought.
const ordered = [];
const carrier = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  const method = url.searchParams.get('method');
  const did = url.searchParams.get('did') || '';
  ordered.push({ method, did });
  const body =
    method === 'orderDID'
      ? { status: 'success', did }
      : method === 'getDIDsInfo'
        ? {
            status: 'success',
            dids: [{ did: `+1${did}`, description: 'Springfield', billing_type: 2, next_billing: '2027-01-09' }],
          }
        : { status: 'success' };
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
});
await new Promise((resolve) => carrier.listen(0, '127.0.0.1', resolve));
after(() => carrier.close());

const dataDir = mkdtempSync(join(tmpdir(), 'telno-number-requests-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';
process.env.ONBOARDING_REQUIRED = 'false';
process.env.TELEPHONY_ENABLED = 'false';
process.env.VOIPMS_API_URL = `http://127.0.0.1:${carrier.address().port}/rest.php`;
process.env.VOIPMS_API_USERNAME = 'test-user';
process.env.VOIPMS_API_PASSWORD = 'test-pass';
process.env.VOIPMS_ROUTING = 'account:test_telno';
process.env.VOIPMS_DID_MONTHLY_CENTS = '85';

// The generated switch files want TLS material; nothing here reads them.
mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { monthPeriod } = await import('../src/lib/rentals.js');
const { default: workspaceRoutes } = await import('../src/routes/workspace.js');

const accountId = 'acc_vanity_test';
const invoiceId = 'inv_vanity_test';
db_.run(
  "INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, 'x', 'owner', 'customer')",
  [accountId, 'vanity@example.test', 'Vanity Customer']
);
db_.run(
  `INSERT INTO invoices
     (id, invoice_no, account_name, email, account_id, amount_cents, status, period_start, period_end, rent_period)
   VALUES (?, 'INV-2026-0200', 'Vanity Customer', 'vanity@example.test', ?, 8900, 'open',
           '2026-12-01', '2026-12-31', ?)`,
  [invoiceId, accountId, monthPeriod()]
);
const addLine = (kind, description, amountCents) =>
  db_.run(
    `INSERT INTO invoice_items (id, invoice_id, kind, description, quantity, unit_amount_cents, amount_cents)
     VALUES (?, ?, ?, ?, 1, ?, ?)`,
    [newId('itm_'), invoiceId, kind, description, amountCents, amountCents]
  );
addLine('plan', 'Plan — Business', 2900);
addLine('charge', 'Vanity number deposit — 413 COOL', 3000);
addLine('charge', 'Vanity number deposit — 413 NOPE', 3000);

const ask = (id, requested, wanted) =>
  db_.run(
    `INSERT INTO number_requests (id, account_id, requested, wanted, deposit_cents, currency, status, invoice_id)
     VALUES (?, ?, ?, ?, 3000, 'USD', 'requested', ?)`,
    [id, accountId, requested, wanted, invoiceId]
  );
ask('nvr_cool', '413-COOL', '413COOL');
ask('nvr_nope', '413-NOPE', '413NOPE');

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

const invoiceAmount = () => db_.get('SELECT amount_cents FROM invoices WHERE id = ?', [invoiceId]).amount_cents;
const discountLines = () =>
  db_.all("SELECT * FROM invoice_items WHERE invoice_id = ? AND kind = 'discount' ORDER BY created_at, id", [invoiceId]);
const requestRow = (id) => db_.get('SELECT * FROM number_requests WHERE id = ?', [id]);

/** Run one call while collecting the notices the console channel logs. */
async function withNotices(fn) {
  const captured = [];
  const original = console.log;
  console.log = (...args) => captured.push(args.map(String).join(' '));
  try {
    const result = await fn();
    return { result, notices: captured.join('\n') };
  } finally {
    console.log = original;
  }
}

test('the queue lists every request with the account that made it', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: '/number-requests' });
  assert.equal(response.statusCode, 200, response.payload);
  const body = response.json();
  assert.equal(body.items.length, 2);
  const cool = body.items.find((row) => row.id === 'nvr_cool');
  assert.equal(cool.accountEmail, 'vanity@example.test');
  assert.equal(cool.wanted, '413COOL');
  assert.equal(cool.depositCents, 3000);
  assert.equal(cool.status, 'requested');
});

test('filling a request buys the number, gives it a line and applies the deposit once', async (t) => {
  const server = await app(t);
  const response = await server.inject({
    method: 'POST',
    url: '/number-requests/nvr_cool/fulfil',
    payload: { e164: '+14135550201' },
  });
  assert.equal(response.statusCode, 201, response.payload);
  const body = response.json();

  assert.equal(body.number.e164, '+14135550201');
  assert.equal(body.line.extension, '101');
  assert.deepEqual(body.deposit, { invoice: 'INV-2026-0200', cents: -3000 });

  // The carrier was asked for the DID, as NANPA digits.
  assert.ok(
    ordered.some((call) => call.method === 'orderDID' && call.did === '4135550201'),
    JSON.stringify(ordered)
  );

  const number = db_.get("SELECT * FROM numbers WHERE e164 = '+14135550201'");
  assert.equal(number.account_id, accountId);
  assert.equal(number.provider, 'voipms');
  assert.equal(number.monthly_cost_cents, 85);
  assert.equal(db_.get('SELECT extension FROM extensions WHERE number_id = ?', [number.id]).extension, '101');

  assert.equal(requestRow('nvr_cool').status, 'fulfilled');
  assert.ok(requestRow('nvr_cool').deposit_returned_at, 'the deposit is marked as answered');

  // 2900 plan still owed; both $30 deposits and the $30 credit cancel out.
  assert.equal(invoiceAmount(), 5900);
  const lines = discountLines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].amount_cents, -3000);
  assert.match(lines[0].description, /Vanity deposit applied — 413-COOL/);

  // A second click is refused rather than buying a second DID.
  const again = await server.inject({
    method: 'POST',
    url: '/number-requests/nvr_cool/fulfil',
    payload: { e164: '+14135550202' },
  });
  assert.equal(again.statusCode, 409, again.payload);
  assert.equal(ordered.filter((call) => call.method === 'orderDID').length, 1);
});

test('declining a request credits the deposit back and tells the customer', async (t) => {
  const server = await app(t);
  const { result: response, notices } = await withNotices(() =>
    server.inject({ method: 'PATCH', url: '/number-requests/nvr_nope', payload: { status: 'declined' } })
  );
  assert.equal(response.statusCode, 200, response.payload);
  assert.deepEqual(response.json().deposit, { invoice: 'INV-2026-0200', cents: -3000 });
  assert.equal(response.json().status, 'declined');

  assert.equal(requestRow('nvr_nope').status, 'declined');
  assert.ok(requestRow('nvr_nope').deposit_returned_at);
  assert.equal(invoiceAmount(), 2900);
  const lines = discountLines();
  assert.equal(lines.length, 2);
  assert.equal(lines[1].amount_cents, -3000);
  assert.match(lines[1].description, /Vanity deposit returned — 413-NOPE/);

  assert.match(notices, /Vanity number request: 413-NOPE/, 'the customer is told');
  assert.match(notices, /\$30\.00 deposit has been credited/);

  // Declining twice does not credit twice.
  const again = await server.inject({
    method: 'PATCH',
    url: '/number-requests/nvr_nope',
    payload: { status: 'declined' },
  });
  assert.equal(again.statusCode, 200, again.payload);
  assert.equal(again.json().deposit, null);
  assert.equal(discountLines().length, 2);
  assert.equal(invoiceAmount(), 2900);
});
