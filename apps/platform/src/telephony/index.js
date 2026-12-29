import { ami } from './ami.js';
import { writeConfigs, generateConfigs } from './provision.js';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { logEvent } from '../lib/audit.js';
import { archiveCdr } from './cdr-archive.js';
import { onFaxEvent } from '../lib/fax.js';
import { noteCallerDtmf } from '../lib/call-voice.js';
import { syncVoicemails } from '../lib/voicemail-sync.js';
import {
  cdrFields,
  directionFor,
  dispositionForHangup,
  mergeFields,
  realDestination,
  trunkForChannel,
} from './call-log.js';

const channels = new Map();
// Every leg of one call carries the same Linkedid: the Local channel wrapper,
// the endpoint that answers it and the trunk leg. That is the identity of the
// call — the leg map is what lets a CDR that arrives after its hangup land on
// the row the hangup opened, even though only one of them names the call.
const legs = new Map();
// A CDR can arrive without a Uniqueid — an older cdr_manager.conf, or a leg the
// switch never announced before it went away — but it always names the channel
// it came from. That channel is the same string the Newchannel event carried, so
// the record can be resolved exactly instead of guessed from a time window.
const channelKeys = new Map();
// The context each leg entered the switch in, kept past its hangup: cdr_manager
// sends the record after the Hangup, and for an inbound carrier call this is
// the only fact that still says from-trunk once the dialplan has handed the
// call to `internal` to ring a line.
const ingressContexts = new Map();
// MixMonitor reports its file when recording starts and stops; the call row is
// stamped with it so the console can play the audio back after the hangup.
const recordings = new Map();
// A phone that rang and was not picked up is a missed call, not a failed one —
// but the Local channel that carried the ring reports `No route to destination`
// for the branch whose AOR had no device, and every leg hangs up with its own
// cause. Remember the ring against the call, not the leg, so the strongest
// hangup cause cannot turn a missed call into a failure.
const rangCalls = new Map();
let started = false;

function rememberRang(call) {
  if (!call) return;
  rangCalls.set(call, true);
  if (rangCalls.size > 500) rangCalls.delete(rangCalls.keys().next().value);
}

const AUDIO_EXT = /\.(wav|wav49|gsm|ulaw|alaw|sln|g722|ogg|mp3)$/i;

function recordingName(raw) {
  const base = String(raw || '').split(/[\\/]/).pop()?.trim();
  if (!base) return '';
  return AUDIO_EXT.test(base) ? base : `${base}.wav`;
}

/** Live channel state, populated from AMI events (bounded, oldest dropped). */
function track(uniqueid, patch) {
  const existing = channels.get(uniqueid) || { started: Date.now() };
  channels.set(uniqueid, { ...existing, ...patch });
  if (channels.size > 500) {
    const oldest = channels.keys().next().value;
    channels.delete(oldest);
  }
  return channels.get(uniqueid);
}

/**
 * Write what one event knows about a call, merging it into the row that call
 * already has. Idempotent on the call's identity, which is why a reconnect, a
 * replayed CDR or a second leg cannot add a row to the log.
 */
