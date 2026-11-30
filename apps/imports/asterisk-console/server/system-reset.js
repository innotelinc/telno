/**
 * Emptying the system, in the pieces an operator chooses.
 *
 * A reset is not one button that deletes everything: an install is rebuilt from
 * a carrier, and the parts that describe the carrier are exactly the parts
 * somebody wants back afterwards. So the caller names what to clear, and may ask
 * for the carrier records to be rebuilt from the form the wizard saved.
 *
 * Only the tables listed here can be cleared — the body of the request never
 * reaches a table name, so no request can delete users, settings or the audit
 * log through this path.
 */
import { getDb } from './db.js';
import {
  applyCarrierPlan, buildCarrierPlan, carrierSettings, storedTrunkSecret
} from './carrier-setup.js';

export const RESET_TABLES = [
  { id: 'extensions', label: 'Extensions', detail: 'Every extension, with its SIP secret.' },
  { id: 'trunks', label: 'Trunks', detail: 'Carrier registrations and their credentials.' },
  { id: 'dids', label: 'DIDs (numbers)', detail: 'The numbers this switch answers for.' },
  { id: 'inbound_routes', label: 'Inbound routes', detail: 'Where a called number lands.' },
  { id: 'outbound_routes', label: 'Outbound routes', detail: 'Dial patterns and the trunks they use.' },
  { id: 'cdr', label: 'Call records', detail: 'Call detail records, answered calls and durations.' }
];

export function resetTable(id) {
  return RESET_TABLES.find((t) => t.id === String(id)) || null;
}

/**
 * Clear the chosen tables, then optionally put the carrier records back.
 *
 * The rebuild is the second half of the point: after clearing trunks, numbers
 * and routes, an operator should not have to retype the carrier form — the
 * wizard kept it, and this writes the same four record sets from it.
 *
 * The carrier password is the exception, because it is only stored on the trunk
 * record: it is read before anything is deleted, so clearing the trunk and
 * rebuilding it does not produce a trunk that cannot register. An empty password
 * in the plan means "keep the one the trunk has", so this is also what makes a
 * rebuild that does not clear trunks a no-op for the credentials.
 */
export function resetSystem({ clear = [], rebuild = false } = {}, { db = getDb() } = {}) {
  // Planned before the first DELETE: the plan names the trunk whose password has
  // to survive the clear.
  let plan = null;
  let rebuildError = null;
  if (rebuild) {
    const built = buildCarrierPlan(carrierSettings());
    if (built.error) rebuildError = built.error;
    else plan = built.plan;
  }
  const carriedSecret = plan ? storedTrunkSecret(plan.trunk.name, { db }) : '';

  const cleared = {};
  for (const id of clear) {
    const table = resetTable(id);
    if (!table) continue;
    const result = db.prepare(`DELETE FROM ${table.id}`).run();
    cleared[table.id] = Number(result.changes || 0);
  }

  let rebuilt = null;
  if (plan) {
    rebuilt = applyCarrierPlan(
      { ...plan, trunk: { ...plan.trunk, secret: plan.trunk.secret || carriedSecret } },
      { db }
    );
  }

  return {
    cleared,
    clearedTotal: Object.values(cleared).reduce((sum, n) => sum + n, 0),
    rebuilt,
    rebuildError
  };
}
