import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_RETENTION_DAYS = 730;
const FILE_NAME = /^cdr-(\d{4}-\d{2}-\d{2})\.jsonl$/;

let lastPrune = '';

function retentionDays() {
  const raw = process.env.TELNO_CDR_ARCHIVE_DAYS;
  if (raw === undefined || raw === '') return DEFAULT_RETENTION_DAYS;
  const days = Number(raw);
  return Number.isFinite(days) && days >= 0 ? days : DEFAULT_RETENTION_DAYS;
}

/**
 * Delete journals older than the retention window.
 *
 * Runs at most once per UTC day for a directory, triggered by the first CDR
 * of that day. A quiet switch keeps its old files until it next records a
 * call, which is harmless because nothing is appended while it is quiet.
 * One day per file means the cutoff never falls inside a file: a file is
 * either wholly past the window or wholly inside it. Zero keeps every day.
 */
export function pruneCdrArchive(dir, at = new Date()) {
  const days = retentionDays();
  if (days === 0) return 0;
  const day = at.toISOString().slice(0, 10);
  const stamp = `${dir}|${day}`;
  if (lastPrune === stamp) return 0;
  lastPrune = stamp;
  const cutoff = at.getTime() - days * DAY_MS;
  let removed = 0;
  for (const name of readdirSync(dir)) {
    const match = FILE_NAME.exec(name);
    if (!match) continue;
    if (Date.parse(`${match[1]}T00:00:00.000Z`) >= cutoff) continue;
    try {
      unlinkSync(join(dir, name));
      removed += 1;
    } catch (err) {
      console.error('[telephony] could not prune CDR journal', name, err.message);
    }
  }
  return removed;
}

/**
 * Every CDR the switch sends, exactly as it arrived.
 *
 * The calls table is the platform's reading of those records: legs are merged,
 * estimates replaced, and a repair can rewrite a row. That is what the console
 * needs, but it is not evidence, and once a leg has been merged into a call the
 * record that named the trunk is gone. Keeping the raw records on the data
 * volume means an audit can still ask what the switch actually said.
 *
 * One JSONL file per UTC day on the same volume as the database, so a redeploy
 * keeps it. Files older than TELNO_CDR_ARCHIVE_DAYS (default 730) are removed
 * as new records arrive; set it to 0 to keep everything.
 */
export function archiveCdr(msg, at = new Date(), ingress = '') {
  const dir = process.env.TELNO_CDR_ARCHIVE_DIR || '/data/cdr-archive';
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `cdr-${at.toISOString().slice(0, 10)}.jsonl`);
    // The ingress context is the one fact the CDR does not carry: the gateway
    // hands an inbound call to a `from-internal` context, so the record alone
    // says `internal`. Keeping it with the record is what lets a replay reach
    // the same direction the live ingest did.
    const record = ingress
      ? { received_at: at.toISOString(), event: msg, ingress }
      : { received_at: at.toISOString(), event: msg };
    appendFileSync(file, `${JSON.stringify(record)}\n`);
    try {
      pruneCdrArchive(dir, at);
    } catch (err) {
      console.error('[telephony] could not prune CDR journal', err.message);
    }
    return file;
  } catch (err) {
    // A full or read-only volume must not stop call records reaching the
    // console; the journal is evidence, not the live path.
    console.error('[telephony] could not archive CDR', err.message);
    return '';
  }
}
