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

const { getDb } = await import('../src/db/index.js');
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
