/**
 * A report with nothing in it is refused, not stored.
 *
 * The grader POSTs one row per hang-up, and a run that lost its payload used to
 * land as a row with no prospect, no phone and no run id: a record nobody can
 * attribute and a re-grade cannot find. `/public/interviews/reports` answers 422
 * `blank_report` instead, before the insert, so the table stays a list of graded
 * interviews.
 *
 * The rule is narrow on purpose — either identifier is enough — because the
 * grader may name a run without naming a candidate, and a re-grade of that run
 * has to keep working.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-interview-ingest-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.INTERVIEW_INGEST_KEY = 'test-interview-key';

const Fastify = (await import('fastify')).default;
const { getDb, db_ } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewsRoutes } = await import('../src/routes/interviews.js');

getDb();

/** The console decorates these on the real instance; this endpoint needs none
 * of them for a keyed report, so a request without the key is simply refused. */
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
const count = () => db_.get('SELECT COUNT(*) AS n FROM interviews').n;

test('a report with no prospect and no run id is refused and writes nothing', async (t) => {
  const server = await app(t);
  const before = count();

  const empty = await server.inject({ method: 'POST', url: '/public/interviews/reports', headers: KEY, payload: {} });
  assert.equal(empty.statusCode, 422);
  assert.equal(empty.json().error.code, 'blank_report');
  assert.match(empty.json().error.message, /prospect or a runId/);

  // Whitespace is not an identity either, and a score with nothing to attach it
  // to is exactly the row this refuses.
  const blank = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { prospect: '   ', score: 91, verdict: 'hire', transcript: 'Q: tell me about yourself' },
  });
  assert.equal(blank.statusCode, 422);
  assert.equal(count(), before, 'a refused report must not reach the table');
});

test('a prospect is enough, and so is a run id', async (t) => {
  const server = await app(t);

  const named = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { prospect: 'Dana Whitfield', track: 'it', score: 88, verdict: 'hire' },
  });
  assert.equal(named.statusCode, 201);
  assert.equal(named.json().report.prospect, 'Dana Whitfield');
  assert.equal(named.json().report.runId, '');

  const runOnly = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { runId: 'run_2026_12_01_a', score: 74, verdict: 'maybe', transcript: 'graded from audio' },
  });
  assert.equal(runOnly.statusCode, 201);
  assert.equal(runOnly.json().report.runId, 'run_2026_12_01_a');
  assert.equal(runOnly.json().replaced, false);

  // The run id is what a re-grade matches on, so the same run updates its row
  // rather than adding a second one — still unnamed, still accepted.
  const regraded = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: {
      runId: 'run_2026_12_01_a',
      score: 81,
      verdict: 'hire',
      recordingUrl: 'https://agent.telno.services/api/v1/artifacts/run_2026_12_01_a/recording',
      consentState: 'ca',
    },
  });
  assert.equal(regraded.statusCode, 200);
  assert.equal(regraded.json().replaced, true);
  assert.equal(regraded.json().report.id, runOnly.json().report.id);
  assert.equal(regraded.json().report.score, 81);
  // The report keeps the audio and the notice beside the grade.
  assert.equal(regraded.json().report.recordingUrl, 'https://agent.telno.services/api/v1/artifacts/run_2026_12_01_a/recording');
  assert.equal(regraded.json().report.recording.state, 'CA');
  assert.equal(regraded.json().report.recording.stateName, 'California');
  assert.equal(regraded.json().report.recording.consent, 'all');
  assert.equal(count(), 2, 'one named report and one run, not one per post');
});

test('a recording link that is not http is dropped, not stored', async (t) => {
  const server = await app(t);
  const posted = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: { prospect: 'Audio check', recordingUrl: 'javascript:alert(1)', consentState: 'ZZ' },
  });
  assert.equal(posted.statusCode, 201);
  assert.equal(posted.json().report.recordingUrl, '');
  assert.equal(posted.json().report.recording, null);
  assert.equal(posted.json().report.recording?.state, undefined);
});

test('the key is still the only way in without a session', async (t) => {
  const server = await app(t);
  const before = count();

  const anonymous = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: { 'x-interview-key': 'wrong-key' },
    payload: { prospect: 'Should not be stored' },
  });
  assert.equal(anonymous.statusCode, 401);
  assert.equal(count(), before);
});

test('the notice played on the call is kept with the report', async (t) => {
  const server = await app(t);
  const notice =
    'This call is being recorded. The law in California requires everyone on the call to agree to being recorded. Do you agree to this call being recorded?';
  const res = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: {
      runId: 'run-notice-1',
      prospect: 'Notice Test',
      recordingUrl: 'https://recordings.example/1.wav',
      consentState: 'CA',
      disclaimer: notice,
    },
  });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().report.disclaimer, notice);
  assert.equal(res.json().report.recordingUrl, 'https://recordings.example/1.wav');
});

test('where the caller said they were is kept with the report', async (t) => {
  const server = await app(t);
  const res = await server.inject({
    method: 'POST',
    url: '/public/interviews/reports',
    headers: KEY,
    payload: {
      runId: 'run-location-1',
      prospect: 'Location Test',
      callerLocation: 'Austin, Texas.',
      confirmedState: 'tx',
    },
  });
  assert.equal(res.statusCode, 201);
  assert.equal(res.json().report.callerLocation, 'Austin, Texas.');
  assert.equal(res.json().report.callerCity, 'Austin');
  assert.equal(res.json().report.confirmedState, 'TX');
  assert.equal(res.json().report.confirmedStateName, 'Texas');
});
