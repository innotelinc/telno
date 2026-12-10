/**
 * The call log's rules, kept apart from the AMI event loop so they can be read,
 * tested and replayed without a switch.
 *
 * A call is not one event. A Local channel pair, the endpoint that answers it
 * and the trunk leg that leaves the building each report a Newchannel, a Dial,
 * a Hangup and a CDR of their own — four rows per call if every event is taken
 * at face value. They are one call because they share a Linkedid, and each
 * event is a partial view of it: the hangup knows the dialled number, the CDR
 * knows the billable seconds. The row keeps the strongest version of every
 * field, so the order events arrive in cannot change the result and a replay
 * cannot add a row.
 */

import { normalizeNumber } from '../lib/e164.js';

export const DISPOSITIONS = {
  ANSWERED: 'answered',
  BUSY: 'busy',
  'NO ANSWER': 'no-answer',
  FAILED: 'failed',
  CONGESTION: 'congestion',
  CANCEL: 'no-answer',
};

// When no leg carried audio, the most specific outcome wins: a failed trunk leg
// must not be hidden behind the Local channel that "answered" it on the way out.
const DISPOSITION_RANK = { unknown: 0, answered: 1, 'no-answer': 2, failed: 3, congestion: 3, busy: 3 };

// A leg in `internal` is the wrapper; the leg that reached the world says what
// happened, so it wins the direction.
const DIRECTION_RANK = { internal: 0, inbound: 1, outbound: 1 };

// Dialplan labels the switch reports where a real number belongs.
const PSEUDO_EXTEN = new Set(['s', 'h', 'i', 't', 'T', 'e', 'o', 'a', 'fax', 'parked']);

// The endpoint the Cantus gateway rings on its way in. A carrier call reaches
// this switch through it, so the leg says "this came from outside" no matter
// which dialplan context the call is handed to next.
const EDGE_ENDPOINT = 'cantus-edge';

/**
 * What a hanging-up leg says happened.
 *
 * The cause code alone is not the answer. chan_pjsip reports `No route to
 * destination` for the branch of a Dial whose AOR has no device, so a call that
 * rang a desk phone for 25 seconds and was never picked up came out as a
 * failure — the operator sees a red row for a customer who simply did not
 * answer. `rang` is the one fact that separates the two: somebody's phone actually
 * rang, so the call was missed, not broken. When the cause itself says nobody
 * answered (19, "User alerting, no answer") there is nothing to infer.
 */
// Causes that mean the far end was rung and nobody took the call: 16 is a normal
// clearing during the ring, 19 is the switch's own "User alerting, no answer".
const RUNG_CAUSES = new Set(['16', '19']);
const rungCauseText = (value) => /no answer|user alerting/i.test(String(value ?? ''));

export function dispositionForHangup({ answered = false, billsec = 0, cause = '', rang = false }) {
  if (answered) return billsec > 0 ? 'answered' : 'no-answer';
  if (rang || RUNG_CAUSES.has(String(cause))) return 'no-answer';
  return 'failed';
}

/**
 * The CDR's verdict, corrected by the same rule: a record that says FAILED on a
 * call whose line rang is a missed call.
 */
export function dispositionForCdr(disposition, { rang = false, cause = '' } = {}) {
  const verdict = DISPOSITIONS[disposition] || 'unknown';
  if (verdict !== 'failed') return verdict;
  if (rang || RUNG_CAUSES.has(String(cause)) || rungCauseText(cause)) return 'no-answer';
  return verdict;
}

const rank = (table, value) => (value in table ? table[value] : -1);

const number = (value) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};

export const earliest = (a, b) => (!a ? b || null : !b ? a : a < b ? a : b);
export const latest = (a, b) => (!a ? b || null : !b ? a : a > b ? a : b);

/**
 * A destination worth recording: a number, not a dialplan label.
 *
 * `s` is what the CDR says for every call that walks through the standard
 * extension, so accepting it would replace the real destination with a
 * placeholder. A Local channel reports `Local/1415...@outbound`, which names
 * the route rather than the party, so it is not a destination either.
 */
export function realDestination(value) {
  const text = String(value ?? '').trim();
  if (!text || PSEUDO_EXTEN.has(text)) return '';
  if (text.includes('/') || text.includes('@')) return '';
  return /\d/.test(text) ? text : '';
}

// A DID is ten or more digits. Anything shorter is an extension, which is a
// destination of a different kind and never the number a caller dialled.
const DID_DIGITS = /^\d{10,15}$/;

const didDigits = (value) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  return DID_DIGITS.test(digits) ? digits : '';
};

/**
 * The number a call was dialled on, in the one form the console stores numbers
 * in: `numbers.e164`, `+14132642700`.
 *
 * A carrier call reaches this switch through the gateway addressed to the number
 * that was dialled — the gateway forwards the DID and `[registry]` maps it to a
 * line — so the number is already the CDR's destination. It is normalised here
 * rather than kept as it arrived because the carrier sends ten digits and the
 * request-URI carries eleven: the same number in two forms is a number the
 * console cannot match against `numbers`, the directory or a carrier export.
 * `normalizeNumber` is the platform's own E.164 rule, so a row written from a
 * call compares equal to the row the DID was bought as.
 *
 * A short number is an extension and is not taken as a DID, so a dialplan label
 * or a stray value cannot invent one.
 */
