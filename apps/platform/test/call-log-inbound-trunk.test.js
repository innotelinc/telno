/**
 * An inbound carrier call is inbound, and the number on it is the caller's.
 *
 * The platform talks to the carrier directly on `trunk-voipms-endpoint`, whose
 * `context=from-trunk` hands every arriving call to `[registry]` and then to
 * `[internal]`, where the line is rung by extension. Judged by the context the
 * call ended in, an answered DID was written as `direction: internal`, and the
 * row kept the caller ID of the leg that rang the line
 * (`callerid="Customer Support" <103>`) instead of the number the call came
 * from: a call from +1 857 810 7828 to +1 413 561 2020 showed as an internal
 * call to the DID, with the line's own extension as the number.
 *
 * These are the events the switch sends for that call, in the order it sends
 * them: the carrier leg arrives in from-trunk, the line it rings is a leg of
 * its own with the endpoint's callerid, the line hangs up first, and the
 * carrier leg's CDR lands last.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-inbound-trunk-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { directionFor } = await import('../src/telephony/call-log.js');
const { ingestEvent } = await import('../src/telephony/index.js');
const { db_ } = await import('../src/db/index.js');

test('a call that enters in from-trunk is inbound after the dialplan moves it', () => {
  // The carrier leg of the answered DID: it arrived in from-trunk and the
  // dialplan handed it to internal to ring the line.
  assert.equal(directionFor('internal', 'PJSIP/trunk-voipms-endpoint-00000001', 'from-trunk'), 'inbound');
  // The line it rang is a leg of its own and is not inbound on its own.
  assert.equal(directionFor('internal', 'PJSIP/webrtc-103-00000002', 'internal'), 'internal');
  // A call that left through the trunk keeps its direction, whatever context
  // its channel was created in.
  assert.equal(directionFor('outbound', 'PJSIP/trunk-voipms-endpoint-00000003', 'internal'), 'outbound');
  // Nothing new happens to a call between two lines.
  assert.equal(directionFor('internal', 'PJSIP/webrtc-101-00000004', 'internal'), 'internal');
});

test('the answered DID is one inbound row, numbered by the caller', () => {
  const linked = '1796835964.34';
  const trunk = 'PJSIP/trunk-voipms-endpoint-00000034';
  const line = 'PJSIP/webrtc-103-00000035';
  const at = (second) => `2026-12-09 12:06:${String(second).padStart(2, '0')}`;
  const event = (Event, extra) => ({ Event, Linkedid: linked, ...extra });

  // The carrier leg arrives first, addressed to the DID, in from-trunk.
  ingestEvent(event('Newchannel', {
    Uniqueid: linked,
    Channel: trunk,
    Context: 'from-trunk',
    CallerIDNum: '+18578107828',
    Exten: '4135612020',
  }));
  // The line it rings is a leg of its own, carrying the endpoint's callerid.
  ingestEvent(event('Newchannel', {
    Uniqueid: '1796835964.44',
    Channel: line,
    Context: 'internal',
    CallerIDNum: '103',
    Exten: '103',
  }));
  // The line hangs up first: this is the event that opened the row.
  ingestEvent(event('Hangup', {
    Uniqueid: '1796835964.44',
    Channel: line,
    Context: 'internal',
    Cause: '16',
  }));
  // Then the carrier leg hangs up, in the context the dialplan handed it to.
  ingestEvent(event('Hangup', {
    Uniqueid: linked,
    Channel: trunk,
    Context: 'internal',
    Cause: '16',
  }));
  // And its CDR lands last, as cdr_manager sends it.
  ingestEvent(event('Cdr', {
    UniqueID: linked,
    Channel: trunk,
    Source: '+18578107828',
    Destination: '4135612020',
    DestinationContext: 'internal',
    StartTime: at(4),
    AnswerTime: at(16),
    EndTime: at(42),
    Duration: '38',
    BillableSeconds: '12',
    Disposition: 'ANSWERED',
  }));

  const rows = db_.all('SELECT * FROM calls WHERE call_id = ?', [linked]);
  assert.equal(rows.length, 1, 'one call, one row');
  const [row] = rows;
  assert.equal(row.direction, 'inbound');
  // The caller, not the extension the endpoint stamped on the line's leg.
  assert.equal(row.from_number, '+18578107828');
  // The DID that was dialled, in the form the console stores numbers in.
  assert.equal(row.to_number, '+14135612020');
  assert.equal(row.trunk, 'voipms-endpoint');
});
