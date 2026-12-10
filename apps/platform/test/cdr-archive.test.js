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
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { archiveCdr } from '../src/telephony/cdr-archive.js';

test('a CDR is kept verbatim in a file per UTC day', () => {
  const dir = mkdtempSync(join(tmpdir(), 'telno-cdr-'));
  const previous = process.env.TELNO_CDR_ARCHIVE_DIR;
  process.env.TELNO_CDR_ARCHIVE_DIR = dir;
  try {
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
  } finally {
    if (previous === undefined) delete process.env.TELNO_CDR_ARCHIVE_DIR;
    else process.env.TELNO_CDR_ARCHIVE_DIR = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
