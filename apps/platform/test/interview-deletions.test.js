/**
 * A deleted report stays deleted.
 *
 * The grader writes one report per Dograh run, and deleting the report does not
 * delete the run. Before the tombstone, the next sweep read the same run, found
 * no row and wrote the report again: the page kept bringing back interviews
 * somebody had removed. Deleting a report must record that decision, and a
 * grader that re-posts the run must be told it will not be restored.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-interview-deletions-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.INTERVIEW_INGEST_KEY = 'test-interview-key';

const Fastify = (await import('fastify')).default;
const { getDb, db_ } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewsRoutes } = await import('../src/routes/interviews.js');
const { isRunDismissed } = await import('../src/lib/interview-dismissals.js');

getDb();

async function app(t) {
  const instance = Fastify();
  instance.decorate('requireRole', () => async () => {});
  instance.decorate('authenticateAny', async () => {
    throw new Error('no session in this test');
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(interviewsRoutes);
  t.after(() => instance.close());
  return instance;
}

const KEY = { 'x-interview-key': 'test-interview-key' };
const RUN = 'dograh-run-delete-me';

test('a permanently deleted report is not written again from the same run', async (t) => {
  const server = await app(t);

  const posted = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { runId: RUN, prospect: 'Delete Me', score: 70, verdict: 'hire', transcript: 'Interviewer: hi\nCandidate: hello' },
  });
  assert.equal(posted.statusCode, 201);
  const { id } = posted.json().report;

  const removed = await server.inject({
    method: 'POST',
    url: '/interviews/bulk-delete',
    payload: { ids: [id] },
  });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().deleted, 1);
  assert.equal(removed.json().dismissedRuns, 1);
  assert.equal(db_.get('SELECT id FROM interviews WHERE id = ?', [id]), undefined);
  assert.equal(isRunDismissed(RUN), true, 'the run is remembered as deleted on purpose');

  // The ingest endpoint is the other writer: a re-grade of the same run must
  // not quietly re-create the row.
  const again = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { runId: RUN, prospect: 'Delete Me', score: 91, verdict: 'strong_hire' },
  });
  assert.equal(again.statusCode, 410);
  assert.equal(again.json().error.code, 'report_deleted');
  assert.equal(db_.get('SELECT COUNT(*) AS n FROM interviews WHERE run_id = ?', [RUN]).n, 0);
});
