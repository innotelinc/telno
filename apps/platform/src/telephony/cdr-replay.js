import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cdrFields, mergeFields } from './call-log.js';

const DAY_FILE = /^cdr-(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export const journalDir = () => process.env.TELNO_CDR_ARCHIVE_DIR || '/data/cdr-archive';

const dayBefore = (day) => {
  const at = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isNaN(at) ? '' : new Date(at - DAY_MS).toISOString().slice(0, 10);
};

const idOf = (value) => {
  const text = String(value ?? '').trim();
  return !text || text === '(none)' ? '' : text;
};

/**
 * Every CDR in the journal, oldest file first.
 *
 * `day` narrows the read to one UTC day and the day before it, because a call
 * that started before midnight can finish after it. A torn line is skipped: a
 * half-written record is not evidence.
 */
function* entries(dir, { day } = {}) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const before = day ? dayBefore(day) : '';
  for (const name of names.filter((entry) => DAY_FILE.test(entry)).sort()) {
    if (day) {
      const fileDay = DAY_FILE.exec(name)[1];
      if (fileDay !== day && fileDay !== before) continue;
    }
    let text;
    try {
      text = readFileSync(join(dir, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record?.event?.Event === 'Cdr') yield { file: name, ...record };
      } catch {
        // Ignore a line that is not a record.
      }
    }
  }
}

/**
 * The raw records that belong to one call.
 *
 * A row is keyed on the call's Linkedid or on whichever leg was heard first, so
 * the journal cannot be matched by one key alone. The call is grown from the
 * key: a record joins when it names that id as its own leg or as its call, and
 * then its channel and the leg it bridged to join too. Channel names carry the
 * switch's unique suffix, so two calls cannot be joined by a reused name.
 */
export function legsForCall(callId, { dir = journalDir(), day = '' } = {}) {
  const wanted = idOf(callId);
  if (!wanted) return [];
  const all = [...entries(dir, { day })];
  const ids = new Set([wanted]);
  const channels = new Set();
  const picked = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    all.forEach((record, index) => {
      if (picked.has(index)) return;
      const event = record.event;
      const leg = idOf(event.Uniqueid || event.UniqueID);
      const linked = idOf(event.Linkedid);
      const joins =
        (leg && ids.has(leg)) ||
        (linked && ids.has(linked)) ||
        [event.Channel, event.DestinationChannel].some((channel) => channel && channels.has(channel));
      if (!joins) return;
      picked.add(index);
      changed = true;
      if (leg) ids.add(leg);
      if (linked) ids.add(linked);
      if (event.Channel) channels.add(event.Channel);
      if (event.DestinationChannel) channels.add(event.DestinationChannel);
    });
  }
  return [...picked].sort((a, b) => a - b).map((index) => all[index]);
}

/**
 * What the journal says a call was, merged by the ingest's own rules.
 *
 * This is the replay a repair is argued from: the row may have been rewritten,
 * but the records were not. Two live facts are absent from the journal and are
 * therefore not replayed — whether a leg rang (missed vs failed) and the
 * recording file (MixMonitor is not a CDR).
 */
export function replayCall(callId, { dir = journalDir(), day = '', zone = '' } = {}) {
  const legs = legsForCall(callId, { dir, day });
  let replay = null;
  if (legs.length) {
    replay = {};
    for (const { event, ingress } of legs) {
      replay = mergeFields(replay, cdrFields(event, { zone, ingress: ingress || '' }));
    }
  }
  return {
    callId: idOf(callId),
    journaled: legs.length > 0,
    // False for records written before the ingress context was journaled: a
    // replay of those cannot tell an inbound carrier call from an internal one.
    ingressJournaled: legs.some((leg) => !!leg.ingress),
    files: [...new Set(legs.map((leg) => leg.file))],
    legs,
    replay,
  };
}
