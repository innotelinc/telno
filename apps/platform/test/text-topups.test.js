/**
 * Extra texts: one line, one month, one prorated charge.
 *
 * The allowance is a monthly meter and the plan's bundle resets on the 1st, so
 * a top-up is scoped to the month it was bought in. These tests pin the money
 * as well as the count: the charge is the rest of the month's share, it lands
 * on the normal invoice as its own line, a settled bill is not reopened, and a
 * topped-up line no longer looks like it is running out.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-text-topups-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.USAGE_ALERT_PERCENT = '80';

const { db_, newId } = await import('../src/db/index.js');
const { seedCommerce } = await import('../src/lib/subscriptions.js');
const {
  TEXT_TOPUP_DEFAULTS,
  allowanceForNumber,
  proratedTopupPrice,
  purchaseTopup,
  saveTextTopup,
  textTopup,
  topupMessagesByNumber,
  topupOffer,
  topupsForAccount,
} = await import('../src/lib/text-topups.js');
const { runUsageAlertSweep, saveBannerEnabled, usageBanner } = await import('../src/lib/usage-alerts.js');
const { usageView } = await import('../src/lib/ai-number-usage.js');

seedCommerce();
db_.run("UPDATE plans SET included_messages = 10 WHERE slug = 'ai-numbers'");
// The bundle is a settings row; these tests pin the defaults it starts from.
const TEXT_TOPUP = { ...TEXT_TOPUP_DEFAULTS };

const account = { id: newId('acc_'), email: 'topup@example.test', name: 'Topup Co' };
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [account.id, account.email, account.name, 'x', 'owner', 'customer']
);

const makeNumber = (e164) => {
  const id = newId('num_');
  db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, ?, 'active', ?)", [
    id,
    e164,
    account.id,
  ]);
  db_.run(
    `INSERT INTO voice_agents (id, name, greeting, number_id, status)
     VALUES (?, ?, 'Thanks for calling.', ?, 'active')`,
    [newId('vag_'), `Agent ${e164}`, id]
  );
  return { id, e164 };
};

const addTexts = (numberId, count, sentAt) => {
  for (let index = 0; index < count; index += 1) {
    db_.run(
      `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status, sent_at)
       VALUES (?, 'sms', 'outbound', ?, '', '', 'hello', 'sent', ?)`,
      [newId('msg_'), numberId, sentAt]
    );
  }
};

test('the charge is the rest of the month, by day', () => {
  // June 2027 has 30 days.
  assert.equal(proratedTopupPrice(TEXT_TOPUP.priceCents, new Date('2027-06-01T00:00:00.000Z')).priceCents, 1900);
  assert.equal(proratedTopupPrice(TEXT_TOPUP.priceCents, new Date('2027-06-16T00:00:00.000Z')).priceCents, 950);
  // The last evening is one day's share, not a free month and not a cent more.
  const lastDay = proratedTopupPrice(TEXT_TOPUP.priceCents, new Date('2027-06-30T23:00:00.000Z'));
  assert.equal(lastDay.daysLeft, 1);
  assert.equal(lastDay.priceCents, 63);
});

test('buying raises one line for one month and writes the charge on its invoice', () => {
  const line = makeNumber('+14135550201');
  const at = new Date('2027-06-16T00:00:00.000Z');
  const result = purchaseTopup({ account, number: line, at, actor: 'test' });

  assert.equal(result.messages, TEXT_TOPUP.messages);
  assert.equal(result.priceCents, 950, 'half of June is half the monthly price');
  assert.equal(result.fullPriceCents, 1900);
  assert.equal(result.period, '2027-06');
  assert.equal(result.daysLeft, 15);

  const invoice = db_.get('SELECT * FROM invoices WHERE id = ?', [result.invoiceId]);
  assert.equal(invoice.rent_period, '2027-06');
  assert.equal(invoice.amount_cents, 950, 'the invoice total follows its new line');

  const item = db_.get('SELECT * FROM invoice_items WHERE id = ?', [result.itemId]);
  assert.equal(item.kind, 'usage');
  assert.equal(item.amount_cents, 950);
  assert.equal(item.number_id, line.id);
  assert.match(item.description, /Extra texts/);

  assert.equal(topupMessagesByNumber([line.id], at).get(line.id), 1000);
  assert.equal(allowanceForNumber(line.id, 10, at), 1010);
  // The next month is the plan's own allowance again: a top-up is not recurring.
  assert.equal(allowanceForNumber(line.id, 10, new Date('2027-07-02T00:00:00.000Z')), 10);
});

test('a paid bill is not reopened; the charge joins the next one', () => {
  const line = makeNumber('+14135550202');
  const first = purchaseTopup({ account, number: line, at: new Date('2027-06-10T00:00:00.000Z') });
  db_.run("UPDATE invoices SET status = 'paid' WHERE id = ?", [first.invoiceId]);
  const paidAmount = db_.get('SELECT amount_cents FROM invoices WHERE id = ?', [first.invoiceId]).amount_cents;

  const second = purchaseTopup({ account, number: line, at: new Date('2027-06-20T00:00:00.000Z') });
  assert.equal(second.period, '2027-06', 'the texts still belong to June');
  assert.equal(second.invoicePeriod, '2027-07', 'the money goes on the next statement');
  assert.notEqual(second.invoiceId, first.invoiceId);
  assert.equal(second.priceCents, 697, '20 June leaves 11 of June\'s 30 days');

  const june = db_.get('SELECT * FROM invoices WHERE id = ?', [first.invoiceId]);
  assert.equal(june.amount_cents, paidAmount, 'the settled invoice is left exactly as it was paid');
});

test('the account can trace every bundle it bought to its invoice', () => {
  const line = makeNumber('+14135550205');
  const bought = purchaseTopup({ account, number: line, at: new Date('2027-08-16T00:00:00.000Z'), actor: 'test' });

  const row = topupsForAccount(account.id, 50).find((entry) => entry.id === bought.id);
  assert.ok(row, 'the purchase is on the account list');
  assert.equal(row.numberId, line.id);
  assert.equal(row.number, '+1 413 555 0205');
  assert.equal(row.messages, TEXT_TOPUP.messages);
  assert.equal(row.priceCents, 981, '16 days of August\'s 31');
  assert.equal(row.period, '2027-08');
  assert.equal(row.invoiceNo, bought.invoiceNo);
  assert.ok(row.createdAt);
});

test('the portal offer is the same arithmetic the charge uses', () => {
  const offer = topupOffer(new Date('2027-06-16T00:00:00.000Z'));
  assert.equal(offer.messages, TEXT_TOPUP.messages);
  assert.equal(offer.priceCents, 950);
  assert.equal(offer.daysLeft, 15);
  assert.equal(offer.daysTotal, 30);
});

test('a topped-up line no longer looks like it is running out', async () => {
  const now = new Date();
  const sentAt = new Date(now.getTime() - 60_000).toISOString();
  const plain = makeNumber('+14135550203');
  const topped = makeNumber('+14135550204');
  addTexts(plain.id, 9, sentAt);
  addTexts(topped.id, 9, sentAt);
  purchaseTopup({ account, number: topped, at: now, actor: 'test' });

  const sent = [];
  const result = await runUsageAlertSweep({
    reference: now,
    send: async (message) => {
      sent.push(message);
      return { delivered: true, provider: 'test' };
    },
  });

  assert.equal(result.sent, 1, 'only the line still on its own bundle is warned');
  assert.equal(sent[0].to, account.email);
  assert.match(sent[0].text, /9 of the 10 texts/);
});

test('an operator can change the bundle, and the offer and the charge follow it', () => {
  const saved = saveTextTopup({ messages: 500, priceCents: 1200 }, { actor: 'test' });
  assert.equal(saved.messages, 500);
  assert.equal(saved.priceCents, 1200);

  assert.deepEqual(textTopup(), { messages: 500, priceCents: 1200, currency: 'USD' });
  const offer = topupOffer(new Date('2027-06-16T00:00:00.000Z'));
  assert.equal(offer.messages, 500);
  assert.equal(offer.fullPriceCents, 1200);
  assert.equal(offer.priceCents, 600, 'half of June at the new price');

  const line = makeNumber('+14135550206');
  const bought = purchaseTopup({ account, number: line, at: new Date('2027-06-16T00:00:00.000Z') });
  assert.equal(bought.messages, 500, 'the buy button sells what the setting says');
  assert.equal(bought.fullPriceCents, 1200);
  assert.equal(bought.priceCents, 600);

  // Back to the defaults so the rest of the suite reads the same bundle.
  saveTextTopup({ messages: TEXT_TOPUP.messages, priceCents: TEXT_TOPUP.priceCents }, { actor: 'test' });
  assert.equal(textTopup().priceCents, 1900);
});

test('the banner follows the switch and speaks at both rungs', () => {
  const view = (total) => usageView({ total, sent: total, received: 0 }, 10);

  saveBannerEnabled(false, { actor: 'test' });
  assert.equal(usageBanner(view(9)), null, 'off means the client has nothing to render');

  saveBannerEnabled(true, { actor: 'test' });
  const low = usageBanner(view(8));
  assert.equal(low.level, 'low');
  assert.equal(low.remaining, 2);
  assert.match(low.message, /2 of 10 texts left/);

  const used = usageBanner(view(10));
  assert.equal(used.level, 'used');
  assert.match(used.message, /All 10 included texts are used/);

  assert.equal(usageBanner(view(3)), null, 'below the rung there is no banner');
});
