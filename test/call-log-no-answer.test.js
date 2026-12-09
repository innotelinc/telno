/**
 * A missed call is not a failed call.
 *
 * A click-to-call to a desk phone that nobody picks up ends with the switch
 * reporting `No route to destination`: the Dial also tried the browser endpoint,
 * whose AOR has no device, and that branch is the one that fails. The row used to
 * read `failed`, so an operator who simply could not reach the phone saw a red
 * failure in the call log. The ring is the fact that settles it.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { dispositionForCdr, dispositionForHangup } = await import('../src/telephony/call-log.js');

test('a line that rang and was not answered is a missed call, not a failure', () => {
  // The live click-to-call: Local/s@marketing-101 rang PJSIP/101 for 25 seconds,
  // nobody answered, and the hangup cause was 3 / No route to destination.
  assert.equal(
    dispositionForHangup({ answered: false, billsec: 0, cause: '3', rang: true }),
    'no-answer'
  );
  // The CDR for the same call says FAILED, so it needs the same correction.
  assert.equal(dispositionForCdr('FAILED', { rang: true }), 'no-answer');
});

test('a cause that says nobody answered is taken at its word', () => {
  // The live click-to-call to a cell: the carrier rang the handset, the fax line
  // that had answered hung up first, and the switch reported cause 19.
  assert.equal(
    dispositionForHangup({ answered: false, billsec: 0, cause: '19', rang: false }),
    'no-answer'
  );
  assert.equal(dispositionForCdr('FAILED', { cause: 'User alerting, no answer' }), 'no-answer');
  // Congestion is still a failure: nobody's phone rang.
  assert.equal(dispositionForCdr('FAILED', { cause: 'Circuit/channel congestion' }), 'failed');
});

test('nothing rang, so the call really did fail', () => {
  assert.equal(
    dispositionForHangup({ answered: false, billsec: 0, cause: '3', rang: false }),
    'failed'
  );
  assert.equal(dispositionForCdr('FAILED', { rang: false }), 'failed');
});

test('the four verdicts a completed call can have are unchanged', () => {
  assert.equal(dispositionForHangup({ answered: true, billsec: 41, cause: '16' }), 'answered');
  assert.equal(dispositionForHangup({ answered: true, billsec: 0, cause: '16' }), 'no-answer');
  // A caller who hangs up while the phone rings is cause 16, ring or not.
  assert.equal(dispositionForHangup({ answered: false, billsec: 0, cause: '16' }), 'no-answer');
  assert.equal(dispositionForHangup({ answered: false, billsec: 0, cause: '17' }), 'failed');
  assert.equal(dispositionForCdr('ANSWERED'), 'answered');
  assert.equal(dispositionForCdr('BUSY'), 'busy');
  assert.equal(dispositionForCdr('NO ANSWER'), 'no-answer');
  assert.equal(dispositionForCdr('SOMETHING NEW'), 'unknown');
  // A record that has no disposition at all must not be invented.
  assert.equal(dispositionForCdr(undefined, { rang: true }), 'unknown');
});
