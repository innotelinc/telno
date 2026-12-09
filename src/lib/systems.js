import { db_, now } from '../db/index.js';
import { logEvent } from './audit.js';

/**
 * The consoles this platform fronts.
 *
 * The list is deliberately short. A console earns a row only when it is a
 * separate product with its own admin surface and a host that answers; a
 * module this platform already serves is a page here, not a link out.
 *
 * That rule retired six rows in December 2026. FreePBX administration and
 * AvantFAX duplicated the switch console and the fax inbox this platform
 * ships; the Capstone dashboard's interview reports moved in as `/interviews`;
 * the Capstone workflow, Zeus and interview-dashboard hosts no longer resolved
 * at all, so a row for each was a link to a timeout. What is left is what an
 * operator can actually open.
 *
 * The voice engine keeps a row under the name its own screen wears — **Voice
 * Agent GUI** — because that is the console an operator opens to build a
 * workflow, read a call run or fix a model key; `/voice` here describes the
 * personas, and the GUI is where the workflows they run are built.
 *
 * Two more rows went with the same rule. **System Control** was the separate
 * switch console this platform replaced, and its host stopped answering;
 * **SCIF** was a prototype with its own password, so the row was a second
 * sign-in for a product this platform already serves as
 * `/softphone?scif=1`. SCIF is now a page here, signed in with the same Telno
 * account (and through Authentik on a phone), not a console to link out to.
 *
 * Rows are defaults, not policy: each is inserted only when missing. Boot
 * never deletes: a row that left this list is removed by an explicit run of
 * `npm run systems:retire` (which skips rows somebody has edited) or by hand
 * from the screen. A boot that silently drops rows is a boot whose result
 * depends on when it ran, and that is not something an operator can audit.
 */
export const CONNECTED_SYSTEMS = [
  {
    id: 'sys_dograh',
    name: 'Voice Agent GUI',
    host: 'https://agent.telno.services',
    path: '/',
    description:
      'The workflow builder behind the voice agents and mock interviews: the workflows themselves, their call runs with transcripts and recordings, and the model keys they use.',
    group: 'Voice',
    order: 30,
    // Paths on the GUI's own console, not on this one. `/workflow` is the
    // builder and the model-connection page is the one an operator needs first:
    // a run ends on its first turn when no LLM, STT or TTS provider is
    // configured, and that page is where it is fixed.
    links: [
      ['Workflows', '/workflow'],
      ['Call runs', '/recordings'],
      ['Model providers', '/model-configurations'],
    ],
  },
  {
    id: 'sys_terminals',
    name: 'Telno terminals',
    host: 'https://estate.telno.services',
    path: '/',
    description:
      'Every desk phone and adapter in the estate: the T54W console, the HT802 and DP750 bases, with provisioning, line state and the inventory row for each device.',
    group: 'Hardware',
    order: 40,
    // Paths on the terminals board, not on this platform. The board keeps one
    // own sign-in for the family, so the probe reports it as SSO-gated, not down.
    links: [
      ['T54W desk phone', '/console/t54w/'],
      ['HT802 adapter', '/console/ht802/'],
      ['DP750 DECT base', '/console/dp750/'],
    ],
  },
];

/**
 * Defaults that left the catalog, by id.
 *
 * Nothing below runs at boot. These are the rows `npm run systems:retire`
 * removes, and it deletes only while the row is untouched (`updated_at` equals
 * `created_at`): a row somebody renamed, re-pointed or disabled carries an
 * edit, so it is theirs and stays exactly as they left it. Removing one from
 * the screen does the same job without the list.
 */
export const RETIRED_SYSTEMS = [
  // The separate switch console this platform replaced, and the SCIF prototype
  // with its own password. SCIF's page lives under /softphone?scif=1 now.
  'sys_control',
  'sys_scif',
  'sys_interviews',
  'sys_capstone',
  'sys_workflow',
  'sys_freepbx',
  'sys_avantfax',
  'sys_zeus',
];

export function ensureConnectedSystems() {
  let added = 0;
  for (const system of CONNECTED_SYSTEMS) {
    if (db_.get('SELECT id FROM systems WHERE id = ?', [system.id])) continue;
    db_.run(
      `INSERT INTO systems (id, name, host, path, description, group_name, links, sort_order, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        system.id,
        system.name,
        system.host,
        system.path,
        system.description,
        system.group,
        JSON.stringify((system.links || []).map(([label, path]) => ({ label, path }))),
        system.order,
      ]
    );
    added += 1;
  }

  // Never-edited rows disabled by an older default are linked now. Stamping
  // updated_at is what makes this run once: an operator who switches a system
  // off afterwards has an edit on the row, so the next boot leaves it alone.
  const enabled = db_.run(
    'UPDATE systems SET enabled = 1, updated_at = ? WHERE enabled = 0 AND updated_at = created_at',
    [now()]
  );

  if (added) {
    logEvent({
      actor: 'system',
      action: 'systems.linked',
      subject: 'connected systems',
      detail: `${added} added`,
    });
  }
  return { added, enabled: enabled.changes ?? 0 };
}

/**
 * The one-time removal of the retired defaults, run on purpose.
 *
 * `dryRun` reports what would go without touching the table, so the step can be
 * inspected before it is taken. A row with an edit is `kept` and the caller is
 * told so: it is no longer a default, and it is not this script's to delete.
 */
export function retireConnectedSystems({ dryRun = false } = {}) {
  const removed = [];
  const kept = [];
  for (const id of RETIRED_SYSTEMS) {
    const row = db_.get('SELECT id, name FROM systems WHERE id = ?', [id]);
    if (!row) continue;
    const untouched = db_.get('SELECT id FROM systems WHERE id = ? AND updated_at = created_at', [id]);
    if (!untouched) {
      kept.push({ id: row.id, name: row.name });
      continue;
    }
    if (!dryRun) db_.run('DELETE FROM systems WHERE id = ?', [id]);
    removed.push({ id: row.id, name: row.name });
  }

  if (removed.length && !dryRun) {
    logEvent({
      actor: 'system',
      action: 'systems.retired',
      subject: 'connected systems',
      detail: `${removed.length} retired: ${removed.map((row) => row.id).join(', ')}`,
    });
  }
  return { removed, kept, dryRun };
}
