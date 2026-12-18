/**
 * Live caller-voice streaming in the browser.
 *
 * A short-lived ticket opens a same-origin WebSocket to the platform. The
 * platform bridges that socket to the local Chatterbox service, which converts
 * the operator's microphone in chunks and returns 16 kHz PCM. The returned
 * track can replace the outgoing WebRTC audio track, just like the SCIF mask.
 *
 * Consent is enforced on the platform before a ticket is issued and again on
 * every stream check. This module never sends raw audio anywhere except that
 * authenticated route.
 */

export const VOICE_STREAM_WORKLET_URL = '/voice-clone-worklet.js';

export async function startCallerVoiceStream({
  track,
  ticket,
  chunkSeconds = 1.0,
  onEnd = () => {},
  streamPath = '/api/voice/call-consent/stream',
}) {
  if (!track) throw new Error('There is no microphone track to convert');
  if (!ticket) throw new Error('The live voice stream needs a ticket');
  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass || !window.AudioWorkletNode) {
    throw new Error('This browser does not support audio worklets');
  }
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${protocol}//${window.location.host}${streamPath}?ticket=${encodeURIComponent(ticket)}`;
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';

  let stopped = false;
  let started = false;
  let firstArrived = false;
  let ended = false;
  let context = null;
  let source = null;
  let capture = null;
  let mute = null;
  let playback = null;
  let destination = null;
  let timeout = null;
  let readyResolve;
  let readyReject;
  let firstResolve;
  let firstReject;

  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  const firstAudio = new Promise((resolve, reject) => {
    firstResolve = resolve;
    firstReject = reject;
  });

  const cleanup = () => {
    try {
      socket.close();
    } catch {
      /* already closed */
    }
    try {
      source?.disconnect();
    } catch {
      /* already disconnected */
    }
    try {
      capture?.disconnect();
    } catch {
      /* already disconnected */
    }
    try {
      mute?.disconnect();
    } catch {
      /* already disconnected */
    }
    try {
      playback?.disconnect();
    } catch {
      /* already disconnected */
    }
    if (destination) destination.stream.getTracks().forEach((entry) => entry.stop());
    if (context) {
      try {
        context.close().catch(() => {});
      } catch {
        /* already closed */
      }
    }
  };

  const stop = (error) => {
    if (stopped) return;
    stopped = true;
    if (timeout) clearTimeout(timeout);
    if (socket.readyState === WebSocket.OPEN) {
      try {
        socket.send(JSON.stringify({ type: 'stop' }));
      } catch {
        /* socket closing */
      }
    }
    if (error) {
      readyReject(error);
      if (!firstArrived) firstReject(error);
    }
    cleanup();
  };

  const fail = (message) => {
    if (stopped) return;
    const error = new Error(message || 'The live voice stream closed');
    if (started && !ended) {
      ended = true;
      try {
        onEnd(error.message);
      } catch {
        /* the caller is already tearing down */
      }
    }
    stop(error);
  };

  timeout = setTimeout(() => fail('The voice stream did not become ready in time'), 30_000);

  try {
    context = new AudioContextClass();
    await context.audioWorklet.addModule(VOICE_STREAM_WORKLET_URL);
    await context.resume().catch(() => {});

    source = context.createMediaStreamSource(new MediaStream([track]));
    capture = new AudioWorkletNode(context, 'voice-clone-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { sampleRate: 16000, chunkSamples: 640 },
    });
    mute = context.createGain();
    mute.gain.value = 0;
    source.connect(capture);
    capture.connect(mute);
    mute.connect(context.destination);

    playback = new AudioWorkletNode(context, 'voice-clone-playback', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { sampleRate: 16000 },
    });
    destination = context.createMediaStreamDestination();
    playback.connect(destination);

    capture.port.onmessage = (event) => {
      if (!started || stopped || socket.readyState !== WebSocket.OPEN) return;
      socket.send(event.data);
    };

    socket.onopen = () => {
      socket.send(JSON.stringify({ type: 'start', chunkSeconds }));
    };
    socket.onmessage = (event) => {
      if (stopped) return;
      if (typeof event.data === 'string') {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === 'ready') {
          clearTimeout(timeout);
          started = true;
          readyResolve({
            sampleRate: message.sampleRate || 16000,
            chunkSeconds: message.chunkSeconds || chunkSeconds,
          });
        } else if (message.type === 'error') {
          fail(message.message || 'The voice service reported an error');
        } else if (message.type === 'warning') {
          console.warn('[caller-voice]', message.message);
        }
        return;
      }
      if (!firstArrived) {
        firstArrived = true;
        firstResolve();
      }
      const buffer = event.data instanceof ArrayBuffer ? event.data : null;
      if (buffer && buffer.byteLength) playback.port.postMessage({ pcm: buffer }, [buffer]);
    };
    // Safari reports a broken connection as an error before the close event
    // that carries the code and the reason; wait for onclose so the message is
    // about what actually happened instead of a bare "connection failed".
    socket.onerror = () => {};
    socket.onclose = (event) => {
      if (stopped) return;
      const reason =
        event.reason ||
        (event.code === 4403
          ? 'Consent or call ended'
          : event.code === 4401
            ? 'The voice stream ticket expired. Try again.'
            : event.code === 4408
              ? 'The voice service did not start in time. Try again.'
              : !started
                ? 'Could not connect to the voice service. Try again.'
                : 'The live voice connection closed');
      fail(reason);
    };

    await ready;
    const out = destination.stream.getAudioTracks()[0];
    return {
      track: out,
      firstAudio,
      stop: () => stop(null),
    };
  } catch (err) {
    stopped = true;
    if (timeout) clearTimeout(timeout);
    cleanup();
    throw err;
  }
}