export function dialledDid(value) {
  const digits = didDigits(value);
  if (!digits) return '';
  const parsed = normalizeNumber(String(value).trim());
  // A number libphonenumber will not vouch for is kept as digits rather than
  // discarded: a DID nobody can parse is still the number the caller dialled.
  return parsed.ok ? parsed.e164 : `+${digits}`;
}

/**
 * The destination to keep when two events describe the same call.
 *
 * The number that was dialled outranks the extension the switch rang in its
 * place, whichever event is heard first, because it is the destination the
 * operator was called on. A dialplan label loses to both.
 */
function destinationFor(existing, patch) {
  const keep = realDestination(existing);
  const next = realDestination(patch);
  if (!keep && !next) return '';
  const chosen = !keep ? next : !next ? keep : !didDigits(keep) && didDigits(next) ? next : keep;
  // A number long enough to be a DID is kept in the console's E.164 form, so the
  // row names the same string `numbers` is keyed on whichever event wrote it.
  return dialledDid(chosen) || chosen;
}

/** A caller worth recording: not the switch's placeholder for "anonymous". */
export function realCaller(value) {
  const text = String(value ?? '').trim();
  if (!text || text === 'unknown' || text === '<unknown>' || text === '(null)') return '';
  if (text.includes('/') || text.includes('@')) return '';
  return text;
}

/**
 * The endpoint a channel belongs to: `PJSIP/cantus-edge-0000001a` →
 * `cantus-edge`, `PJSIP/webrtc-101-0000001b` → `webrtc-101`. Asterisk appends
 * an eight-digit sequence number to every channel it creates; without it the
 * name is the endpoint as the config knows it.
 */
export function legFromChannel(channel) {
  const text = String(channel ?? '').trim();
  if (!text) return '';
  const cut = /^(?:PJSIP|SIP|Local|DAHDI|IAX2)\/(.+)$/.exec(text);
  const rest = cut ? cut[1] : text;
  return rest.replace(/-[0-9a-f]{8}$/i, '');
}

/**
 * The trunk column's value for a channel, or '' when the leg is not a trunk.
 *
 * A call that arrived through the gateway is recorded as `cantus-edge` — that
 * is the leg the carrier call landed on. A leg this switch dialled out through
 * keeps naming its trunk (`trunk-voipms-…` → `voipms`). A line's own leg is not
 * a trunk and must not be recorded as one, which is why `webrtc-101` yields ''.
 */
export function trunkForChannel(channel) {
  const leg = legFromChannel(channel);
  if (!leg) return '';
  if (leg === EDGE_ENDPOINT) return EDGE_ENDPOINT;
  const trunk = /^trunk-(.+)$/.exec(leg);
  return trunk ? trunk[1] : '';
}

/**
 * Which way a call went, from the context *and* the leg that spoke.
 *
 * The context alone is not enough. The gateway's edge endpoint carries
 * `context=from-internal`, because that is the context that can ring a line by
 * extension number, so every inbound carrier call used to be logged as an
 * internal call: `direction: internal` with the dialplan's
 * `PJSIP/webrtc-101,25,tT` in the trunk column. The leg is the fact that
 * settles it — a call on `cantus-edge` came from the carrier, whatever the
 * dialplan does with it afterwards.
 *
 * `ingress` is the context the leg entered the switch in, which the dialplan
 * leaves behind. A carrier call that arrives on a trunk endpoint enters in
 * `from-trunk` and is then handed to `[registry]` and `[internal]` to ring a
 * line; judged by where it ended, every answered DID was written down as an
 * internal call from the line it rang (`callerid="Customer Support" <103>`).
 * The context it entered in survives that walk, so an inbound leg is
 * recognised however far the dialplan has moved it.
 */
export function directionFor(context, channel = '', ingress = '') {
  const ctx = String(context ?? '');
  const entered = String(ingress ?? '');
  if (ctx.startsWith('outbound') || entered.startsWith('outbound')) return 'outbound';
  if (
    ctx.startsWith('from-trunk') ||
    ctx.startsWith('from-pstn') ||
    entered.startsWith('from-trunk') ||
    entered.startsWith('from-pstn')
  ) {
    return 'inbound';
  }
  if (legFromChannel(channel) === EDGE_ENDPOINT) return 'inbound';
  return 'internal';
}

