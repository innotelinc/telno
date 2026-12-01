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
 * Rows are defaults, not policy: each is inserted only when missing, and a
 * retired default is removed only while it is still untouched.
 */
export const CONNECTED_SYSTEMS = [
  {
    id: 'sys_control',
    name: 'System Control',
    host: 'https://pbx.innotel.site',
    path: '/',
    description: 'The switch console: extensions, trunks, call records and the module map, without PHP.',
    group: 'Telephony',
    order: 10,
    links: [
      ['Call records', '/#/cdr'],
      ['Config & dialplan', '/#/tools'],
      ['Adapters', '/#/adapters'],
    ],
  },
  {
    id: 'sys_scif',
    name: 'SCIF',
    host: 'https://scif.innotel.tech',
    path: '/',
    description: 'Encrypted conversations and contact lookup between people on this platform.',
    group: 'Operations',
    order: 20,
    links: [],
  },
];

/**
 * Defaults that left the catalog, by id.
 *
 * Deleting by id is safe only while the row is untouched (`updated_at` equals
 * `created_at`). A row somebody renamed, re-pointed or disabled carries an
 * edit, so it is theirs and stays exactly as they left it.
 */
const RETIRED_SYSTEMS = [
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

  // A retired front door nobody edited is a stale default, not a decision:
  // remove it. The next boot has nothing left to do, so this runs once.
  let retired = 0;
  for (const id of RETIRED_SYSTEMS) {
    const result = db_.run('DELETE FROM systems WHERE id = ? AND updated_at = created_at', [id]);
    retired += result.changes ?? 0;
  }

  // Never-edited rows disabled by an older default are linked now. Stamping
  // updated_at is what makes this run once: an operator who switches a system
  // off afterwards has an edit on the row, so the next boot leaves it alone.
  const enabled = db_.run(
    'UPDATE systems SET enabled = 1, updated_at = ? WHERE enabled = 0 AND updated_at = created_at',
    [now()]
  );

  if (added || retired) {
    logEvent({
      actor: 'system',
      action: 'systems.linked',
      subject: 'connected systems',
      detail: `${added} added, ${retired} retired`,
    });
  }
  return { added, retired, enabled: enabled.changes ?? 0 };
}
