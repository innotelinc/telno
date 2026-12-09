/**
 * The public directory's own workflow, end to end.
 *
 * A visitor submits a number, the owner code verifies it, an operator approves
 * it, and the listing appears both when browsing and when searching. The test
 * uses the console delivery channel and exposes its code, so it proves the
 * route and the registry without sending mail or SMS.
 *
 *   node --test test/directory-submission.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-directory-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.DEV_EXPOSE_VERIFICATION_CODES = '1';

const Fastify = (await import('fastify')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const directoryRoutes = (await import('../src/routes/directory.js')).default;

const operator = { email: 'operator@example.test', role: 'owner', account_kind: 'staff' };

async function buildApp() {
  const app = Fastify();
  app.decorate('authenticate', async (request) => {
    request.account = operator;
  });
  app.decorate('requireRole', (...roles) => async (request) => {
    assert.ok(roles.includes(operator.role), `the ${operator.role} role may use this route`);
    request.account = operator;
  });
  app.setErrorHandler(errorHandler);
  await app.register(directoryRoutes);
  return app;
}

const post = (app, url, payload = {}) => app.inject({ method: 'POST', url, payload });
const get = (app, url) => app.inject({ method: 'GET', url });

test('a submission is verified, approved, browsed and searched', async (t) => {
  const app = await buildApp();
  t.after(() => app.close());

  const number = '+14135550142';
  const name = 'Codebuff Test Listing';
  const created = await post(app, '/public/submissions', {
    number,
    name,
    kind: 'business',
    city: 'Springfield',
    country: 'US',
    website: 'example.com',
    email: 'owner@example.com',
  });
  assert.equal(created.statusCode, 201, created.body);
  const submission = created.json();
  assert.equal(submission.status, 'awaiting_verification');
  assert.match(submission.devCode || '', /^\d{6}$/, 'the test channel exposes its code');

  const wrongCode = submission.devCode === '000000' ? '000001' : '000000';
  const wrong = await post(app, `/public/submissions/${submission.id}/verify`, { code: wrongCode });
  assert.equal(wrong.statusCode, 400);

  const verified = await post(app, `/public/submissions/${submission.id}/verify`, { code: submission.devCode });
  assert.equal(verified.statusCode, 200, verified.body);
  assert.equal(verified.json().status, 'verified');

  const approved = await post(app, `/submissions/${submission.id}/approve`);
  assert.equal(approved.statusCode, 200, approved.body);
  assert.equal(approved.json().ok, true);

  const browse = await get(app, '/public/search');
  assert.equal(browse.statusCode, 200);
  const browsed = browse.json();
  assert.equal(browsed.mode, 'browse');
  assert.ok(browsed.results.some((row) => row.name === name), 'browse lists the approved entry');
  const browsedRow = browsed.results.find((row) => row.name === name);
  assert.equal(browsedRow.verified, true);

  const search = await get(app, '/public/search?q=codebuff');
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().mode, 'text');
  assert.equal(search.json().results[0].e164, number);
  assert.equal(search.json().results[0].name, name);
});
