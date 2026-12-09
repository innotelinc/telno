/**
 * A report that leaves the console.
 *
 * The Print button and the email attachment are one document: the PDF is built
 * from the row every time, so a re-grade cannot leave an old file attached to a
 * new score. The email test runs with no mail key on purpose — the route must
 * answer "not configured" rather than pretend the report went out.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-interview-report-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
delete process.env.RESEND_API_KEY;
delete process.env.MAILJET_API_KEY;
delete process.env.MAILJET_API_SECRET;
delete process.env.EMAIL_PROVIDER;

const Fastify = (await import('fastify')).default;
const { getDb, db_ } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewsRoutes } = await import('../src/routes/interviews.js');

getDb();

const ID = 'int_report_test';
db_.run(
  `INSERT INTO interviews
     (id, track, prospect, phone, score, verdict, summary, strengths, improvements,
      dimensions, transcript, recording_url, consent_state, disclaimer,
      caller_location, confirmed_state, run_id, graded_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [
    ID,
    'sql',
    'Dana Whitfield',
    '+14135550123',
    82,
    'hire',
    'Strong query-tuning answers, clear on data quality.',
    JSON.stringify(['Explains plans before indexes']),
    JSON.stringify(['Could give a sharper cost estimate']),
    JSON.stringify([{ name: 'Query tuning', score: 88, evidence: 'Uses EXPLAIN ANALYZE first — checks the plan.' }]),
    'Interviewer: This call is being recorded. The law in Texas requires one party to agree. Do you agree to this call being recorded?\nCandidate: Yes.\nInterviewer: Tell me about a slow query — one you fixed.',
    'https://recordings.example/1.wav',
    'TX',
    'This call is being recorded for quality and review.',
    'Austin, Texas.',
    'TX',
    'dograh-run-77',
    new Date().toISOString(),
  ],
);

async function app(t) {
  const instance = Fastify();
  instance.decorate('authenticate', async (request) => {
    request.account = { id: 'acct_test', email: 'ops@example.com', role: 'owner' };
  });
  instance.decorate('requireRole', () => async (request) => {
    request.account = { id: 'acct_test', email: 'ops@example.com', role: 'owner' };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(interviewsRoutes);
  t.after(() => instance.close());
  return instance;
}

test('the report PDF carries the grade, the notice and the transcript', async (t) => {
  const server = await app(t);
  const response = await server.inject({ method: 'GET', url: `/interviews/${ID}/report.pdf` });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type'], /application\/pdf/);
  assert.match(response.headers['content-disposition'], /dana-whitfield-interview-report\.pdf/);
  const body = response.rawPayload.toString('latin1');
  assert.ok(body.startsWith('%PDF-1.4'));
  assert.match(body, /Dana Whitfield/);
  assert.match(body, /Recording notice played/);
  assert.match(body, /EXPLAIN ANALYZE/);
  // The PDF writer escapes parentheses, so assert on the unescaped prefix.
  assert.match(body, /Caller location: Austin, Texas/);
  assert.match(body, /TX/);
  // The row's own punctuation goes through the endpoint: an em dash in the
  // transcript and the curly quotes around the grader's evidence are drawn as
  // WinAnsi, not replaced with question marks.
  assert.match(body, /slow query \x97 one you fixed/);
  assert.match(body, /\x93Uses EXPLAIN ANALYZE first \x97 checks the plan\.\x94/);
});

test('the PDF draws the transcript\'s punctuation instead of replacing it', async () => {
  const { buildPdf } = await import('../src/lib/pdf.js');
  // A mono block is not wrapped, so the encoded line is found as written.
  const body = buildPdf([{ style: 'mono', text: 'one — two “quote” • bullet … done · José' }]).toString('latin1');
  assert.match(body, /\(one \x97 two \x93quote\x94 \x95 bullet \x85 done \xb7 Jos\xe9\) Tj/);
  // Characters WinAnsi still cannot draw keep the old, visible fallback.
  const fallback = buildPdf([{ style: 'mono', text: 'ok 中文' }]).toString('latin1');
  assert.match(fallback, /\(ok \?\?\) Tj/);
});

test('the email says where the caller confirmed they were', async () => {
  const { interviewEmail } = await import('../src/lib/interview-report.js');
  const row = db_.get('SELECT * FROM interviews WHERE id = ?', [ID]);
  const mail = interviewEmail(row);
  assert.match(mail.text, /Caller confirmed: Austin, Texas \(TX\)\./);
  assert.match(mail.html, /Caller confirmed: Austin, Texas \(TX\)\./);
});

test('the email can carry the recording, and skips one it cannot', async (t) => {
  const { createServer } = await import('node:http');
  const audio = Buffer.from('RIFF....WAVEfmt ');
  const server = createServer((request, response) => {
    if (request.url === '/note.txt') {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('not audio');
      return;
    }
    if (request.url === '/huge.wav') {
      response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(20 * 1024 * 1024) });
      response.end(audio);
      return;
    }
    response.writeHead(200, { 'content-type': 'audio/wav', 'content-length': String(audio.length) });
    response.end(audio);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address();
  const row = db_.get('SELECT * FROM interviews WHERE id = ?', [ID]);
  const { interviewAudioAttachment } = await import('../src/lib/interview-report.js');

  const file = await interviewAudioAttachment({ ...row, recording_url: `http://127.0.0.1:${port}/call.wav` });
  assert.equal(file.filename, 'dana-whitfield-interview-audio.wav');
  assert.equal(file.contentType, 'audio/wav');
  assert.deepEqual(file.content, audio);

  // A non-audio response, a file over the provider's budget and no URL at all
  // all leave the PDF alone rather than failing the send.
  assert.equal(await interviewAudioAttachment({ ...row, recording_url: `http://127.0.0.1:${port}/note.txt` }), null);
  assert.equal(await interviewAudioAttachment({ ...row, recording_url: `http://127.0.0.1:${port}/huge.wav` }), null);
  assert.equal(await interviewAudioAttachment({ ...row, recording_url: '' }), null);
});

test('emailing with no mail key is answered, not swallowed', async (t) => {
  const server = await app(t);
  const response = await server.inject({
    method: 'POST',
    url: `/interviews/${ID}/email`,
    payload: { to: 'hiring@example.com', note: 'Please review before Thursday.' },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().sent, false);
  assert.equal(response.json().provider, 'console');
  assert.equal(response.json().error, 'email_not_configured');
  assert.equal(response.json().to, 'hiring@example.com');

  // The audit entry names the recipient, the report and the outcome, so a
  // later delivery question can be answered from the trail.
  const event = db_.get(
    "SELECT * FROM events WHERE action = 'interviews.emailed' ORDER BY id DESC LIMIT 1",
  );
  assert.match(event.detail, /hiring@example\.com/);
  assert.match(event.detail, new RegExp(ID));
  assert.match(event.detail, /failed: email_not_configured/);
});

test('a malformed recipient is refused before any mail is attempted', async (t) => {
  const server = await app(t);
  const response = await server.inject({
    method: 'POST',
    url: `/interviews/${ID}/email`,
    payload: { to: 'not-an-address' },
  });
  assert.equal(response.statusCode, 400);
  assert.match(response.json().error.message, /valid address/);
});

test('a report recorded under the override names the decision and the operator', async () => {
  const { interviewPdf, interviewEmail } = await import('../src/lib/interview-report.js');
  const row = {
    prospect: 'Dana Whitfield',
    track: 'sql',
    score: 82,
    verdict: 'hire',
    recording_url: 'https://recordings.example/1.wav',
    consent_state: 'CA',
    override_applied: 1,
    override_scope: 'all',
    override_actor: 'admin@innotel.us',
    override_at: '2026-12-06T13:05:00.000Z',
    graded_at: '2026-12-06T13:10:00.000Z',
  };
  const pdf = interviewPdf(row).toString('latin1');
  assert.match(pdf, /Recording override/);
  assert.match(pdf, /platform-wide switch/);
  assert.match(pdf, /admin@innotel\.us/);

  const mail = interviewEmail(row);
  assert.match(mail.text, /Recording override: Yes/);
  assert.match(mail.text, /still being recorded/);
  assert.match(mail.html, /admin@innotel\.us/);
});

test('a missing report is a 404 for both the PDF and the email', async (t) => {
  const server = await app(t);
  const pdf = await server.inject({ method: 'GET', url: '/interviews/int_nope/report.pdf' });
  assert.equal(pdf.statusCode, 404);
  const email = await server.inject({
    method: 'POST',
    url: '/interviews/int_nope/email',
    payload: { to: 'hiring@example.com' },
  });
  assert.equal(email.statusCode, 404);
});
