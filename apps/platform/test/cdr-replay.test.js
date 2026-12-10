/**
 * A call can be replayed from the raw CDR journal.
 *
 * The row is a reading; the journal is the evidence. A repair has to be argued
 * from the legs the switch actually sent, merged by the same rules the ingest
 * uses, so the journal is read by call id, by leg id and by channel.
 *
 *   node --test test/cdr-replay.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveCdr } from '../src/telephony/cdr-archive.js';
import { legsForCall, replayCall } from '../src/telephony/cdr-replay.js';

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-replay-'));
  const previous = process.env.TELNO_CDR_ARCHIVE_DIR;
  process.env.TELNO_CDR_ARCHIVE_DIR = dir;
  try {
    run(dir);
  } finally {
    if (previous === undefined) delete process.env.TELNO_CDR_ARCHIVE_DIR;
    else process.env.TELNO_CDR_ARCHIVE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
}

const trunk = {
  Event: 'Cdr',
  UniqueID: '1796000000.1',
  Linkedid: '1796000000.1',
  Source: '+15551234567',
  Destination: '+14135612020',
  DestinationContext: 'from-trunk',
  Channel: 'PJSIP/trunk-voipms-endpoint-00000001',
  StartTime: '2026-12-10 09:00:00',
  AnswerTime: '2026-12-10 09:00:02',
  EndTime: '2026-12-10 09:00:30',
  Duration: '30',
  BillableSeconds: '28',
  Disposition: 'ANSWERED',
  'Cause-txt': 'Normal Clearing',
  Cost: '0.02',
};

// The line the call rang: its own CDR names the extension, not the caller.
const line = {
  ...trunk,
  UniqueID: '1796000000.2',
  Source: '103',
  Destination: '103',
  DestinationContext: 'internal',
  Channel: 'PJSIP/webrtc-103-00000002',
  AnswerTime: '2026-12-10 09:00:02',
};

const other = {
  ...trunk,
  UniqueID: '1796000001.1',
  Linkedid: '1796000001.1',
  Source: '+15550001111',
  Destination: '+14135612021',
  Channel: 'PJSIP/trunk-voipms-endpoint-00000009',
};

test('a call replays from the legs that share its journal id', () => {
  withDir((dir) => {
    archiveCdr(trunk, new Date('2026-12-10T14:00:00.000Z'));
    archiveCdr(line, new Date('2026-12-10T14:00:31.000Z'));
    archiveCdr(other, new Date('2026-12-10T14:05:00.000Z'));

    const legs = legsForCall('1796000000.1', { dir });
    assert.equal(legs.length, 2);
    assert.equal(legs[0].event.Uniqueid ?? legs[0].event.UniqueID, '1796000000.1');

    const { journaled, files, replay } = replayCall('1796000000.1', { dir, zone: 'America/New_York' });
    assert.equal(journaled, true);
    assert.deepEqual(files, ['cdr-2026-12-10.jsonl']);
    assert.equal(replay.direction, 'inbound');
    assert.equal(replay.from_number, '+15551234567');
    assert.equal(replay.to_number, '+14135612020');
    assert.equal(replay.trunk, 'voipms-endpoint');
    assert.equal(replay.disposition, 'answered');
    assert.equal(replay.billsec, 28);
    assert.equal(replay.started_at, '2026-12-10T14:00:00.000Z');
  });
});

test('a row keyed on one leg still finds the legs beside it', () => {
  withDir((dir) => {
    archiveCdr(trunk, new Date('2026-12-10T14:00:00.000Z'));
    archiveCdr(line, new Date('2026-12-10T14:00:31.000Z'));
    assert.equal(legsForCall('1796000000.2', { dir }).length, 2);
    assert.equal(replayCall('1796000000.2', { dir }).replay.direction, 'inbound');
  });
});

test('the day filter does not reach into an older journal, and a missing call is not invented', () => {
  withDir((dir) => {
    archiveCdr(trunk, new Date('2026-12-08T14:00:00.000Z'));
    assert.equal(legsForCall('1796000000.1', { dir, day: '2026-12-10' }).length, 0);
    assert.equal(legsForCall('1796000000.1', { dir, day: '2026-12-09' }).length, 1);

    const missing = replayCall('1796999999.9', { dir });
    assert.equal(missing.journaled, false);
    assert.equal(missing.replay, null);
    assert.deepEqual(missing.legs, []);
  });
});

test('a journaled ingress keeps an internal-looking CDR inbound on replay', () => {
  withDir((dir) => {
    archiveCdr(
      { ...trunk, DestinationContext: 'internal' },
      new Date('2026-12-10T14:00:00.000Z'),
      'from-trunk'
    );
    assert.equal(replayCall('1796000000.1', { dir }).replay.direction, 'inbound');
  });
});
