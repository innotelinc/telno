/**
 * A STOP is a promise, and the platform keeps it.
 *
 * A carrier forwards the reply like any other text, so the word is the whole
 * signal: there is no flag on the message that says "this one is consent". What
 * is asserted here is the two halves that make the promise real — the word is
 * recognised as a request, and the send path can see it afterwards. A record
 * nobody consults would satisfy neither.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-optout-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.TELEPHONY_ENABLED = 'false';

const { getDb, db_ } = await import('../src/db/index.js');
const { recordInbound } = await import('../src/lib/sms.js');
const {
  clearConsent,
  consentKeyword,
  isOptedOut,
  optOutList,
  recordConsent,
} = await import('../src/lib/sms-optout.js');

getDb();

const DID = '+14132642700';
const PERSON = '+14155550123';

test('the word alone is the request', () => {
  assert.equal(consentKeyword('STOP'), 'stop');
  // A handset capitalises and a carrier may append a full stop.
  assert.equal(consentKeyword('Stop.'), 'stop');
  assert.equal(consentKeyword('  unsubscribe '), 'stop');
  // The carriers spell it both ways; one request.
  assert.equal(consentKeyword('stop all'), 'stop');
  assert.equal(consentKeyword('START'), 'start');
  assert.equal(consentKeyword('unstop'), 'start');
});

test('a sentence that merely mentions the word is not a request', () => {
  assert.equal(consentKeyword('please stop by tomorrow'), '');
  assert.equal(consentKeyword('can you start the campaign at nine'), '');
  assert.equal(consentKeyword(''), '');
  assert.equal(consentKeyword('stop the presses now'), '');
});

test('an inbound STOP is recorded, and the send path can see it', () => {
  const result = recordInbound({ from: PERSON, to: DID, body: 'STOP', providerId: 'carrier-1' });
  assert.equal(result.consent, 'stop');
  assert.equal(isOptedOut(PERSON), true);
  // The text itself is still a message on the page; consent is what it asked for.
  assert.equal(isOptedOut(DID), false);
});

test('a differently written number finds the same row', () => {
  recordConsent('(415) 555-0199', 'stop');
  assert.equal(isOptedOut('+14155550199'), true);
  clearConsent('+14155550199');
});

test('a later START puts the number back', () => {
  recordInbound({ from: PERSON, to: DID, body: 'START', providerId: 'carrier-2' });
  assert.equal(isOptedOut(PERSON), false);
  // It is remembered rather than deleted: who asked, and with which word.
  const row = optOutList().find((item) => item.number === PERSON);
  assert.equal(row?.state, 'opted_in');
  assert.equal(row?.keyword, 'start');
});

test('staff see the list, and can clear a request by hand', () => {
  recordConsent(PERSON, 'stop', 'sms');
  assert.ok(optOutList().some((item) => item.number === PERSON && item.state === 'opted_out'));
  assert.equal(clearConsent(PERSON), true);
  assert.equal(isOptedOut(PERSON), false);
  // Clearing twice is not an error, it is just nothing left to clear.
  assert.equal(clearConsent(PERSON), false);
});

test('a keyword that is not a request is left alone', () => {
  recordConsent(PERSON, 'maybe');
  assert.equal(isOptedOut(PERSON), false);
  assert.equal(optOutList().some((item) => item.number === PERSON), false);
});

/*
 * The record is only a promise if the route consults it. What is asserted here
 * is the refusal itself, on the endpoint that would otherwise queue the text:
 * a row nobody reads would let the next send through, and that send could not
 * be taken back once the carrier had it.
 */
const Fastify = (await import('fastify')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const { default: workspaceRoutes } = await import('../src/routes/workspace.js');

async function staffApp() {
  const app = Fastify();
  app.decorateRequest('account', null);
  app.decorate('requireRole', () => async (request) => {
    request.account = { id: 'acc_owner', email: 'owner@test' };
  });
  app.decorate('authenticateAny', async (request) => {
    request.account = { id: 'acc_owner', email: 'owner@test' };
  });
  app.setErrorHandler(errorHandler);
  await app.register(workspaceRoutes);
  return app;
}

test('the send route refuses an opted-out number, and queues nothing', async () => {
  const app = await staffApp();
  try {
    recordConsent(PERSON, 'stop', 'sms');
    const before = db_.get('SELECT COUNT(*) AS n FROM messages').n;
    const refused = await app.inject({
      method: 'POST',
      url: '/messages',
      payload: { to: PERSON, body: 'a follow-up text' },
    });
    assert.equal(refused.statusCode, 409, refused.body);
    assert.equal(refused.json().error.code, 'conflict');
    assert.match(refused.json().error.message, /asked to stop/);
    // Refused before the row exists: nothing is left half-queued.
    assert.equal(db_.get('SELECT COUNT(*) AS n FROM messages').n, before);

    // A web message is internal and never reaches a handset, so it is exempt.
    const web = await app.inject({
      method: 'POST',
      url: '/messages',
      payload: { to: PERSON, body: 'internal note', channel: 'web' },
    });
    assert.equal(web.statusCode, 201, web.body);

    // Clearing the request is the operator's way back to texting the number.
    clearConsent(PERSON);
    const sent = await app.inject({
      method: 'POST',
      url: '/messages',
      payload: { to: PERSON, body: 'after the clear' },
    });
    assert.equal(sent.statusCode, 201, sent.body);
  } finally {
    await app.close();
  }
});
