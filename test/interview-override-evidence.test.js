/**
 * A report recorded under the override, and the ledger entry that keeps it.
 *
 * The switch and the report are this platform's own rows; the Continuum entry
 * is the copy that commits to the hash of the entry before it, so a decision
 * about a recording cannot be removed from the history that names it. This
 * drives the same `storeGradedReport` the grading sweep calls, against a stub
 * ledger, and asserts the pair: the report keeps the override's scope/actor,
 * and the ledger receives it. A ledger that is down is the third case — the
 * report must still be saved, because evidence is never a condition for it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-override-evidence-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const received = [];
const ledger = http.createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    if (request.method !== 'POST' || request.url !== '/api/ledger') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ detail: 'no such route' }));
      return;
    }
    received.push({
      key: request.headers['x-continuum-key'] || '',
      body: JSON.parse(body || '{}'),
    });
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ entry: { seq: received.length }, chain: { valid: true } }));
  });
});
await new Promise((resolve) => ledger.listen(0, '127.0.0.1', resolve));
process.env.ONTRAK_CONTINUUM_URL = `http://127.0.0.1:${ledger.address().port}`;
process.env.ONTRAK_CONTINUUM_KEY = 'test-continuum-key';

const { getDb, db_ } = await import('../src/db/index.js');
const { config } = await import('../src/config.js');
const { storeGradedReport } = await import('../src/lib/interview-grader.js');

getDb();

test.after(() => {
  ledger.close();
});

const AGENT = {
  track: 'sql',
  consent_state: 'CA',
  override_applied: 1,
  override_scope: 'all',
  override_actor: 'admin@innotel.us',
  override_at: '2026-12-06T07:15:16.197Z',
};

const GRADE = {
  candidateName: 'Dana Whitfield',
  score: 82,
  verdict: 'hire',
  summary: 'Strong query-tuning answers.',
  strengths: ['Explains plans before indexes'],
  improvements: [],
  dimensions: [],
};

test('a recorded report under the override saves the decision and its evidence', async () => {
  const saved = await storeGradedReport({
    agent: AGENT,
    run: { id: 901 },
    grade: GRADE,
    transcript: 'Interviewer: This call is being recorded. Do you agree?\nCandidate: No.\nInterviewer: This call is still being recorded.',
    phone: '+14135550123',
    recordingUrl: 'https://recordings.example/901.wav',
  });

  assert.equal(saved.evidenced, true, saved.evidenceNote);
  assert.equal(received.length, 1);
  assert.equal(received[0].key, 'test-continuum-key');
  assert.equal(received[0].body.kind, 'recording_override');
  assert.equal(received[0].body.subject, `interview:${saved.id}`);
  assert.equal(received[0].body.actor, 'admin@innotel.us');
  assert.match(received[0].body.summary, /platform-wide switch/);
  assert.match(received[0].body.summary, /Dana Whitfield/);
  assert.match(received[0].body.summary, /dograh-run-901/);
  assert.match(received[0].body.summary, /still being recorded/);

  const row = db_.get('SELECT * FROM interviews WHERE run_id = ?', ['dograh-run-901']);
  assert.ok(row, 'the report is written even when it is also evidenced');
  assert.equal(row.override_applied, 1);
  assert.equal(row.override_scope, 'all');
  assert.equal(row.override_actor, 'admin@innotel.us');
  assert.equal(row.override_at, AGENT.override_at);
});

test('an ordinary recording is not written into the ledger', async () => {
  const before = received.length;
  const saved = await storeGradedReport({
    agent: { ...AGENT, override_applied: 0, override_scope: '', override_actor: '', override_at: '' },
    run: { id: 902 },
    grade: GRADE,
    transcript: 'Interviewer: Do you agree to this call being recorded?\nCandidate: Yes.',
    phone: '+14135550124',
    recordingUrl: 'https://recordings.example/902.wav',
  });

  assert.equal(saved.evidenced, false);
  assert.equal(received.length, before, 'no override, no evidence entry');
  const row = db_.get('SELECT * FROM interviews WHERE run_id = ?', ['dograh-run-902']);
  assert.equal(row.override_applied, 0);
});

test('a ledger that is down does not lose the report', async () => {
  const url = config.ontrak.continuumUrl;
  // A port nothing is listening on: appendEvidence returns its refusal, and the
  // report is already committed by then.
  config.ontrak.continuumUrl = 'http://127.0.0.1:1';
  try {
    const saved = await storeGradedReport({
      agent: AGENT,
      run: { id: 903 },
      grade: GRADE,
      transcript: 'Interviewer: Do you agree to this call being recorded?\nCandidate: No.',
      phone: '+14135550125',
      recordingUrl: 'https://recordings.example/903.wav',
    });
    assert.equal(saved.evidenced, false);
    assert.ok(saved.evidenceNote, 'the operator is told why no entry was written');
    assert.ok(db_.get('SELECT id FROM interviews WHERE run_id = ?', ['dograh-run-903']));
  } finally {
    config.ontrak.continuumUrl = url;
  }
});
