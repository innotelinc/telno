/**
 * Live call voice streams currently open.
 *
 * A stream is tied to one call consent row. When the consent is withdrawn, the
 * call ends, or the line goes on hold, the websocket bridge registers a close
 * callback here so the audio stops immediately instead of waiting for the next
 * client poll.
 */

const streams = new Map();

export function registerCallStream(consentId, close) {
  const key = String(consentId || '');
  if (!key || typeof close !== 'function') return () => {};
  let set = streams.get(key);
  if (!set) {
    set = new Set();
    streams.set(key, set);
  }
  set.add(close);
  return () => {
    const current = streams.get(key);
    if (!current) return;
    current.delete(close);
    if (!current.size) streams.delete(key);
  };
}

export function closeCallStreams(consentId, reason = 'consent_ended') {
  const key = String(consentId || '');
  const set = streams.get(key);
  if (!set) return 0;
  streams.delete(key);
  let closed = 0;
  for (const close of [...set]) {
    try {
      close(reason);
      closed += 1;
    } catch {
      /* the socket is already gone */
    }
  }
  return closed;
}

export function closeAllCallStreams(reason = 'shutdown') {
  let closed = 0;
  for (const key of [...streams.keys()]) closed += closeCallStreams(key, reason);
  return closed;
}

export const activeCallStreamCount = () => {
  let count = 0;
  for (const set of streams.values()) count += set.size;
  return count;
};
