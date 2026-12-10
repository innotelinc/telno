/**
 * A raw CDR is kept, field for field, in a file per UTC day.
 *
 * The row in `calls` is the platform's reading; this journal is what the
 * switch actually sent, so a later audit can replay a merge that went wrong.
 * The directory is the data volume, never the image.
 *
 *   node --test test/cdr-archive.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveCdr } from '../src/telephony/cdr-archive.js';

function withDir(run) {
  const dir = mkdtempSync(join(tmpdir(), 'telno-cdr-'));
  const previous = process.env.TELNO_CDR_ARCHIVE_DIR;
  const previousDays = process.env.TELNO_CDR_ARCHIVE_DAYS;
  process.env.TELNO_CDR_ARCHIVE_DIR = dir;
  try {
    run(dir);
  } finally {
    if (previous === undefined) delete process.env.TELNO_CDR_ARCHIVE_DIR;
    else process.env.TELNO_CDR_ARCHIVE_DIR = previous;
    if (previousDays === undefined) delete process.env.TELNO_CDR_ARCHIVE_DAYS;
    else process.env.TELNO_CDR_ARCHIVE_DAYS = previousDays;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a CDR is kept verbatim in a file per UTC day', () => {
  withDir((dir) => {
    const inbound = {
      Event: 'Cdr',
      UniqueID: '1796000000.1',
      Source: '+18578107828',
      Destination: '+14135612020',
      DestinationContext: 'from-trunk',
      Channel: 'PJSIP/trunk-voipms-endpoint-00000001',
      Disposition: 'ANSWERED',
    };
    const ring = { ...inbound, UniqueID: '1796000000.2', Channel: 'PJSIP/webrtc-103-00000002', DestinationContext: 'internal' };
    assert.equal(
      archiveCdr(inbound, new Date('2026-12-10T03:59:59.000Z')),
      join(dir, 'cdr-2026-12-10.jsonl')
    );
    archiveCdr(ring, new Date('2026-12-10T04:00:01.000Z'));
    const lines = readFileSync(join(dir, 'cdr-2026-12-10.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.deepEqual(JSON.parse(lines[0]), { received_at: '2026-12-10T03:59:59.000Z', event: inbound });
    assert.equal(JSON.parse(lines[1]).event.Channel, ring.Channel);
  });
});

test('journals past the retention window are pruned, newer files and strays kept', () => {
  withDir((dir) => {
    process.env.TELNO_CDR_ARCHIVE_DAYS = '2';
    writeFileSync(join(dir, 'cdr-2024-01-01.jsonl'), 'expired\n');
    writeFileSync(join(dir, 'cdr-2026-12-09.jsonl'), 'inside\n');
    writeFileSync(join(dir, 'notes.txt'), 'not a journal\n');
    archiveCdr({ Event: 'Cdr', UniqueID: '1796000000.3' }, new Date('2026-12-10T12:00:00.000Z'));
    assert.equal(existsSync(join(dir, 'cdr-2024-01-01.jsonl')), false);
    assert.equal(existsSync(join(dir, 'cdr-2026-12-09.jsonl')), true);
    assert.equal(existsSync(join(dir, 'notes.txt')), true);
    assert.ok(readFileSync(join(dir, 'cdr-2026-12-10.jsonl'), 'utf8').includes('1796000000.3'));
  });
});

test('a retention of zero keeps every journal', () => {
  withDir((dir) => {
    process.env.TELNO_CDR_ARCHIVE_DAYS = '0';
    writeFileSync(join(dir, 'cdr-2024-01-01.jsonl'), 'keep\n');
    archiveCdr({ Event: 'Cdr', UniqueID: '1796000000.4' }, new Date('2026-12-10T12:00:00.000Z'));
    assert.equal(existsSync(join(dir, 'cdr-2024-01-01.jsonl')), true);
  });
});
