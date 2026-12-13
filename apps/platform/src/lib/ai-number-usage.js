import { db_ } from '../db/index.js';

/**
 * What an AI Number's monthly text allowance is, and how much of it is used.
 *
 * The plan sells a line for an agent, and the thing a line does is carry texts.
 * Counting them is the only way a customer can see what "1,000 texts a month"
 * means for their own number, so the count is scoped to the numbers that belong
 * to the AI Numbers product and to the calendar month, in UTC, the same way the
 * invoice periods are written.
 */

/** The allowance the shipped AI Numbers plan carries. */
export const DEFAULT_INCLUDED_MESSAGES = 1000;

/** The month a text falls in: midnight UTC on the first, to the next first. */
export function usageWindow(reference = new Date()) {
  const year = reference.getUTCFullYear();
  const month = reference.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1)).toISOString(),
    end: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
}

const ZERO = { sent: 0, received: 0, total: 0 };

/**
 * Texts per number for the current month, in one query.
 *
 * Returns a Map keyed by number id. A number with no texts is present with a
 * zero count, so a caller never has to distinguish "no row" from "none yet".
 */
export function messageUsageByNumber(numberIds, reference = new Date()) {
  const ids = [...new Set((numberIds || []).filter(Boolean))];
  const usage = new Map();
  if (!ids.length) return usage;
  const { start, end } = usageWindow(reference);
  const rows = db_.all(
    `SELECT number_id, direction, COUNT(*) AS count
       FROM messages
      WHERE number_id IN (${ids.map(() => '?').join(', ')})
        AND sent_at >= ? AND sent_at < ?
        AND status <> 'failed'
      GROUP BY number_id, direction`,
    [...ids, start, end]
  );
  for (const id of ids) usage.set(id, { ...ZERO });
  for (const row of rows) {
    const entry = usage.get(row.number_id) || { ...ZERO };
    if (row.direction === 'inbound') entry.received += row.count;
    else entry.sent += row.count;
    entry.total += row.count;
    usage.set(row.number_id, entry);
  }
  return usage;
}

/**
 * Texts per calendar month, oldest first, for a set of numbers.
 *
 * The allowance is a monthly meter, so the second question after "how much is
 * left" is "is this line growing". Buckets are the same UTC months the meter is
 * measured in, and a month with no texts is a zero bucket rather than a gap, so
 * a chart keeps both its shape and its spacing.
 */
export function usageHistory(numberIds, months = 6, reference = new Date()) {
  const ids = [...new Set((numberIds || []).filter(Boolean))];
  const count = Math.min(Math.max(Math.round(Number(months) || 6), 1), 24);
  const year = reference.getUTCFullYear();
  const month = reference.getUTCMonth();
  const buckets = [];
  for (let back = count - 1; back >= 0; back -= 1) {
    const first = new Date(Date.UTC(year, month - back, 1));
    buckets.push({
      month: first.toISOString().slice(0, 7),
      periodStart: first.toISOString(),
      sent: 0,
      received: 0,
      total: 0,
    });
  }
  if (!ids.length) return buckets;
  const byMonth = new Map(buckets.map((bucket) => [bucket.month, bucket]));
  const rows = db_.all(
    `SELECT substr(sent_at, 1, 7) AS month, direction, COUNT(*) AS count
       FROM messages
      WHERE number_id IN (${ids.map(() => '?').join(', ')})
        AND sent_at >= ? AND sent_at < ?
        AND status <> 'failed'
      GROUP BY month, direction`,
    [...ids, buckets[0].periodStart, usageWindow(reference).end]
  );
  for (const row of rows) {
    const bucket = byMonth.get(row.month);
    if (!bucket) continue;
    if (row.direction === 'inbound') bucket.received += row.count;
    else bucket.sent += row.count;
    bucket.total += row.count;
  }
  return buckets;
}

/**
 * A usage count read against the allowance.
 *
 * `remaining` and `percent` are null when no allowance is stated, which is what
 * tells a surface to print the count without a meter rather than "0 of 0".
 */
export function usageView(usage, allowance, reference = new Date()) {
  const sent = usage?.sent || 0;
  const received = usage?.received || 0;
  const total = usage?.total ?? sent + received;
  const included = Math.max(Math.round(Number(allowance) || 0), 0);
  return {
    sent,
    received,
    total,
    allowance: included,
    remaining: included ? Math.max(included - total, 0) : null,
    overage: included ? Math.max(total - included, 0) : 0,
    percent: included ? Math.min(Math.round((total / included) * 100), 999) : null,
    periodStart: usageWindow(reference).start,
  };
}

/** The allowance on a plan row, with the shipped bundle as the fallback. */
export function includedMessages(plan) {
  const value = Number(plan?.included_messages);
  return Number.isFinite(value) && value > 0 ? Math.round(value) : DEFAULT_INCLUDED_MESSAGES;
}
