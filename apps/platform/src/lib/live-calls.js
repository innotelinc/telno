/**
 * Which softphone calls are live right now.
 *
 * The presence socket is the source of truth: the browser sends its call state
 * and a per-call id, and the voice consent routes check that a consent and
 * sample belong to a call that is still connected. Nothing here is a call
 * record; it is only the active binding needed to refuse cloning outside a
 * live, verified call.
 */

const CALL_STATES = ['ringing', 'dialing', 'incall', 'hold'];
const STALE_MS = 12 * 60 * 60 * 1000;
const calls = new Map();

const keyFor = (accountId, extension) => `${accountId || ''}:${extension || ''}`;

export function rememberCall({ accountId, extension, callId = '', state, peer = '' } = {}) {
  if (!accountId || !extension) return;
  if (!CALL_STATES.includes(state)) {
    clearCall(accountId, extension);
    return;
  }
  const key = keyFor(accountId, extension);
  const previous = calls.get(key);
  calls.set(key, {
    callId: String(callId || previous?.callId || '').slice(0, 120),
    state,
    peer: String(peer || '').slice(0, 40),
    since: previous?.since || Date.now(),
  });
}

export function activeCall(accountId, extension) {
  const key = keyFor(accountId, extension);
  const call = calls.get(key);
  if (!call) return null;
  if (Date.now() - call.since > STALE_MS) {
    calls.delete(key);
    return null;
  }
  return { ...call };
}

export function clearCall(accountId, extension, callId = '') {
  const key = keyFor(accountId, extension);
  const call = calls.get(key);
  if (!call) return;
  if (callId && call.callId && call.callId !== String(callId)) return;
  calls.delete(key);
}

export function clearCallsForAccount(accountId) {
  for (const key of [...calls.keys()]) {
    if (key.startsWith(`${accountId || ''}:`)) calls.delete(key);
  }
}
