/**
 * A recorded call is linked to its recording.
 *
 * MixMonitorStart/MixMonitorStop carry the channel snapshot, not a filename
 * (Asterisk's manager_channels.c publishes only the snapshot), so the filename
 * has to come from the dialplan convention `<UNIQUEID>.wav`. Reading only
 * `Filename` left every recorded call with an empty recording field.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-recording-attach-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { ingestEvent } = await import('../src/telephony/index.js');
const { db_ } = await import('../src/db/index.js');

test('a MixMonitorStart carrying only the channel snapshot attaches the recording', () => {
  const linked = '1798572619.6';
  const trunk = 'PJSIP/trunk-voipms-endpoint-00000006';
  const event = (Event, extra) => ({ Event, Linkedid: linked, ...extra });

  ingestEvent(event('Newchannel', {
    Uniqueid: linked,
    Channel: trunk,
    Context: 'from-trunk',
    CallerIDNum: '+14134210134',
    Exten: '4132642700',
  }));
  ingestEvent(event('MixMonitorStart', {
    Uniqueid: linked,
    Channel: trunk,
    Context: 'from-trunk',
  }));
  ingestEvent(event('Hangup', {
    Uniqueid: linked,
    Channel: trunk,
    Context: 'from-trunk',
    Cause: '16',
  }));
  ingestEvent(event('Cdr', {
    UniqueID: linked,
    Channel: trunk,
    Source: '+14134210134',
    Destination: '4132642700',
    DestinationContext: 'from-trunk',
    StartTime: '2026-12-29 14:30:19',
    AnswerTime: '2026-12-29 14:30:20',
    EndTime: '2026-12-29 14:31:33',
    Duration: '74',
    BillableSeconds: '73',
    Disposition: 'ANSWERED',
  }));

  const row = db_.get('SELECT recording FROM calls WHERE call_id = ?', [linked]);
  assert.equal(row.recording, '1798572619.6.wav');
});
