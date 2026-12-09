/**
 * A call's own timeline.
 *
 * "Pickup felt slow" cannot be answered from the switch alone: the switch can
 * say when it started sending audio to the browser, but not when the browser
 * decided to play it. That gap is where seconds hide, and it is only visible
 * from inside the page. So every call records what happened and when, and the
 * finished record is handed to the platform at hangup — `scripts/call-readout.py`
 * then prints the carrier, the switch and the browser on one clock.
 *
 * The recorder instruments itself (RTCPeerConnection, getUserMedia, the audio
 * element) so nothing else has to remember to call it, and it never throws into
 * a call: a broken probe must not cost a phone call.
 */

const MAX_EVENTS = 4000;
const POLL_MS = 500;

let state = null;
let hooked = false;
let timer = null;
let lastConnection = null;

function at() {
  return Math.round(performance.now());
}

function push(kind, extra) {
  if (!state) return;
  if (state.ev.length >= MAX_EVENTS) return;
  state.ev.push(Object.assign({ t: at() - state.arm.perf, kind }, extra || {}));
}

function hook() {
  if (hooked) return;
  hooked = true;

  try {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function patchedPlay(...args) {
      push('play-called', { tag: this.tagName });
      const result = play.apply(this, args);
      if (result && typeof result.then === 'function') {
        result.then(() => push('play-ok'), (error) => push('play-refused', { name: error && error.name }));
      }
      return result;
    };
  } catch {
    /* a browser that will not let us wrap play() is not a reason to fail a call */
  }

  try {
    const media = navigator.mediaDevices;
    if (media && media.getUserMedia) {
      const gum = media.getUserMedia.bind(media);
      media.getUserMedia = function patchedGum(constraints) {
        push('gum-called', { audio: !!(constraints && constraints.audio) });
        const result = gum(constraints);
        if (result && typeof result.then === 'function') {
          result.then(
            () => push('gum-ok'),
            (error) => push('gum-fail', { name: error && error.name })
          );
        }
        return result;
      };
    }
  } catch {
    /* same: probing is best effort */
  }

  try {
    const Native = window.RTCPeerConnection;
    if (Native) {
      const Wrapped = function WrappedPeerConnection(config) {
        const pc = new Native(config);
        lastConnection = pc;
        push('pc-created');
        const watch = (event, key) => pc.addEventListener(event, () => push(key, { v: pc[key] }));
        watch('iceconnectionstatechange', 'iceConnectionState');
        watch('connectionstatechange', 'connectionState');
        watch('icegatheringstatechange', 'iceGatheringState');
        pc.addEventListener('track', (event) => push('track', { trackKind: event.track && event.track.kind }));
        return pc;
      };
      Wrapped.prototype = Native.prototype;
      window.RTCPeerConnection = Wrapped;
    }
  } catch {
    /* ditto */
  }

  const element = () => document.querySelector('audio');

  try {
    document.addEventListener(
      'click',
      (event) => {
        const button = event.target && event.target.closest ? event.target.closest('button') : null;
        push('click', { label: ((button && button.innerText) || '').trim().slice(0, 24) });
      },
      true
    );
  } catch {
    /* ditto */
  }

  timer = setInterval(async () => {
    if (!state) return;
    const audio = element();
    if (audio && !audio.__timelineHooked) {
      audio.__timelineHooked = true;
      audio.addEventListener('playing', () => push('playing'));
    }
    const row = {
      paused: audio ? audio.paused : null,
      stream: !!(audio && audio.srcObject),
      ct: audio ? Number(audio.currentTime.toFixed(2)) : null
    };
    if (lastConnection) {
      try {
        const stats = await lastConnection.getStats();
        stats.forEach((report) => {
          if (report.type === 'inbound-rtp' && report.kind === 'audio') row.in = report.packetsReceived;
          if (report.type === 'outbound-rtp' && report.kind === 'audio') row.out = report.packetsSent;
        });
      } catch {
        /* the connection closed under us; the poll is still worth keeping */
      }
    }
    push('poll', row);
  }, POLL_MS);
}

export const callTimeline = {
  /** Start a fresh record. Arm at the click that places or answers a call. */
  arm(extension, callId) {
    this.finish({ discard: true });
    hook();
    // The carrier's Call-ID, stamped on this leg by the switch: the record
    // names its call instead of relying on being the newest one.
    state = {
      extension: extension || '',
      callId: callId || '',
      arm: { perf: at(), epoch: Date.now() },
      ev: []
    };
    lastConnection = null;
    push('armed', { extension: extension || '' });
  },

  mark(kind, extra) {
    push(kind, extra);
  },

  /** Stop recording and return the record, or null when there is none. */
  finish({ discard = false } = {}) {
    if (!state) return null;
    // The wall clock at the moment of sending, paired with the platform's
    // stamp on arrival: the difference is this machine's clock offset, and
    // that is what pins the record to a call instead of a guess.
    const snapshot = { extension: state.extension, callId: state.callId,
                       arm: state.arm, ev: state.ev.slice(), sentAt: Date.now() };
    state = null;
    lastConnection = null;
    return discard ? null : snapshot;
  }
};

export default callTimeline;