function mergeCall(callId, patch) {
  let key = callId;
  let existing = db_.get('SELECT * FROM calls WHERE call_id = ?', [key]);

  if (!existing) {
    // A record can arrive before the leg that made it was ever announced, and
    // then the only identity it had was a made-up key. Now that the leg has a
    // name, that row takes it instead of a second row being opened beside it.
    const placeholder = placeholderKeyFor(patch);
    if (placeholder) {
      db_.run('UPDATE calls SET call_id = ? WHERE call_id = ?', [key, placeholder]);
      existing = db_.get('SELECT * FROM calls WHERE call_id = ?', [key]);
    }
  }

  const fields = mergeFields(existing || {}, patch);

  if (!existing) {
    const id = newId('cal_');
    db_.run(
      `INSERT INTO calls (id, call_id, direction, from_number, to_number, extension, trunk,
                          started_at, answered_at, ended_at, duration, billsec, disposition,
                          hangup_cause, recording, cost)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        key,
        fields.direction,
        fields.from_number,
        fields.to_number,
        fields.extension,
        fields.trunk,
        fields.started_at || now(),
        fields.answered_at,
        fields.ended_at,
        fields.duration,
        fields.billsec,
        fields.disposition,
        fields.hangup_cause,
        fields.recording,
        fields.cost,
      ]
    );
    return id;
  }

  const sets = [];
  const values = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === existing[name]) continue;
    sets.push(`${name} = ?`);
    values.push(value);
  }
  if (sets.length) {
    db_.run(`UPDATE calls SET ${sets.join(', ')} WHERE call_id = ?`, [...values, key]);
  }
  return existing.id;
}

/**
 * The key a nameless record invented: `<source>-<start time>`.
 *
 * Only a row wearing one of these is re-keyed to the leg that claims it. A row
 * under a real switch identity is a different call, and merging into it would
 * lose one of the two.
 */
const PLACEHOLDER_KEY = /^[^-]+-\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function placeholderKeyFor(patch) {
  const candidate = existingCallFor(mergeFields({}, patch));
  return candidate && PLACEHOLDER_KEY.test(candidate) ? candidate : '';
}

function rememberLeg(leg, key) {
  if (!leg || !key) return;
  legs.set(leg, key);
  if (legs.size > 2000) legs.delete(legs.keys().next().value);
}

/** Remember which call a channel belongs to, so a nameless CDR can be placed. */
function rememberIngress(uniqueid, context) {
  if (!uniqueid || !context) return;
  ingressContexts.set(uniqueid, context);
  if (ingressContexts.size > 2000) ingressContexts.delete(ingressContexts.keys().next().value);
}

/** The context a leg entered in, remembered past the hangup that dropped it. */
const ingressFor = (uniqueid) => ingressContexts.get(uniqueid) || '';

function rememberChannel(channel, key) {
  if (!channel || !key) return;
  channelKeys.set(channel, key);
  if (channelKeys.size > 2000) channelKeys.delete(channelKeys.keys().next().value);
}

/**
 * The leg's own id.
 *
 * Channel events spell it `Uniqueid`; cdr_manager spells it `UniqueID`. Reading
 * only the first left every record nameless, which is why a call could open a
 * row of its own after the hangups had already written the call down.
 */
const legId = (msg) => String(msg.Uniqueid || msg.UniqueID || '').trim();

/**
 * The call a leg belongs to: its Linkedid when the switch sends one, the leg's
 * own recorded root after that, and its Uniqueid as the last resort.
 */
function callKey(msg) {
  const leg = legId(msg);
  const linked = String(msg.Linkedid || '').trim();
  const shared = linked && linked !== '(none)' ? linked : '';
  const key = shared || legs.get(leg) || leg;
  rememberLeg(leg, key);
  if (shared) rememberLeg(shared, shared);
  return key;
}

const digits = (value) => String(value ?? '').replace(/\D/g, '').slice(-10);

/**
 * The zone the switch keeps its clock in. Its CDR records carry that wall clock
 * with no offset, so the reader has to know the zone they were written in; the
 * platform's own setting is the one the dialplan already uses.
 */
const switchZone = () => {
  try {
    return db_.get("SELECT value FROM settings WHERE key = 'telephony.timezone'")?.value || '';
  } catch {
    return '';
  }
};

/**
 * The row a nameless CDR belongs to.
 *
 * cdr_manager only sends the leg's identity when the switch is told to log it,
 * and until it was, a record arrived carrying little more than a source and a
 * start time — which is why every call opened a second, third and fourth row.
 * Matching such a record to a call that began within the same few seconds is
 * what keeps it attached to that call instead of starting a new one; when more
 * than one call is close enough to be the answer, it declines to guess.
 */
function existingCallFor(patch) {
  const at = Date.parse(patch.started_at || '');
  if (Number.isNaN(at)) return '';
  const near = db_.all(
    'SELECT call_id, from_number, to_number FROM calls WHERE started_at BETWEEN ? AND ?',
    [new Date(at - 5000).toISOString(), new Date(at + 5000).toISOString()]
  );
  if (!near.length) return '';
  const parties = [digits(patch.from_number), digits(patch.to_number)].filter(Boolean);
  const sharing = near.filter((row) =>
    [digits(row.from_number), digits(row.to_number)].some((party) => party && parties.includes(party))
  );
  if (sharing.length === 1) return sharing[0].call_id;
  if (!sharing.length && near.length === 1) return near[0].call_id;
  return '';
}

/**
 * One AMI event. Exported so the ingest can be replayed from a recording of a
 * real call instead of only being exercised by dialling it.
 */
export function ingestEvent(msg) {
  try {
    // Fax rides the same session: res_fax reports an originate and a result, and
    // the hangup that follows a silent transmission is a failure, not a lost row.
    // The switch spells these `FAXStatus`, `SendFAX` and `ReceiveFAX`; a filter
    // listing `FaxStatus` hears none of them and every send looks hung.
    // A message is written by the switch while the call is still ending, so the
    // sweep runs on the event rather than on the next console refresh.
    if (/^(messagewaiting|voicemailuserentry)$/i.test(msg.Event || '')) syncVoicemails();
    if (/^(originate(response)?|faxstatus|sendfax|receivefax|hangup)$/i.test(msg.Event || '')) {
      // The fax handler needs the call's own state to name an inbound document:
      // the event says what arrived, the channel says who sent it and to which
      // number.
      onFaxEvent(msg, channels.get(msg.Uniqueid) || null);
    }
    switch (msg.Event) {
      case 'Newchannel': {
        const call = callKey(msg);
        rememberChannel(msg.Channel, call);
        rememberIngress(msg.Uniqueid, msg.Context || '');
        track(msg.Uniqueid, {
          from: msg.CallerIDNum || 'unknown',
          to: msg.Exten || '',
          context: msg.Context || '',
          channel: msg.Channel || '',
          started: Date.now(),
          call,
        });
        break;
      }
      case 'Dial': {
        if (msg.SubEvent === 'Begin') {
          track(msg.Uniqueid, { dialed: msg.Destination || '' });
        } else if (msg.SubEvent === 'End' && msg.DialStatus === 'ANSWER') {
          track(msg.Uniqueid, { answered: Date.now() });
        } else if (/^(noanswer|cancel)$/i.test(String(msg.DialStatus || ''))) {
          // NOANSWER and CANCEL mean a phone rang and nobody picked up.
          // CHANUNAVAIL is the opposite: there was nothing there to ring.
          rememberRang(callKey(msg));
        }
        break;
      }
      case 'Bridge': {
        track(msg.Uniqueid, { answered: channels.get(msg.Uniqueid)?.answered || Date.now() });
        break;
      }
      case 'Hangup': {
        const info = channels.get(msg.Uniqueid);
        if (!info) break;
        const endedAt = Date.now();
        const answered = info.answered ? new Date(info.answered).toISOString() : null;
        const duration = Math.max(0, Math.round((endedAt - (info.started || endedAt)) / 1000));
        const billsec = info.answered ? Math.max(0, Math.round((endedAt - info.answered) / 1000)) : 0;
        const context = msg.Context || info.context;
        // The leg, not the context, says where the call came from: an inbound
        // carrier call reaches this switch on `PJSIP/cantus-edge-…` and walks a
        // `from-internal` context so it can ring a line.
        const channel = info.channel || msg.Channel || '';
        const call = callKey(msg);
        // The channel outlives the leg in the CDR that follows, so remember it
        // here as well: the record can arrive before or after this event.
        rememberChannel(msg.Channel || info.channel, call);
        mergeCall(call, {
          direction: directionFor(context, channel, info.context),
          from_number: info.from,
          // The extension the call entered on is the destination worth keeping;
          // `dialed` on this channel is the dial string (`PJSIP/webrtc-101,25,tT`),
          // which is a target, not a number.
          to_number: realDestination(info.to) || info.dialed,
          // The line a call was made on, when the switch names a number here: a
          // Local channel reports `s`, which is a dialplan label, not a line.
          extension: context === 'internal' ? realDestination(info.to) : '',
          trunk: trunkForChannel(channel),
          started_at: new Date(info.started || endedAt).toISOString(),
          answered_at: answered,
          ended_at: new Date(endedAt).toISOString(),
          duration,
          billsec,
          disposition: dispositionForHangup({
            answered: !!info.answered,
            billsec,
            cause: msg.Cause,
            rang: rangCalls.has(call),
          }),
          hangup_cause: msg['Cause-txt'] || '',
          recording: recordings.get(msg.Uniqueid) || '',
        });
        channels.delete(msg.Uniqueid);
        break;
      }
      case 'DTMFEnd': {
        // A keypress from the far end is how the caller confirms touch-tone
        // consent (press 1). The event arrives on the channel that received
        // it; find the browser leg in the same call to name the extension,
        // and ignore anything sent by or to that same browser leg.
        const digit = String(msg.Digit || '').slice(0, 1);
        const direction = String(msg.Direction || '').toLowerCase();
        if (!digit || direction === 'sent') break;
        const eventCall = callKey(msg);
        const channel = String(msg.Channel || '');
        for (const info of channels.values()) {
          if (!info || info.call !== eventCall) continue;
          const match = /webrtc-([A-Za-z0-9]+)-[0-9a-f]+/i.exec(String(info.channel || ''));
          if (!match || channel === info.channel) continue;
          noteCallerDtmf({ extension: match[1], digit });
        }
        break;
      }
      case 'MixMonitorStart':
      case 'MixMonitorStop': {
        // These events carry the channel snapshot, not a filename. The dialplan
        // records every monitored channel as <UNIQUEID>.wav, so the leg's id is
        // the file; File is accepted too if an event ever carries it.
        const name = recordingName(msg.File || msg.Filename || msg.Uniqueid);
        if (!name) break;
        recordings.set(msg.Uniqueid, name);
        if (recordings.size > 500) recordings.delete(recordings.keys().next().value);
        break;
      }
      case 'Cdr': {
        // Keep the raw record before it is merged into a call, with the
        // context its leg entered in — the CDR itself no longer carries it.
        archiveCdr(msg, new Date(), ingressFor(legId(msg)));
        // cdr_manager gives us authoritative values; they win over estimates.
        const legKey = callKey(msg);
        const patch = cdrFields(msg, {
          ingress: ingressFor(legId(msg)),
          zone: switchZone(),
          rang: rangCalls.has(legKey),
          recording: recordings.get(legId(msg)) || undefined,
        });
        // The record names its leg only when the switch logs Uniqueid, and even
        // then only after the leg was heard from. Either way the call it belongs
        // to may already have a row, and that row is the one to write into — in
        // particular the CDR may arrive *before* the hangup that opens the row,
        // so the leg's own key is used even when nothing is stored under it yet.
        const known = [legKey, channelKeys.get(msg.Channel), channelKeys.get(msg.DestinationChannel)].filter(Boolean);
        const existing = known.find((candidate) =>
          db_.get('SELECT 1 AS hit FROM calls WHERE call_id = ?', [candidate])
        );
        const key = existing
          || existingCallFor(patch)
          || known[0]
          || `${msg.Source || 'unknown'}-${msg.StartTime || now()}`;
        mergeCall(key, patch);
        break;
      }
      default:
        break;
    }
  } catch (err) {
    // Never let a malformed event take the API down.
    console.error('[telephony] event handling failed', msg.Event, err.message);
  }
}

export function startTelephony() {
  if (started) return;
  started = true;
  const client = ami();
  client.on('event', (msg) => ingestEvent(msg));
  client.on('connected', () => {
    console.log('[telephony] AMI connected');
    // A mailbox that filled up while the API was down is still the record; the
    // console reads the same spool the switch writes.
    sweepVoicemails();
  });
  client.on('disconnected', () => console.warn('[telephony] AMI disconnected, retrying'));
  // A quiet switch sends no event when a message is left by another path, so a
  // slow sweep keeps the tab truthful without waiting for one.
  setInterval(sweepVoicemails, 15_000).unref?.();
}

function sweepVoicemails() {
  try {
    const result = syncVoicemails();
    if (result.added) console.log(`[telephony] imported ${result.added} voicemail(s)`);
  } catch (err) {
    console.error('[telephony] voicemail sweep failed', err.message);
  }
}

export async function telephonyStatus() {
  const client = ami();
  const base = await client.status();
  const active = liveChannels().slice(0, 25).map((c) => ({
    from: c.from,
    to: c.dialed || c.to,
    context: c.context,
    seconds: Math.round((Date.now() - (c.started || Date.now())) / 1000),
  }));
  return {
    ...base,
    activeChannels: base.connected ? active : [],
    transport: 'AMI',
    configDir: config.telephony.configDir || null,
  };
}

export async function applyConfiguration(actor = 'system') {
  const write = writeConfigs();
  let reload = null;
  if (write.written && config.telephony.reloadOnApply) {
    reload = await ami().reload('all');
  }
  db_.run('INSERT INTO events (actor, action, subject, detail) VALUES (?, ?, ?, ?)', [
    actor,
    'telephony.apply',
    'asterisk',
    JSON.stringify({ write, reloaded: !!reload }),
  ]);
  return { ...write, reloaded: !!reload };
}

/**
 * Write the switch configuration and reload it after a saved change.
 *
 * The database is the source of truth and every generated file is derived from
 * it, so a saved change is a live change: there is no Apply button to forget,
 * and the UI cannot disagree with the switch. A write that cannot reach the
 * switch is reported to the caller rather than rolling the row back — the row
 * is already committed and the next change, or the next boot, regenerates the
 * files from it anyway.
 */
export async function applyAfterChange(request) {
  if (!config.telephony.configDir) return null;
  const actor = request?.account?.email || request?.apiKey?.label || 'api';
  try {
    const result = await applyConfiguration(actor);
    return { written: result.written, dir: result.dir, reloaded: result.reloaded };
  } catch (err) {
    logEvent({
      actor,
      action: 'telephony.apply_failed',
      subject: 'asterisk',
      detail: err.message,
      ip: request?.ip,
    });
    return { error: err.message };
  }
}

export const previewConfiguration = () => generateConfigs();
/**
 * One entry per call, not per channel: a bridged call has two legs and a Local
 * channel has a wrapper, and neither is a second call in progress.
 */
export const liveChannels = () => {
  const byCall = new Map();
  for (const [leg, info] of channels) {
    const key = info.call || leg;
    const current = byCall.get(key);
    if (!current || (info.started || 0) < (current.started || 0)) byCall.set(key, info);
  }
  return [...byCall.values()];
};
