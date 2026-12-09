import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { db_ } from '../db/index.js';
import { config } from '../config.js';
import { logEvent } from './audit.js';
import { runBackup } from './backup.js';
import { seedCommerce } from './subscriptions.js';
import { seedBrand } from './brand.js';
import { ensureConnectedSystems } from './systems.js';

/**
 * Reset the platform to a clean install.
 *
 * "Everything" means everything a customer ever produced: accounts, lines,
 * DIDs, calls, texts, faxes, voicemails, tickets, bills and the media files
 * behind them. The schema, the vault and the deployment's own secrets stay —
 * a reset that forgot the encryption key would not be a fresh start, it would
 * be a broken install with no data and no way back.
 *
 * The acting owner is preserved by id. Wiping the last owner row would lock the
 * only administrator out of the console they just reset, and every other login
 * arrives through Authentik with an email that no longer has an account row.
 *
 * A backup is taken first, automatically. The operator asked for deletion; the
 * platform's job is to make that a decision they can still change their mind
 * about, not a single irreversible keystroke.
 */

/** Infrastructure, not customer data. Wiping the vault would strand the app. */
const KEEP_TABLES = new Set(['secrets']);

/** FTS5 shadow tables: emptied through a rebuild, never by DELETE. */
const FTS_SHADOW = /^listing_search_(data|idx|docsize|config|content)$/;

/** Customer media on the data volume, emptied after the rows are gone. */
const mediaDirs = () =>
  [
    config.recordingsDir,
    config.fax.dir || join(config.dataDir, 'faxes'),
    config.sms.dir || join(config.dataDir, 'sms'),
    join(config.dataDir, 'uploads'),
  ].filter((dir) => dir && existsSync(dir));

/** The voicemail the switch wrote itself: greetings and stored messages. */
const voicemailDir = () => join(config.voicemailSpool, 'voicemail');

function emptyDirectory(dir) {
  let removed = 0;
  let failed = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    try {
      rmSync(join(dir, entry.name), { recursive: true, force: true });
      removed += 1;
    } catch {
      failed += 1;
    }
  }
  return { removed, failed };
}

export async function resetEverything({ by = 'system', keepAccountId = '' } = {}) {
  // A backup first, and its failure is reported rather than hidden: an operator
  // who asked to delete everything should still know whether the safety net
  // exists.
  const backup = await runBackup({ label: `pre-reset:${by}` }).catch((err) => ({
    ok: false,
    error: err.message,
  }));

  const tables = db_
    .all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .map((row) => row.name)
    .filter((name) => !KEEP_TABLES.has(name) && !FTS_SHADOW.test(name));

  const before = {};
  for (const table of ['accounts', 'numbers', 'extensions', 'calls', 'invoices', 'tickets']) {
    before[table] = db_.get(`SELECT COUNT(*) AS n FROM ${table}`)?.n || 0;
  }

  db_.exec('PRAGMA foreign_keys = OFF');
  try {
    db_.exec('BEGIN IMMEDIATE');
    for (const table of tables) {
      if (table === 'accounts') {
        // The acting owner survives: the console must still have an
        // administrator when the reset finishes.
        db_.run('DELETE FROM accounts WHERE id <> ?', [String(keepAccountId || '')]);
      } else {
        db_.run(`DELETE FROM ${table}`);
      }
    }
    db_.exec('COMMIT');
  } catch (err) {
    try {
      db_.exec('ROLLBACK');
    } catch {
      // The transaction is already gone; the original error is the one to keep.
    }
    db_.exec('PRAGMA foreign_keys = ON');
    throw err;
  }
  db_.exec('PRAGMA foreign_keys = ON');

  // The directory index is derived data. Rebuilding is the only correct way to
  // empty an FTS table, and it is cheap on a table that now holds nothing.
  try {
    db_.exec("INSERT INTO listing_search (listing_search) VALUES ('rebuild')");
  } catch {
    // An install without the FTS module still has an empty listings table; the
    // reset does not depend on the index existing.
  }

  let files = 0;
  let fileFailures = 0;
  for (const dir of mediaDirs()) {
    const result = emptyDirectory(dir);
    files += result.removed;
    fileFailures += result.failed;
  }
  // Voicemail lives on the switch's spool. The generated greetings are derived
  // from a line's name and are spoken again when a line is created, so nothing
  // here is worth keeping.
  const vm = voicemailDir();
  if (existsSync(vm)) {
    const result = emptyDirectory(vm);
    files += result.removed;
    fileFailures += result.failed;
  }

  // Put back what a fresh install has: the plan catalog, the brand defaults and
  // the companion systems. None of it is customer data.
  try {
    seedCommerce();
    seedBrand();
    ensureConnectedSystems();
  } catch (err) {
    console.error(`[reset] could not restore defaults: ${err.message}`);
  }

  // The switch must stop serving the lines that no longer exist. A reload
  // failure is reported, not thrown: the database is already clean.
  let switchResult = { applied: false, reason: 'telephony-disabled' };
  if (config.telephony.enabled) {
    try {
      const { applyConfiguration } = await import('../telephony/index.js');
      const applied = await applyConfiguration('reset');
      switchResult = { applied: true, written: !!applied.written, reloaded: !!applied.reloaded };
    } catch (err) {
      switchResult = { applied: false, error: err.message };
    }
  }

  logEvent({
    actor: by,
    action: 'system.reset',
    subject: 'all data',
    detail:
      `cleared ${tables.length} table(s) and ${files} file(s); ` +
      `owner account kept; backup ${backup.ok ? backup.name : `failed: ${backup.error}`}`,
  });

  return {
    ok: true,
    tables: tables.length,
    removed: before,
    files,
    fileFailures,
    keptAccount: keepAccountId || null,
    backup: backup.ok ? { name: backup.name, bytes: backup.bytes } : { error: backup.error },
    switch: switchResult,
  };
}
