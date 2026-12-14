import { db_, now } from '../db/index.js';

/**
 * Interviews that were deleted on purpose.
 *
 * A report is written from a Dograh run. Deleting the report removes the row but
 * not the run, so the next grading sweep read the same run, found no row for it
 * and wrote the report again: the page kept bringing back interviews somebody
 * had deleted. Recording the run id here is what makes a deletion stick — the
 * sweep skips it, and the ingest endpoint refuses to re-post it.
 *
 * The tombstone holds only the run id and who removed it. The call, its
 * transcript and its recording stay in Dograh, so nothing is erased.
 */

/** Remember that this run's report was deleted, so no sweep brings it back. */
export function dismissRun(runId, { reportId = '', actor = '' } = {}) {
  const value = String(runId || '').trim();
  if (!value) return false;
  db_.run(
    `INSERT INTO interview_deletions (run_id, report_id, actor, deleted_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(run_id) DO UPDATE SET
       report_id = excluded.report_id,
       actor = excluded.actor,
       deleted_at = excluded.deleted_at`,
    [value, String(reportId || ''), String(actor || ''), now()]
  );
  return true;
}

/** Whether a run was deleted on purpose — the sweep's one skip rule. */
export function isRunDismissed(runId) {
  const value = String(runId || '').trim();
  if (!value) return false;
  return !!db_.get('SELECT run_id FROM interview_deletions WHERE run_id = ?', [value]);
}

/** Every dismissed run id, for a caller that wants to filter a list once. */
export function dismissedRunIds() {
  return db_.all('SELECT run_id FROM interview_deletions').map((row) => row.run_id);
}
