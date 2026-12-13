import { db_, newId, now } from '../db/index.js';
import { addItem, invoiceForMonth } from './invoicing.js';
import { nextPeriod } from './rentals.js';
import { usageWindow } from './ai-number-usage.js';
import { formatNumber } from './e164.js';

/**
 * Extra texts for one AI Number, for the rest of one month.
 *
 * The allowance is a monthly meter, so a top-up is scoped the same way: buying
 * one raises that line's allowance until the meter resets on the 1st, and the
 * next month starts from the plan's own bundle. That is also what makes
 * proration honest — there is exactly one period to prorate.
 *
 * The charge is written onto a normal invoice line rather than collected
 * separately, because number rent and the plan already live there: one bill,
 * one place to look, and the customer can read what the extra texts cost.
 */

/** The bundle the portal sells. One size, priced per month. */
export const TEXT_TOPUP = Object.freeze({ messages: 1000, priceCents: 1900, currency: 'USD' });

const dayMs = 86_400_000;

/** The billing month a reference date falls in, written YYYY-MM. */
const periodOf = (reference = new Date()) => usageWindow(reference).start.slice(0, 7);

/** Extra texts already bought for these lines in the reference month. */
export function topupMessagesByNumber(numberIds, reference = new Date()) {
  const ids = [...new Set((numberIds || []).filter(Boolean))];
  const bought = new Map();
  if (!ids.length) return bought;
  const rows = db_.all(
    `SELECT number_id, COALESCE(SUM(messages), 0) AS messages
       FROM allowance_topups
      WHERE number_id IN (${ids.map(() => '?').join(', ')})
        AND period = ?
      GROUP BY number_id`,
    [...ids, periodOf(reference)]
  );
  for (const row of rows) bought.set(row.number_id, Number(row.messages) || 0);
  return bought;
}

/** What a line may carry this month: the plan's bundle plus anything bought. */
export function allowanceForNumber(numberId, baseAllowance, reference = new Date()) {
  const base = Math.max(Math.round(Number(baseAllowance) || 0), 0);
  if (!numberId) return base;
  return base + (topupMessagesByNumber([numberId], reference).get(numberId) || 0);
}

/**
 * The share of the monthly price that the rest of the month is worth.
 *
 * Proration is by day, in UTC like the meter: buying on the last day costs one
 * day's share rather than a month's. The minimum is a cent, so a very cheap
 * bundle late in the month still becomes a real invoice line rather than a line
 * the customer cannot see.
 */
export function proratedTopupPrice(priceCents, at = new Date()) {
  const { start, end } = usageWindow(at);
  const totalDays = Math.max(1, Math.round((Date.parse(end) - Date.parse(start)) / dayMs));
  const left = Math.max(0, Date.parse(end) - at.getTime());
  const daysLeft = Math.min(totalDays, Math.max(1, Math.ceil(left / dayMs)));
  return {
    priceCents: Math.max(1, Math.round((Number(priceCents) * daysLeft) / totalDays)),
    daysLeft,
    daysTotal: totalDays,
  };
}

/**
 * Buy a bundle for one line.
 *
 * The caller has already proved the line belongs to the account. The invoice is
 * the one for the month being topped up; when that bill is already settled, the
 * prorated charge joins the next month's bill instead of reopening a paid one.
 */
export function purchaseTopup({
  account,
  number,
  messages = TEXT_TOPUP.messages,
  priceCents = TEXT_TOPUP.priceCents,
  actor = '',
  at = new Date(),
}) {
  const period = periodOf(at);
  const charge = proratedTopupPrice(priceCents, at);

  let invoicePeriod = period;
  let invoice = invoiceForMonth(account.id, invoicePeriod).invoice;
  if (invoice.status === 'paid' || invoice.status === 'void') {
    invoicePeriod = nextPeriod(new Date(`${period}-01T00:00:00Z`));
    invoice = invoiceForMonth(account.id, invoicePeriod).invoice;
  }

  const label = formatNumber(number.e164) || String(number.e164 || '');
  const item = addItem(invoice.id, {
    kind: 'usage',
    description: `Extra texts — ${label} (+${Number(messages).toLocaleString()})`,
    quantity: 1,
    unitAmountCents: charge.priceCents,
    numberId: number.id,
    period,
  });

  const id = newId('top_');
  db_.run(
    `INSERT INTO allowance_topups
       (id, account_id, number_id, messages, price_cents, full_price_cents, period, invoice_id, invoice_period, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      account.id,
      number.id,
      messages,
      charge.priceCents,
      priceCents,
      period,
      invoice.id,
      invoicePeriod,
      actor,
      now(),
    ]
  );

  return {
    id,
    numberId: number.id,
    number: label,
    messages,
    priceCents: charge.priceCents,
    fullPriceCents: priceCents,
    currency: TEXT_TOPUP.currency,
    daysLeft: charge.daysLeft,
    daysTotal: charge.daysTotal,
    period,
    invoiceId: invoice.id,
    invoiceNo: invoice.invoice_no || '',
    invoicePeriod,
    itemId: item.id,
  };
}

/**
 * The bundles an account has bought, newest first.
 *
 * The charge already sits on the invoice as its own line, but a customer
 * reading Billing should not have to match a description to a month: this is
 * the same fact with the number, the bundle, the month and the invoice named.
 */
export function topupsForAccount(accountId, limit = 12) {
  if (!accountId) return [];
  const rows = db_.all(
    `SELECT t.*, n.e164, i.invoice_no
       FROM allowance_topups t
       LEFT JOIN numbers n ON n.id = t.number_id
       LEFT JOIN invoices i ON i.id = t.invoice_id
      WHERE t.account_id = ?
      ORDER BY t.created_at DESC, t.id DESC
      LIMIT ?`,
    [accountId, Math.max(1, Math.round(Number(limit) || 12))]
  );
  return rows.map((row) => ({
    id: row.id,
    numberId: row.number_id,
    number: row.e164 ? formatNumber(row.e164) : '',
    messages: Number(row.messages) || 0,
    priceCents: Number(row.price_cents) || 0,
    currency: TEXT_TOPUP.currency,
    period: row.period || '',
    invoiceId: row.invoice_id || '',
    invoiceNo: row.invoice_no || '',
    invoicePeriod: row.invoice_period || '',
    createdAt: row.created_at,
  }));
}

/** What the portal's buy button describes, so the copy cannot drift from the charge. */
export function topupOffer(reference = new Date()) {
  const charge = proratedTopupPrice(TEXT_TOPUP.priceCents, reference);
  return {
    messages: TEXT_TOPUP.messages,
    priceCents: charge.priceCents,
    fullPriceCents: TEXT_TOPUP.priceCents,
    currency: TEXT_TOPUP.currency,
    daysLeft: charge.daysLeft,
    daysTotal: charge.daysTotal,
    period: periodOf(reference),
  };
}