/**
 * Asterisk writes `YYYY-MM-DD HH:MM:SS` with no zone, in the switch's own
 * clock. `usegmtime` is a cdr_csv option, not a cdr_manager one: asking for it
 * changed nothing, and the record kept saying 22:19 for a call placed at 22:19
 * in New York. Reading that as UTC put every CDR-derived time five hours early,
 * which is why a call from ten minutes ago showed 5:19pm.
 *
 * `zone` is the switch's zone (`telephony.timezone`). A value that carries its
 * own zone is already absolute and is used as written; without a zone the old
 * reading is kept, because a switch whose clock is UTC writes UTC.
 */
export function asteriskTime(value, zone = '') {
  const text = String(value ?? '').trim();
  if (!text || text === '(null)' || text === 'None') return null;
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(text)) {
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  // The wall clock read as if it were UTC, which is the instant to correct.
  const wall = new Date(`${text.replace(' ', 'T')}Z`);
  if (Number.isNaN(wall.getTime())) return null;
  if (!zone) return wall.toISOString();
  try {
    // What that same instant reads in the switch's zone. The difference from
    // the wall clock is the offset to remove, and it follows the date, so a
    // summer record is read on daylight time and a winter one on standard.
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat('en-US', {
        timeZone: zone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
        .formatToParts(wall)
        .map(({ type, value: part }) => [type, part])
    );
    const seen = Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second)
    );
    return new Date(wall.getTime() - (seen - wall.getTime())).toISOString();
  } catch {
    // An unknown zone name must not drop the record: the timestamp is still a
    // timestamp, and the old reading is the best that can be said about it.
    return wall.toISOString();
  }
}

/**
 * The fields one raw CDR contributes to a call.
 *
 * Kept beside the rules it uses so the live ingest and a replay from the journal
 * cannot drift: a repaired row is only trustworthy if the same reading of the
 * record built it. `ingress` is the context the leg entered in, which the
 * dialplan leaves behind but the journal does not carry; `rang` and `recording`
 * are live facts (a MixMonitor file is not a CDR), so a replay cannot know them.
 */
export function cdrFields(msg, { ingress = '', zone = '', rang = false, recording } = {}) {
  const cause = msg['Cause-txt'] || '';
  return {
    direction: directionFor(msg.DestinationContext, msg.Channel, ingress),
    from_number: msg.Source || '',
    // A gateway call arrives addressed to the number that was dialled, so the
    // CDR's Destination is the DID, not the line it eventually rang.
    to_number: msg.Destination || '',
    trunk: trunkForChannel(msg.Channel),
    started_at: asteriskTime(msg.StartTime, zone),
    answered_at: asteriskTime(msg.AnswerTime, zone),
    ended_at: asteriskTime(msg.EndTime, zone),
    duration: Number(msg.Duration) || 0,
    billsec: Number(msg.BillableSeconds) || 0,
    disposition: dispositionForCdr(msg.Disposition, { rang, cause }),
    hangup_cause: cause,
    cost: Number(msg.Cost) || 0,
    // Undefined, not empty: a CDR arriving after the Hangup must not wipe the
    // recording the MixMonitor event already attached.
    recording,
  };
}

/**
 * Merge one event's view of a call into the row that already exists.
 *
 * `existing` may be an empty object, in which case the patch is simply
 * normalized. Every column is returned, so the caller can insert or update
 * without deciding what the merge means.
 */
export function mergeFields(existing = {}, patch = {}) {
  const billsec = Math.max(number(existing.billsec), number(patch.billsec));
  const swallowed = billsec > 0
    ? 'answered'
    : rank(DISPOSITION_RANK, patch.disposition) > rank(DISPOSITION_RANK, existing.disposition || 'unknown')
      ? patch.disposition || 'unknown'
      : existing.disposition || 'unknown';

  return {
    direction:
      rank(DIRECTION_RANK, patch.direction) > rank(DIRECTION_RANK, existing.direction)
        ? patch.direction
        : existing.direction || patch.direction || 'inbound',
    // The caller is named by the leg that came in from outside. A leg inside
    // the platform reports the endpoint's own callerid — the extension the call
    // was handed to — so it must not displace the outside caller, whichever of
    // the two legs is heard first.
    from_number:
      patch.direction === 'inbound' && realCaller(patch.from_number)
        ? realCaller(patch.from_number)
        : realCaller(existing.from_number) || realCaller(patch.from_number),
    to_number: destinationFor(existing.to_number, patch.to_number),
    extension: existing.extension || patch.extension || '',
    trunk: existing.trunk || patch.trunk || '',
    started_at: earliest(existing.started_at, patch.started_at),
    answered_at: earliest(existing.answered_at, patch.answered_at),
    ended_at: latest(existing.ended_at, patch.ended_at),
    duration: Math.max(number(existing.duration), number(patch.duration)),
    billsec,
    disposition: swallowed,
    // The cause belongs to the leg that decided the outcome: a "Normal
    // Clearing" from the wrapper must not describe a trunk that failed.
    hangup_cause: patch.disposition === swallowed && patch.hangup_cause
      ? patch.hangup_cause
      : existing.hangup_cause || '',
    recording: patch.recording || existing.recording || '',
    cost: Math.max(number(existing.cost), number(patch.cost)),
  };
}
