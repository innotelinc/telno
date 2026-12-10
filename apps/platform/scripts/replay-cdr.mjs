#!/usr/bin/env node
/**
 * Replay one call from the raw CDR journal.
 *
 *   node scripts/replay-cdr.mjs <call-id> [journal-dir]
 *
 * The `calls` row is the platform's reading of the switch records, and a repair
 * has to be argued from the records themselves. This prints every leg the
 * journal holds for the call and the row those legs merge to under the same
 * rules the live ingest uses. It is read-only: write a repair through the
 * audited path, not from here.
 */
import { replayCall } from '../src/telephony/cdr-replay.js';

const [callId, dir] = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
if (!callId) {
  console.error('usage: node scripts/replay-cdr.mjs <call-id> [journal-dir]');
  process.exit(1);
}

const result = replayCall(callId, dir ? { dir } : {});
if (!result.journaled) {
  console.error(`no journal records for ${callId} in ${result.files.length ? result.files.join(', ') : 'the archive'}`);
  process.exit(2);
}

for (const { file, received_at: receivedAt, event } of result.legs) {
  console.log(
    [
      `received ${receivedAt}`,
      `file ${file}`,
      event.StartTime,
      event.Uniqueid || event.UniqueID,
      event.Linkedid ? `linked ${event.Linkedid}` : '',
      event.Channel,
      event.DestinationContext,
      `${event.Source || '?'} -> ${event.Destination || '?'}`,
      event.Disposition,
      event['Cause-txt'] || '',
    ]
      .filter(Boolean)
      .join('  ')
  );
}
console.log(JSON.stringify(result.replay, null, 2));
