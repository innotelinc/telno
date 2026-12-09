/**
 * Remove the catalog defaults that left the list — once, on purpose.
 *
 *   node scripts/retire-systems.mjs --dry-run   show what would go
 *   node scripts/retire-systems.mjs             remove the untouched rows
 *
 * Boot inserts missing defaults and never deletes anything, so this is the
 * step that retires a front door. It removes a row only while it is still
 * untouched; a row somebody renamed, re-pointed or disabled is reported as
 * kept, because that row is no longer a default — it is a decision. Removing
 * one by hand from the Connected systems screen has the same effect and needs
 * no list at all.
 */
import { getDb } from '../src/db/index.js';
import { RETIRED_SYSTEMS, retireConnectedSystems } from '../src/lib/systems.js';

getDb();
const dryRun = process.argv.includes('--dry-run');
const { removed, kept } = retireConnectedSystems({ dryRun });

if (!removed.length && !kept.length) {
  console.log(`[systems] none of the ${RETIRED_SYSTEMS.length} retired defaults are present — nothing to do`);
} else {
  for (const row of removed) {
    console.log(`[systems] ${dryRun ? 'would remove' : 'removed'} ${row.id} (${row.name})`);
  }
  for (const row of kept) {
    console.log(`[systems] kept ${row.id} (${row.name}) — it was edited, so it is not a default`);
  }
  if (dryRun && removed.length) console.log('[systems] dry run: nothing was deleted');
}
