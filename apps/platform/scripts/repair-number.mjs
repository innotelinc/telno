#!/usr/bin/env node
/**
 * Rewrite one number row's stored digits from an authoritative value.
 *
 * A DID's e164 is the platform's key: extensions, listings, charges and call
 * routing all hang off it. When a row was written with the wrong digits (a
 * transposed pair in an operator's typing, or a DID imported from the carrier
 * before normalizeNumber was applied on that path), the fix is to re-derive the
 * whole row from the correct number rather than to edit two columns by hand —
 * e164, national and country must agree, or the next import compares against a
 * key the carrier will never offer.
 *
 *   node scripts/repair-number.mjs num_9738d54bb1ef +14132642700
 *   node scripts/repair-number.mjs num_9738d54bb1ef +14132642700 --apply
 *
 * Without --apply it prints what it would do and changes nothing. Refuses when
 * the corrected number already belongs to a different row, so two rows are never
 * collapsed into one silently.
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync } from 'node:fs';
import { normalizeNumber } from '../src/lib/e164.js';

const argv = process.argv.slice(2);
const apply = argv.includes('--apply');
const rest = argv.filter((arg) => !arg.startsWith('--'));
const [subject, wanted] = rest;
const file = rest.find((arg, index) => index > 1 && arg.endsWith('.db')) || process.env.DB_PATH || '/data/telno.db';

if (!subject || !wanted) {
  console.error('Usage: node scripts/repair-number.mjs <number id or e164> <correct number> [--apply] [path-to-telno.db]');
  process.exit(2);
}

const parsed = normalizeNumber(wanted);
if (!parsed.ok) {
  console.error(`Refusing: '${wanted}' does not parse (${parsed.reason}). Give the number as the carrier writes it, e.g. +14132642700.`);
  process.exit(2);
}

const db = new DatabaseSync(file);
const row = db.prepare('SELECT * FROM numbers WHERE id = ? OR e164 = ?').get(subject, subject);
if (!row) {
  console.error(`No number row matches '${subject}' in ${file}`);
  process.exit(1);
}

const clash = db.prepare('SELECT id FROM numbers WHERE e164 = ? AND id <> ?').get(parsed.e164, row.id);
if (clash) {
  console.error(`Refusing: ${parsed.e164} is already row ${clash.id}. Merge those two by hand; this script will not.`);
  process.exit(1);
}

const before = {
  id: row.id,
  e164: row.e164,
  national: row.national,
  country: row.country,
  ext: row.ext,
  line_type: row.line_type,
};
const after = {
  e164: parsed.e164,
  national: parsed.national,
  country: parsed.country,
  ext: parsed.ext || row.ext || '',
  // Only tighten the type when the row never knew it; a carrier's line type is
  // better evidence than libphonenumber's guess.
  line_type: row.line_type && row.line_type !== 'unknown' ? row.line_type : parsed.lineType,
};

console.log(`${file}`);
console.log(`row ${row.id}`);
for (const key of Object.keys(after)) {
  const was = key === 'line_type' ? before.line_type : before[key];
  const mark = String(was ?? '') === String(after[key] ?? '') ? '  ' : '→ ';
  console.log(`  ${mark}${key.padEnd(9)} ${JSON.stringify(was ?? '')} → ${JSON.stringify(after[key])}`);
}

const charges = db.prepare('SELECT COUNT(*) AS n FROM number_charges WHERE number_id = ?').all(row.id)[0]?.n || 0;

if (!apply) {
  console.log(`\nDry run. ${charges} rent row(s) would be re-stamped with the new e164. Re-run with --apply to write.`);
  process.exit(0);
}

// The database is the only copy of this row, so keep the file it lived in.
const backup = `${file}.before-number-repair-${Date.now()}`;
copyFileSync(file, backup);
console.log(`\nbackup: ${backup}`);

db.exec('BEGIN');
try {
  db.prepare(
    `UPDATE numbers
        SET e164 = ?, national = ?, country = ?, ext = ?, line_type = ?,
            updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ?`
  ).run(after.e164, after.national, after.country, after.ext, after.line_type, row.id);
  // Rent history points at the row by id, but carries the DID as text for
  // invoices that were already issued; the digit string has to match the row.
  db.prepare('UPDATE number_charges SET e164 = ? WHERE number_id = ?').run(after.e164, row.id);
  // Listings table rows are keyed by number_id and need nothing.
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  console.error(`Rolled back: ${error.message}`);
  process.exit(1);
}

const fresh = db.prepare('SELECT e164, national, country FROM numbers WHERE id = ?').get(row.id);
console.log(`fixed: ${fresh.e164} · ${fresh.national} · ${fresh.country}`);
console.log('Restart the app (or wait for its next config apply) so the generated dialplan uses the new number.');
