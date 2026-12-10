import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Every CDR the switch sends, exactly as it arrived.
 *
 * The calls table is the platform's reading of those records: legs are merged,
 * estimates replaced, and a repair can rewrite a row. That is what the console
 * needs, but it is not evidence, and once a leg has been merged into a call the
 * record that named the trunk is gone. Keeping the raw records on the data
 * volume means an audit can still ask what the switch actually said.
 *
 * One JSONL file per UTC day. Files are never pruned: a quiet switch writes a
 * few hundred kilobytes a day, and an audit years later needs the old ones.
 * The directory is the same volume as the database, so a redeploy keeps it.
 */
export function archiveCdr(msg, at = new Date()) {
  const dir = process.env.TELNO_CDR_ARCHIVE_DIR || '/data/cdr-archive';
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `cdr-${at.toISOString().slice(0, 10)}.jsonl`);
    appendFileSync(file, `${JSON.stringify({ received_at: at.toISOString(), event: msg })}\n`);
    return file;
  } catch (err) {
    // A full or read-only volume must not stop call records reaching the
    // console; the journal is evidence, not the live path.
    console.error('[telephony] could not archive CDR', err.message);
    return '';
  }
}
