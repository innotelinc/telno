import { db_ } from '../db/index.js';
import { monthPeriod, recordRentalCharge } from './rentals.js';
import { recalcInvoice } from './invoicing.js';

/**
 * Who pays for a number, and when that stops.
 *
 * The registry row says who holds the DID; `number_charges` is the money. Those
 * two used to move independently: releasing a line cleared the owner but left
 * the month's rent on their bill, and putting a pooled line on a customer did
 * not put its rent there at all. A number that changes hands has to change both
 * in the same action, or the bill and the inventory disagree.
 *
 * The rules:
 *  - assigning a live rental to an account moves its current and future pending
 *    rent onto that account, recording the current month if it is missing;
 *  - releasing it takes that rent off the account and removes the line from any
 *    bill that has not been paid — the customer stops being billed from the
 *    moment the number leaves their account;
 *  - a paid bill is history and is never rewritten;
 *  - the platform still owes the carrier for the month it held the number, so
 *    the charge itself remains, unassigned, in the platform bucket.
 */

const UNPAID = "('draft', 'open', 'overdue')";

export function assignNumberBilling(numberId, accountId) {
  const number = db_.get('SELECT * FROM numbers WHERE id = ?', [numberId]);
  if (!number) return { charges: 0, recorded: false, period: monthPeriod() };
  const period = monthPeriod();

  // A number that is rented but has no charge for this month is about to be
  // billed to somebody: record it first, then hand it over.
  let recorded = false;
  if (number.provider && number.rented_at && !number.released_at) {
    const existing = db_.get('SELECT id FROM number_charges WHERE number_id = ? AND period = ?', [
      number.id,
      period,
    ]);
    if (!existing) {
      recordRentalCharge(number, { period });
      recorded = true;
    }
  }

  const moved = db_.run(
    `UPDATE number_charges
        SET account_id = ?
      WHERE number_id = ? AND period >= ? AND status = 'pending'`,
    [accountId || null, number.id, period]
  );

  return { charges: Number(moved.changes || 0), recorded, period };
}

export function releaseNumberBilling(numberId, { from = monthPeriod() } = {}) {
  const number = db_.get('SELECT * FROM numbers WHERE id = ?', [numberId]);
  if (!number) return { charges: 0, invoiceLines: 0, invoices: 0, period: from };

  const detached = db_.run(
    `UPDATE number_charges
        SET account_id = NULL
      WHERE number_id = ? AND period >= ? AND status = 'pending'`,
    [number.id, from]
  );

  // Rent that has already reached an unpaid bill is still a charge the customer
  // has not settled: removing the line is what actually stops the invoice from
  // asking for it. A paid bill is left alone.
  const lines = db_.all(
    `SELECT it.id, it.invoice_id, it.period
       FROM invoice_items it
       JOIN invoices i ON i.id = it.invoice_id
      WHERE it.kind = 'number_rent'
        AND it.number_id = ?
        AND it.period >= ?
        AND i.status IN ${UNPAID}`,
    [number.id, from]
  );

  const invoices = new Set();
  let movedInvoiced = 0;
  for (const line of lines) {
    db_.run('DELETE FROM invoice_items WHERE id = ?', [line.id]);
    const moved = db_.run(
      `UPDATE number_charges
          SET status = 'pending', invoice_id = NULL, account_id = NULL
        WHERE number_id = ? AND period = ? AND status = 'invoiced'`,
      [number.id, line.period]
    );
    movedInvoiced += Number(moved.changes || 0);
    recalcInvoice(line.invoice_id);
    invoices.add(line.invoice_id);
  }

  return {
    // Rent that left the account, whether it was still pending or already on a
    // bill: the customer's exposure is the same either way.
    charges: Number(detached.changes || 0) + movedInvoiced,
    invoiceLines: lines.length,
    invoices: invoices.size,
    period: from,
  };
}
