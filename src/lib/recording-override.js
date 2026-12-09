/**
 * The recording override.
 *
 * A consent gate is the lawful default: in an all-party state a caller who says
 * no ends the call. An operator sometimes wants the opposite — keep the
 * interview and the audio anyway, and tell the caller that is what is happening
 * so they can hang up. That is a decision, not a preference, so it lives here
 * with three properties:
 *
 *   1. It is off by default, and it is stored, not inferred.
 *   2. Only the call-history administrators may turn it on. Every change is
 *      audited by the route that makes it.
 *   3. It never starts recording. An agent whose recording is off stays off; the
 *      override only changes what happens after a caller declines on a call
 *      that was already being recorded.
 *
 * Two scopes, because the question arrives in two shapes: one agent ("record
 * this interview anyway") and all calls ("record every interview anyway"). The
 * agent's own setting is `decline_action = 'override'`; the platform-wide switch
 * is the `settings` row below, folded into the definition by
 * `withRecordingOverride` so the builder sees one boolean.
 */
import { db_, now } from '../db/index.js';
import { recordingLaw } from './recording-consent.js';

export const RECORDING_OVERRIDE_KEY = 'interviews.recording_override';

const readRow = () => db_.get('SELECT value FROM settings WHERE key = ?', [RECORDING_OVERRIDE_KEY]);

const parse = (raw) => {
  if (!raw) return { enabled: false, actor: '', at: null };
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return { enabled: parsed.enabled === true, actor: parsed.actor || '', at: parsed.at || null };
    }
  } catch {
    /* a value written before this shape existed */
  }
  return { enabled: raw === '1' || raw === 'true', actor: '', at: null };
};

/** True when every agent whose setting is `end` should keep recording anyway. */
export function recordingOverrideAll() {
  return parse(readRow()?.value).enabled;
}

/** What the console shows: the switch, who last moved it, and when. */
export function recordingOverrideView() {
  const state = parse(readRow()?.value);
  return {
    ...state,
    // The sentence the page puts beside the switch. It has to name the risk,
    // because the switch is the one setting that can make a recording unlawful.
    notice:
      'Off by default. When on, an interview that is set to end the call after a refusal keeps recording instead, ' +
      'and the interviewer tells the caller the call is still being recorded. An all-party state may make that recording unlawful; ' +
      'turning this on is the operator’s decision, and it is audited.',
  };
}

/** Move the switch. The route does the authorising and the audit. */
export function setRecordingOverrideAll(enabled, actor = '') {
  db_.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [RECORDING_OVERRIDE_KEY, JSON.stringify({ enabled: !!enabled, actor: String(actor || ''), at: now() })]
  );
  return recordingOverrideView();
}

/**
 * The agent as the definition builder needs it: the agent's own override or the
 * platform-wide one, resolved into a single value. Recording off stays off.
 */
export function withRecordingOverride(agent) {
  return {
    ...agent,
    overrideAll: recordingOverrideAll(),
  };
}

/**
 * The override the definition builder will act on, as data.
 *
 * `buildInterviewDefinition` answers the same question with one boolean for the
 * workflow text; a sync also has to store the answer, because that is the only
 * moment it can be known for the workflow Dograh will run. Only a recorded,
 * all-party call has a gate to remove: everywhere else a "no" neither ends the
 * call nor needs an override, and recording off stays off.
 */
export function recordingOverrideFor(agent) {
  const recorded = !!agent.recordCalls && (agent.declineAction || 'end') !== 'unrecorded';
  if (!recorded || recordingLaw(agent.consentState).consent !== 'all') {
    return { applied: false, scope: '', actor: '', at: '' };
  }
  if ((agent.declineAction || 'end') === 'override') {
    return { applied: true, scope: 'agent', actor: '', at: '' };
  }
  const platform = recordingOverrideView();
  return platform.enabled
    ? { applied: true, scope: 'all', actor: platform.actor, at: platform.at || '' }
    : { applied: false, scope: '', actor: '', at: '' };
}
