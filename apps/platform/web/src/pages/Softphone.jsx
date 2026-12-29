import { useCallback, useEffect, useRef, useState } from 'react';
import { api, PLATFORM_ORIGIN, prettyNumber } from '../api.js';
import { callTimeline } from '../lib/callTimeline.js';
import { Badge, Button, Card, Empty, Icon, Input, Loading, PageHeader, Select, Stat, Switch, useToast } from '../ui.jsx';
import { isSoftphoneWindow, openSoftphoneWindow } from '../softphoneWindow.js';
import { readLine, saveLine } from '../softphoneLine.js';
import { MASK_MODES, createVoiceMask, previewMaskedVoice } from '../voiceMask.js';
import { startCallerVoiceStream } from '../callerVoice.js';
import VoicePanel from '../VoicePanel.jsx';
import { digitsFromSpeech, recognitionSupported, startDictation } from '../speech.js';
import { primeRingtone, startRingtone, stopRingtone } from '../ringtone.js';
import { watchCalls } from '../native.js';
import { useAuth } from '../auth.jsx';
import { recordedWav } from '../wav.js';
import {
  biometry,
  biometricsInApp,
  lockOnOpen,
  methodLabel,
  readLockPolicy,
  saveLockPolicy,
  unlockLine,
} from '../biometrics.js';

/**
 * Browser softphone.
 *
 * Signaling is SIP over secure WebSocket straight to the switch
 * (chan_pjsip), and media is DTLS-SRTP negotiated end to end — the platform is
 * never in the media path. This page does three things on top of that: it asks
 * the platform for a session, it drives the WebRTC peer connection, and it
 * reports presence so the rest of the console knows the line is busy.
 *
 * sip.js is loaded on demand: it is ~120 kB that only this screen needs.
 */

const DIALPAD = [
  ['1', ''],
  ['2', 'ABC'],
  ['3', 'DEF'],
  ['4', 'GHI'],
  ['5', 'JKL'],
  ['6', 'MNO'],
  ['7', 'PQRS'],
  ['8', 'TUV'],
  ['9', 'WXYZ'],
  ['*', ''],
  ['0', '+'],
  ['#', ''],
];

/**
 * Follow the DTLS handshake to its conclusion.
 *
 * A single sample shortly after the answer reads "new"/"connecting" or
 * nothing at all, so the badge would claim a call is unencrypted — or unknown —
 * for a call that becomes encrypted a second later. Poll until the transport
 * reports a final state, and stop as soon as it is connected.
 */
function watchEncryption(pc, onState) {
  if (!pc) return () => {};
  let stopped = false;
  let timer = null;
  const deadline = Date.now() + 20000;

  const tick = async () => {
    if (stopped) return;
    let dtls = '';
    try {
      const stats = await pc.getStats();
      stats.forEach((report) => {
        if (report.type === 'transport' && report.dtlsState) dtls = report.dtlsState;
      });
    } catch {
      /* stats unavailable on this tick */
    }
    if (dtls) onState(dtls === 'connected');
    if (dtls === 'connected' || dtls === 'failed' || dtls === 'closed' || Date.now() > deadline) {
      stopped = true;
      return;
    }
    timer = setTimeout(tick, 750);
  };

  const start = setTimeout(tick, 500);
  return () => {
    stopped = true;
    clearTimeout(start);
    clearTimeout(timer);
  };
}

/** Turn a transport failure into something an operator can act on. */
function explain(error, status) {
  const message = String(error?.message || '');
  if (!message) return '';
  if (/WebSocket|1006|transport|connect|certificate/i.test(message)) {
    // Two ways the socket can fail, and they want different words. Same-origin
    // (the default) means the app relays to the switch, so the certificate is
    // already the one the console loaded over and the fault is behind it. The
    // switch's own port is the other case, and there the certificate is the
    // usual reason: a browser offers no way past an untrusted one for WSS.
    if (status?.relay) {
      return `No secure WebSocket answered at ${status?.wssUrl}. The app relays this to the switch on ${
        status?.wssPort || 8089
      }, so check that Asterisk is running (Get started names its state) and that the relay target is set correctly with SOFTPHONE_WSS_INTERNAL. (${message})`;
    }
    const fingerprint = status?.tls?.fingerprint ? ` Switch certificate: ${status.tls.fingerprint}.` : '';
    return `No trusted secure WebSocket answered at ${status?.wssUrl}. Publish port ${
      status?.wssPort || 8089
    }, confirm Asterisk is running, and add the switch certificate to the browser's trusted roots (Chrome offers no bypass for WSS) or serve a real one with SOFTPHONE_TLS_CERT.${fingerprint} (${message})`;
  }
  return message;
}

/**
 * Hold, as the switch understands it.
 *
 * A hold is not a mute: the far end has to be told, or the caller keeps hearing
 * whatever the microphone picks up. Every media section is offered `inactive`,
 * which both ends agree on — nothing is sent, nothing is received — and Asterisk
 * reads a remote `inactive` as a hold, so the caller can be given music instead
 * of the room. The local mute below is still applied, because a re-INVITE takes
 * a moment and the room should not be audible while it travels.
 */
function holdDescription(description) {
  const lines = String(description?.sdp || '').split('\r\n');
  let inMedia = false;
  const out = lines.map((line) => {
    if (line.startsWith('m=')) inMedia = true;
    if (inMedia && /^a=(sendrecv|sendonly|recvonly)$/.test(line)) return 'a=inactive';
    return line;
  });
  return { ...description, sdp: out.join('\r\n') };
}

const fmtDuration = (ms) => {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
};

/** One id per call, so a consent and a sample cannot move to a later call. */
const newCallId = () =>
  globalThis.crypto?.randomUUID?.() || `call-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export default function Softphone() {
  const toast = useToast();
  const { logout } = useAuth();
  // Opened as its own window: no console around it, and its registration is not
  // tied to whatever page the operator navigates to next.
  const [standalone] = useState(() => isSoftphoneWindow());
  const [status, setStatus] = useState(null);
  const [extensions, setExtensions] = useState([]);
  // The line this browser had last: the same extension and devices come back
  // after a reload, which is the difference between a phone and a demo.
  const [extension, setExtension] = useState(() => readLine().extension);
  const [session, setSession] = useState(null);
  const [regState, setRegState] = useState('off');
  // The parking space a call answered on the phone is waiting in, and the dial
  // that joins it. Both are refs because the answer and the registration that
  // makes dialing possible can arrive in either order.
  const parkSpaceRef = useRef('');
  const dialRef = useRef(null);
  const [connecting, setConnecting] = useState(false);
  const [connectError, setConnectError] = useState('');
  const [dial, setDial] = useState('');
  const [call, setCall] = useState(null);
  const [muted, setMuted] = useState(false);
  // Held is real state, not a look: it is true only once the switch answered the
  // re-INVITE that took the call off send/receive.
  const [held, setHeld] = useState(false);
  const heldRef = useRef(false);
  const [cameraOn, setCameraOn] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [incoming, setIncoming] = useState(false);
  const [secure, setSecure] = useState(null);
  const [peers, setPeers] = useState([]);
  const [settings, setSettings] = useState(() => {
    const line = readLine();
    return { video: line.video, micId: line.micId, camId: line.camId };
  });
  const [keep, setKeep] = useState(() => readLine().keep !== false);
  const [reconnecting, setReconnecting] = useState(false);
  const [devices, setDevices] = useState({ mics: [], cams: [] });
  const [inbox, setInbox] = useState([]);
  // SCIF: the secure profile of this line, applied by the switch and by this
  // browser. The URL can arm it for the window — that is how the installed app
  // opens — and the line keeps the setting once it has been saved.
  const [scif, setScif] = useState(() => ({
    enabled: new URLSearchParams(window.location.search).get('scif') === '1',
    callerId: { mode: 'own', number: '', presentation: 'allowed' },
    voiceMask: 'off',
    maskText: false,
  }));
  const [scifSaving, setScifSaving] = useState(false);
  // Hearing the mask before a call. Whoever is about to spend an hour sounding
  // like someone else should get one sentence to decide whether that is the
  // someone else they meant.
  const [maskPreview, setMaskPreview] = useState({ phase: 'idle', left: 0 });
  // Face ID. The lock is read synchronously because the line registers on
  // mount: a lock that arrived a render later would have already let the
  // registration through. Both the state and the ref, because connect() reads
  // it outside the render.
  const [locked, setLocked] = useState(() => lockOnOpen());
  const lockedRef = useRef(locked);
  const [lockPolicy, setLockPolicy] = useState(() => readLockPolicy());
  const [biometryInfo, setBiometryInfo] = useState(() => ({ supported: false, biometryType: 'none', label: '', reason: '' }));
  // A passed voice check is a single-use ticket; it lives in a ref because
  // connect() needs it immediately, not on the next render.
  const voiceTicketRef = useRef('');
  const [voiceNeeded, setVoiceNeeded] = useState(false);

  // The last native-call complaint and when it was shown: the effect that
  // registers the phone mounts more than once, so the same failure would
  // otherwise stack up as repeated banners.
  const nativeErrorRef = useRef({ message: '', at: 0 });
  const uaRef = useRef(null);
  const sessionRef = useRef(null);
  const pcRef = useRef(null);
  const wsRef = useRef(null);
  const localStreamRef = useRef(null);
  const warmStreamRef = useRef(null);
  const warmWantedRef = useRef(false);
  const warmPromiseRef = useRef(null);
  // Set by the stream factory when accept() really takes the ringing stream:
  // "it should have" and "it did" are different claims.
  const handoffRef = useRef(false);
  // The mask graph currently in the outbound audio path, and the original track
  // it replaced so "off" can put the real microphone back.
  const maskRef = useRef(null);
  // One preview at a time: a second press while the first is recording would
  // open a second microphone capture and play two samples over each other.
  const previewingRef = useRef(false);
  const armedRef = useRef(new URLSearchParams(window.location.search).get('scif') === '1');
  const cameraTrackRef = useRef(null);
  const constraintsRef = useRef({ audio: true, video: false });
  const remoteVideoRef = useRef(null);
  const localVideoRef = useRef(null);
  const startedAtRef = useRef(0);
  // Reconnection state: one timer, an attempt count and the latest connect.
  const connectRef = useRef(null);
  const reconnectTimer = useRef(null);
  const presenceRetryRef = useRef(null);
  const presenceAttemptsRef = useRef(0);
  const openSocketRef = useRef(null);
  const attemptsRef = useRef(0);
  const keepRef = useRef(keep);
  const callRef = useRef(null);
  const callIdRef = useRef('');
  // Live-call voice cloning: ask the caller on the call, check the recorded
  // answer, then capture a sample. Every phase is visible so consent is never
  // skipped silently.
  const [callerClone, setCallerClone] = useState({
    phase: 'idle',
    consentId: '',
    transcript: '',
    sampleReady: false,
    error: '',
    left: 0,
  });
  const callerCloneRef = useRef({ consentId: '' });
  useEffect(() => {
    callerCloneRef.current.consentId = callerClone.consentId;
  }, [callerClone.consentId]);
  // A touch-tone consent poll is cancelled when the operator closes the panel
  // or ends the call; the token makes sure an old poll cannot overwrite a new one.
  const dtmfPollRef = useRef(0);
  // Live caller-voice streaming: the converted track currently replacing the
  // outgoing microphone track, and the UI state for it.
  const [callerLive, setCallerLive] = useState({ phase: 'off', error: '' });
  const callerLiveRef = useRef(null);
  // Saved / Echo-imported clones available as the outgoing voice on this line,
  // including on SCIF lines (the clone's own consent is stored with the row).
  const [clones, setClones] = useState({ configured: false, items: [], error: '' });
  const [cloneVoiceId, setCloneVoiceId] = useState('');
  const [savedLive, setSavedLive] = useState({ phase: 'off', error: '', cloneId: '' });
  const savedLiveRef = useRef(null);
  useEffect(() => {
    let live = true;
    api
      .get('/voice-clones')
      .then((data) => {
        if (!live) return;
        const items = (data.items || []).filter((item) => item.provider === 'chatterbox');
        setClones({ configured: !!data.configured, items, error: '' });
        setCloneVoiceId((current) => (current && items.some((item) => item.id === current) ? current : items[0]?.id || ''));
      })
      .catch((err) => {
        if (live) setClones({ configured: false, items: [], error: err.message });
      });
    return () => {
      live = false;
    };
  }, []);
  const [elapsed, setElapsed] = useState(0);
  // Call progress and audio routing. A dial that says only "dialing" until it
  // connects leaves the operator unable to tell ringing from a dead line, so the
  // SIP responses are surfaced as words; and the remote audio is its own element
  // so volume and output device can be controlled at all.
  const [outcome, setOutcome] = useState(null);
  const [volume, setVolume] = useState(1);
  const [sinkId, setSinkId] = useState('');
  const remoteAudioRef = useRef(null);
  // The gesture retry armed by attachRemoteAudio, so a hangup can take it back.
  const audioRetryRef = useRef(null);
  const outcomeAtRef = useRef({ at: 0, code: 0 });

  // Every way an outbound call can end without being answered, in plain words.
  const CALL_REFUSALS = {
    404: 'That number is not reachable',
    408: 'The other end never replied',
    480: 'Nobody answered',
    486: 'The line is busy',
    487: 'The call was cancelled',
    488: 'No compatible codec',
    503: 'The trunk is not available',
    603: 'The call was declined',
  };

  const reportOutcome = (code, fallback = 'The call did not connect') => {
    // The same refusal arrives twice — once as a SIP response and again when the
    // session terminates — and two identical errors read as two failures.
    if (Date.now() - outcomeAtRef.current.at < 4000 && outcomeAtRef.current.code === (code || 0)) return;
    outcomeAtRef.current = { at: Date.now(), code: code || 0 };
    const text = CALL_REFUSALS[code] || fallback;
    setOutcome({ code: code || 0, text });
    toast.error(text, code ? `The switch heard ${code}.` : 'No response from the far end.');
  };

  const loadDevices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const list = await navigator.mediaDevices.enumerateDevices();
      setDevices({
        mics: list.filter((d) => d.kind === 'audioinput'),
        cams: list.filter((d) => d.kind === 'videoinput'),
        outputs: list.filter((d) => d.kind === 'audiooutput'),
      });
    } catch {
      /* permission not granted yet: the pickers stay empty until it is */
    }
  }, []);

  /**
   * Route the call's audio to a chosen output.
   *
   * `setSinkId` is what makes a speakerphone a speakerphone: without it every
   * call plays into whichever device the browser picked, which on a laptop is a
   * headset nobody plugged in. A browser that does not implement it (Safari)
   * keeps the system default and says so instead of pretending.
   */
  const applyOutput = async (deviceId) => {
    const audio = remoteAudioRef.current;
    if (audio && typeof audio.setSinkId === 'function') {
      try {
        await audio.setSinkId(deviceId || '');
        setSinkId(deviceId || '');
      } catch (err) {
        toast.error('Could not switch output', err.message);
      }
      return;
    }
    setSinkId(deviceId || '');
  };

  /** Prefer a real speaker when there is one; otherwise cycle the outputs. */
  const toggleSpeaker = async () => {
    const outputs = devices.outputs || [];
    if (!outputs.length) return;
    const speaker = outputs.find((d) => /speaker|speakerphone|external|display/i.test(d.label || ''));
    const next = speaker && speaker.deviceId !== sinkId ? speaker : outputs.find((d) => d.deviceId !== sinkId) || outputs[0];
    await applyOutput(next?.deviceId || '');
  };

  useEffect(() => {
    const audio = remoteAudioRef.current;
    if (audio) audio.volume = volume;
  }, [volume]);

  useEffect(() => {
    (async () => {
      try {
        const [statusData, extData, meData] = await Promise.all([
          api.get('/softphone/status'),
          // A customer has no reach into the switch inventory, so the console's
          // extension list is not theirs to read; their own lines come from the
          // customer endpoint instead, in the same shape.
          api.get('/extensions').catch(async () => {
            const me = await api.get('/me');
            return {
              items: (me.lines || []).map((line) => ({
                id: line.id,
                extension: line.extension,
                displayName: line.displayName,
                enabled: line.enabled,
                voicemail: line.voicemail,
              })),
            };
          }),
          // Which of those lines belong to the person signing in.
          api.get('/me').catch(() => null),
        ]);
        setStatus(statusData);
        const enabled = (extData.items || []).filter((row) => row.enabled !== false);
        setExtensions(enabled);
        // Whose extensions those are: for staff the list above is the whole
        // switch, so its first row is somebody else's desk phone. The account's
        // own line is the one this browser registers unless one is remembered.
        const own = new Set((meData?.lines || []).map((line) => String(line.extension)));
        const remembered = readLine().extension;
        // The account’s own line wins over a remembered one: the list above is
        // the whole switch for staff, so a browser that once registered another
        // desk phone must not keep registering it just because it remembers it.
        const ownRemembered = enabled.find(
          (row) => own.has(String(row.extension)) && String(row.extension) === String(remembered),
        );
        const pick = ownRemembered
          || enabled.find((row) => own.has(String(row.extension)))
          || enabled.find((row) => String(row.extension) === String(remembered))
          || enabled[0];
        if (pick) setExtension(String(pick.extension));
      } catch (err) {
        toast.error('Could not load the softphone', err.message);
      }
    })();
    loadDevices();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!call?.startedAt || call.state === 'ended') return;
    const timer = setInterval(() => setElapsed(Date.now() - startedAtRef.current), 500);
    return () => clearInterval(timer);
  }, [call?.startedAt, call?.state]);

  /* ------------------------------------------------------ window handshake -- */

  // Answer the console when it asks whether a softphone window is already open,
  // so reopening focuses this one instead of loading a second copy over it.
  useEffect(() => {
    if (!standalone || typeof BroadcastChannel === 'undefined') return undefined;
    const channel = new BroadcastChannel('telno-softphone');
    channel.onmessage = (event) => {
      if (event.data?.type === 'ping') channel.postMessage({ type: 'alive' });
      if (event.data?.type === 'focus') window.focus();
    };
    return () => channel.close();
  }, [standalone]);

  // A popout there is no handle to, so the console asks over the channel: it is
  // the only way to reopen without reloading a window that may be on a call.
  const popOut = async () => {
    const result = await openSoftphoneWindow();
    if (result.blocked) {
      toast.error('The window was blocked', 'Allow popups for this site, then try again');
      return;
    }
    if (result.focused) {
      toast.success('Softphone window is already open', 'Brought it forward — this page stays as it is');
      return;
    }
    toast.success('Softphone opened in its own window', 'It stays registered while you browse the console');
  };

  /* ------------------------------------------------------ presence socket -- */

  const sendPresence = useCallback((state, peer) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: 'state', state, peer, callId: callIdRef.current || '' }));
    }
  }, []);

  const openSocket = useCallback(
    (ticket) => {
      if (!status?.webSocket) return;
      // The signalling socket follows the platform, not the page: in the app the
      // page is a bundled file on capacitor://localhost and window.location.host
      // is the phone, not the switch.
      const platform = new URL(PLATFORM_ORIGIN || window.location.origin);
      const scheme = platform.protocol === 'https:' ? 'wss' : 'ws';
      const ws = new WebSocket(`${scheme}://${platform.host}/api/softphone/ws?ticket=${encodeURIComponent(ticket)}`);
      wsRef.current = ws;
      ws.onopen = () => {
        presenceAttemptsRef.current = 0;
        // A new socket says nothing about the call itself. Tell the platform
        // where this line is, so a socket that dropped mid-call does not leave
        // the call looking absent while the phone is still on it.
        const current = callRef.current;
        if (current && ['ringing', 'dialing', 'incall', 'hold'].includes(current.state)) {
          sendPresence(heldRef.current ? 'hold' : current.state, current.peer || '');
        }
      };
      ws.onmessage = (event) => {
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }
        if (message.type === 'presence') setPeers(message.operators || []);
        if (message.type === 'line') {
          // A parked call is the one state worth spelling out: the caller is
          // holding, and dialing the space is what takes them.
          const what = message.phase === 'parked' && message.space ? `waiting in ${message.space}` : message.phase;
          setInbox((list) => [
            `${message.extension} ${what}${message.caller ? ` · ${message.caller}` : ''}`,
            ...list,
          ].slice(0, 4));
        }
      };
      ws.onclose = (event) => {
        if (wsRef.current === ws) wsRef.current = null;
        // A replaced session (4409) or a spent ticket (4401) must not fight the
        // newer session. A mid-call network drop gets a fresh presence-only
        // ticket and re-asserts the call state when the new socket opens.
        if (!sessionRef.current || event?.code === 4409 || event?.code === 4401 || !keepRef.current) return;
        if (presenceAttemptsRef.current >= 5) return;
        presenceAttemptsRef.current += 1;
        clearTimeout(presenceRetryRef.current);
        presenceRetryRef.current = setTimeout(async () => {
          if (!sessionRef.current) return;
          try {
            const data = await api.post('/softphone/presence-ticket', { extension });
            if (sessionRef.current) openSocketRef.current?.(data.ticket);
          } catch {
            /* the line stays up; the next connect mints a fresh ticket */
          }
        }, 2000);
      };
    },
    [status?.webSocket, sendPresence, extension]
  );
  openSocketRef.current = openSocket;

  /* ------------------------------------------------------------- teardown -- */

  // The ring is the only free time there is: opening the microphone costs seconds
  // (2.9 s median measured cold) and none of that needs a call to be answered.
  // The stream is kept, not just warmed, because accept() is then given this one
  // instead of opening a second device.
  const warmMicrophone = useCallback(() => {
    warmWantedRef.current = true;
    if (warmStreamRef.current || warmPromiseRef.current) return;
    const media = navigator.mediaDevices;
    if (!media?.getUserMedia) return;
    const pending = media.getUserMedia({ audio: true, video: false });
    warmPromiseRef.current = pending;
    pending
      .then((stream) => {
        warmPromiseRef.current = null;
        // Declined or gone while the device was opening: a stream nobody wants
        // would leave the microphone light on for a call that is not happening.
        if (!warmWantedRef.current) {
          stream.getTracks().forEach((track) => track.stop());
          return;
        }
        warmStreamRef.current = stream;
      })
      .catch((err) => {
        // No device, or permission refused: accept() asks again, with the
        // click's gesture behind it, and the call behaves as it always did.
        callTimeline.mark('warm-failed', { error: (err && err.name) || 'unknown' });
        warmPromiseRef.current = null;
      });
  }, []);

  const releaseWarmMicrophone = useCallback(() => {
    warmWantedRef.current = false;
    const stream = warmStreamRef.current;
    warmStreamRef.current = null;
    if (stream) stream.getTracks().forEach((track) => track.stop());
  }, []);

  const stopCallerLive = useCallback((restore = true) => {
    const live = callerLiveRef.current;
    callerLiveRef.current = null;
    if (!live) {
      setCallerLive({ phase: 'off', error: '' });
      return;
    }
    try {
      if (restore && live.sender) live.sender.replaceTrack(live.original).catch(() => {});
    } catch {
      /* the peer connection is already closed */
    }
    try {
      live.stream?.stop?.();
    } catch {
      /* the stream is already stopped */
    }
    setCallerLive({ phase: 'off', error: '' });
  }, []);

  const stopSavedLive = useCallback((restore = true) => {
    const live = savedLiveRef.current;
    savedLiveRef.current = null;
    if (!live) {
      setSavedLive({ phase: 'off', error: '', cloneId: '' });
      return;
    }
    try {
      if (restore && live.sender) live.sender.replaceTrack(live.original).catch(() => {});
    } catch {
      /* the peer connection is already closed */
    }
    try {
      live.stream?.stop?.();
    } catch {
      /* the stream is already stopped */
    }
    setSavedLive({ phase: 'off', error: '', cloneId: '' });
  }, []);

  const stopMedia = useCallback(() => {
    releaseWarmMicrophone();
    stopCallerLive(false);
    stopSavedLive(false);
    // A call that ended is not on hold. Without this the next call would start
    // with the far end muted and the hold button already pressed.
    heldRef.current = false;
    setHeld(false);
    if (remoteAudioRef.current) remoteAudioRef.current.muted = false;
    // The mask graph must not outlive the call: an AudioContext left open keeps
    // the tab's audio pipeline awake and holds the microphone indicator on.
    const mask = maskRef.current;
    maskRef.current = null;
    mask?.mask.stop();
    // A hangup gives the remote stream back: an element left playing a dead
    // stream is a later call that can inherit it.
    const retryPlay = audioRetryRef.current;
    audioRetryRef.current = null;
    if (retryPlay) {
      document.removeEventListener('pointerdown', retryPlay);
      document.removeEventListener('keydown', retryPlay);
    }
    const remoteAudio = remoteAudioRef.current;
    if (remoteAudio) {
      remoteAudio.pause();
      remoteAudio.srcObject = null;
    }
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    localStreamRef.current = null;
    cameraTrackRef.current = null;
    if (localVideoRef.current) localVideoRef.current.srcObject = null;
    if (remoteVideoRef.current) remoteVideoRef.current.srcObject = null;
  }, [releaseWarmMicrophone, stopCallerLive, stopSavedLive]);

  // The caller's voice must not wait for the dialog to be confirmed: the ACK can
  // land seconds after media is already flowing, and a play() the browser refuses
  // is silent on purpose.  So the stream is attached as soon as there are tracks,
  // and a refusal is retried on the next gesture instead of being swallowed --
  // otherwise a caller talks into a muted element for as long as confirmation
  // takes.
  const attachRemoteAudio = useCallback((pc) => {
    const element = remoteAudioRef.current;
    if (!pc || !element) return;
    const stream = element.srcObject instanceof MediaStream ? element.srcObject : new MediaStream();
    const absorb = (track) => {
      if (track && track.kind === 'audio' && !stream.getTracks().includes(track)) stream.addTrack(track);
    };
    pc.getReceivers().forEach((receiver) => absorb(receiver.track));
    pc.addEventListener('track', (event) => absorb(event.track));
    if (element.srcObject !== stream) element.srcObject = stream;
    const play = () => {
      const started = element.play?.();
      if (started && started.catch) started.catch(() => {});
    };
    play();
    const retry = () => play();
    audioRetryRef.current = retry;
    document.addEventListener('pointerdown', retry, { once: true });
    document.addEventListener('keydown', retry, { once: true });
    element.addEventListener('playing', () => {
      document.removeEventListener('pointerdown', retry);
      document.removeEventListener('keydown', retry);
    }, { once: true });
  }, []);


  const withdrawCallerClone = useCallback(() => {
    const consentId = callerCloneRef.current.consentId;
    dtmfPollRef.current += 1;
    stopCallerLive(true);
    callerCloneRef.current.consentId = '';
    setCallerClone({ phase: 'idle', consentId: '', transcript: '', sampleReady: false, error: '', left: 0 });
    if (consentId) api.post(`/voice/call-consent/${consentId}/withdraw`).catch(() => {});
  }, [stopCallerLive]);

  const recordCallerClip = async (seconds, onTick) => {
    const stream = remoteAudioRef.current?.srcObject;
    const track = stream instanceof MediaStream ? stream.getAudioTracks()[0] : null;
    if (!track || track.readyState === 'ended') throw new Error('The caller audio is not available yet');
    if (typeof window.MediaRecorder !== 'function') throw new Error('This browser cannot record audio');
    const type = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find((candidate) =>
      window.MediaRecorder?.isTypeSupported?.(candidate)
    );
    const recorder = new MediaRecorder(new MediaStream([track]), type ? { mimeType: type } : undefined);
    const chunks = [];
    recorder.ondataavailable = (event) => {
      if (event.data?.size) chunks.push(event.data);
    };
    const done = new Promise((resolve) => {
      recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || 'audio/webm' }));
    });
    recorder.start();
    let left = seconds;
    onTick?.(left);
    const timer = setInterval(() => {
      left = Math.max(0, left - 1);
      onTick?.(left);
    }, 1000);
    try {
      await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    } finally {
      clearInterval(timer);
    }
    recorder.stop();
    const wav = await recordedWav(await done, { maxSeconds: seconds + 5 });
    if (!wav.base64) throw new Error('Nothing was recorded from the caller');
    return wav;
  };

  const startCallerConsent = () => {
    if (call?.state !== 'incall' || held) {
      toast.error('Not available on hold', 'Resume the call before asking the caller for consent.');
      return;
    }
    if (scif.enabled) {
      toast.error('SCIF is on', 'SCIF lines never record audio. Turn SCIF off before cloning a caller voice.');
      return;
    }
    setCallerClone({ phase: 'ask', consentId: '', transcript: '', sampleReady: false, error: '', left: 0 });
  };

  const acceptCallerConsent = (consent) => {
    callerCloneRef.current.consentId = consent.id;
    setCallerClone({
      phase: 'confirmed',
      consentId: consent.id,
      transcript: consent.transcript || '',
      sampleReady: false,
      error: '',
      left: 0,
    });
    const how = consent.method === 'override' ? 'override' : consent.method === 'dtmf' ? 'touch-tone' : 'spoken';
    toast.success(
      'Caller consent recorded',
      `Consent by ${how}. You can record the caller voice sample now.`
    );
  };

  const recordCallerConsent = async () => {
    try {
      setCallerClone((current) => ({ ...current, phase: 'consentRecording', error: '', left: 5 }));
      const wav = await recordCallerClip(5, (left) =>
        setCallerClone((current) => ({ ...current, left }))
      );
      setCallerClone((current) => ({ ...current, phase: 'uploading', left: 0 }));
      const data = await api.post('/voice/call-consent', {
        extension,
        callId: callIdRef.current,
        audio: wav.base64,
      });
      acceptCallerConsent(data.consent);
    } catch (err) {
      setCallerClone((current) => ({ ...current, phase: 'error', error: err.message, left: 0 }));
      toast.error('Consent was not accepted', err.message);
    }
  };

  const startDtmfConsent = async () => {
    if (call?.state !== 'incall' || held) {
      toast.error('Not available on hold', 'Resume the call before asking the caller for consent.');
      return;
    }
    if (scif.enabled) {
      toast.error('SCIF is on', 'SCIF lines never record audio. Turn SCIF off before cloning a caller voice.');
      return;
    }
    const token = ++dtmfPollRef.current;
    try {
      setCallerClone((current) => ({ ...current, phase: 'dtmfWaiting', error: '', left: 60 }));
      const data = await api.post('/voice/call-consent/dtmf-request', {
        extension,
        callId: callIdRef.current,
      });
      if (dtmfPollRef.current !== token) return;
      let left = Math.max(5, Number(data.expiresIn) || 60);
      while (dtmfPollRef.current === token && left > 0) {
        setCallerClone((current) => (current.phase === 'dtmfWaiting' ? { ...current, left } : current));
        await new Promise((resolve) => setTimeout(resolve, 1000));
        if (dtmfPollRef.current !== token) return;
        left -= 1;
        let result;
        try {
          result = await api.get(`/voice/call-consent/dtmf-request/${encodeURIComponent(data.requestId)}`);
        } catch {
          continue;
        }
        if (result?.status === 'confirmed' && result.consent) {
          if (dtmfPollRef.current !== token) return;
          dtmfPollRef.current = 0;
          acceptCallerConsent(result.consent);
          return;
        }
        if (result?.status === 'expired' || result?.status === 'not_found') break;
      }
      if (dtmfPollRef.current !== token) return;
      dtmfPollRef.current = 0;
      setCallerClone((current) => ({
        ...current,
        phase: 'error',
        error: 'No touch-tone was received. Ask the caller to press 1, then try again, or record “I consent”.',
        left: 0,
      }));
      toast.error('No touch-tone received', 'Ask the caller to press 1 on the phone keypad.');
    } catch (err) {
      if (dtmfPollRef.current !== token) return;
      dtmfPollRef.current = 0;
      setCallerClone((current) => ({ ...current, phase: 'error', error: err.message, left: 0 }));
      toast.error('Touch-tone consent did not start', err.message);
    }
  };

  const overrideCallerConsent = async () => {
    if (call?.state !== 'incall' || held) {
      toast.error('Not available on hold', 'Resume the call before using consent override.');
      return;
    }
    if (scif.enabled) {
      toast.error('SCIF is on', 'SCIF lines never record audio. Turn SCIF off before cloning a caller voice.');
      return;
    }
    const ok = window.confirm(
      'Override the caller consent check?\n\nUse this only when the caller confirmed on this call that Telno may clone their voice. The override is recorded in the audit log with your account.'
    );
    if (!ok) return;
    try {
      dtmfPollRef.current += 1;
      setCallerClone((current) => ({ ...current, phase: 'uploading', error: '', left: 0 }));
      const data = await api.post('/voice/call-consent/override', {
        extension,
        callId: callIdRef.current,
      });
      acceptCallerConsent(data.consent);
    } catch (err) {
      setCallerClone((current) => ({ ...current, phase: 'error', error: err.message, left: 0 }));
      toast.error('Consent override failed', err.message);
    }
  };

  const recordCallerSample = async () => {
    const consentId = callerClone.consentId;
    if (!consentId) return;
    try {
      setCallerClone((current) => ({ ...current, phase: 'sampleRecording', error: '', left: 12 }));
      const wav = await recordCallerClip(12, (left) =>
        setCallerClone((current) => ({ ...current, left }))
      );
      setCallerClone((current) => ({ ...current, phase: 'sampleUploading', left: 0 }));
      const data = await api.post(`/voice/call-consent/${consentId}/sample`, { audio: wav.base64 });
      setCallerClone((current) => ({
        ...current,
        phase: 'ready',
        sampleReady: data.consent?.sampleStored !== false,
        error: '',
        left: 0,
      }));
      toast.success('Caller voice sample saved', 'Consent is recorded for this call. The sample is deleted when the call ends.');
    } catch (err) {
      setCallerClone((current) => ({ ...current, phase: 'confirmed', error: err.message, left: 0 }));
      toast.error('Could not save the caller sample', err.message);
    }
  };

  const startCallerLive = async () => {
    const consentId = callerClone.consentId;
    if (!consentId || !callerClone.sampleReady) {
      toast.error('The caller voice is not ready', 'Record the consent answer and the caller voice sample first.');
      return;
    }
    if (call?.state !== 'incall' || held) {
      toast.error('Not available now', 'Resume the call before switching to the caller voice.');
      return;
    }
    if (scif.enabled) {
      toast.error('SCIF is on', 'SCIF lines never send a cloned caller voice. Turn SCIF off first.');
      return;
    }
    if (callerLiveRef.current) return;
    if (savedLiveRef.current) stopSavedLive(true);
    const pc = pcRef.current;
    const sender =
      maskRef.current?.sender || pc?.getSenders().find((entry) => entry.track?.kind === 'audio');
    if (!pc || !sender || !sender.track) {
      toast.error('No microphone track', 'Start the call with a microphone before using the caller voice.');
      return;
    }
    const original = sender.track;
    setCallerLive({ phase: 'connecting', error: '' });
    let stream = null;
    try {
      const ticketData = await api.post(`/voice/call-consent/${consentId}/stream-ticket`, {});
      stream = await startCallerVoiceStream({
        track: original,
        ticket: ticketData.ticket,
        // Two-second chunks: the CPU converter has a fixed cost per call, so
        // larger chunks keep up with speech far better than one-second ones.
        chunkSeconds: 2.0,
        onEnd: (message) => {
          if (!stream || callerLiveRef.current?.stream !== stream) return;
          stopCallerLive(true);
          setCallerLive({ phase: 'off', error: message });
          toast.error('Caller voice stream stopped', message);
        },
      });
      // Keep the real microphone in the call until the first converted chunk
      // arrives: dead air while the model warms up is worse than the operator's
      // own voice for a second.
      await stream.firstAudio;
      if (
        callerLiveRef.current ||
        pcRef.current !== pc ||
        callRef.current?.state !== 'incall' ||
        callerCloneRef.current.consentId !== consentId ||
        scif.enabled
      ) {
        stream.stop();
        throw new Error('The call or consent changed before the voice stream could start');
      }
      await sender.replaceTrack(stream.track);
      callerLiveRef.current = { sender, original, stream };
      setCallerLive({ phase: 'on', error: '' });
      toast.success(
        'Caller voice is live',
        'Your microphone goes out in the caller’s cloned voice. Press Stop to return to your own voice.'
      );
    } catch (err) {
      try {
        stream?.stop();
      } catch {
        /* already stopped */
      }
      setCallerLive({ phase: 'off', error: err.message });
      toast.error('Live caller voice did not start', err.message);
    }
  };

  const startSavedLive = async () => {
    const selected = clones.items.find((item) => item.id === cloneVoiceId);
    if (!selected) {
      toast.error('Choose a cloned voice', 'Import a voice from Echo or create a clone in a line\u2019s greeting settings first.');
      return;
    }
    if (call?.state !== 'incall' || held) {
      toast.error('Not available now', 'Resume the call before using a cloned voice.');
      return;
    }
    if (savedLiveRef.current) return;
    if (callerLiveRef.current) stopCallerLive(true);
    const pc = pcRef.current;
    const sender = pc?.getSenders().find((entry) => entry.track?.kind === 'audio');
    if (!pc || !sender || !sender.track) {
      toast.error('No microphone track', 'Start the call with a microphone before using a cloned voice.');
      return;
    }
    const original = sender.track;
    setSavedLive({ phase: 'connecting', error: '', cloneId: selected.id });
    let stream = null;
    try {
      const ticketData = await api.post(`/voice/clones/${encodeURIComponent(selected.id)}/stream-ticket`, {
        extension,
      });
      stream = await startCallerVoiceStream({
        track: original,
        ticket: ticketData.ticket,
        // Two-second chunks: the CPU converter has a fixed cost per call, so
        // larger chunks keep up with speech far better than one-second ones.
        chunkSeconds: 2.0,
        streamPath: '/api/voice/clones/stream',
        onEnd: (message) => {
          if (!stream || savedLiveRef.current?.stream !== stream) return;
          stopSavedLive(true);
          setSavedLive({ phase: 'off', error: message, cloneId: '' });
          toast.error('Cloned voice stopped', message);
        },
      });
      await stream.firstAudio;
      if (
        savedLiveRef.current ||
        pcRef.current !== pc ||
        callRef.current?.state !== 'incall' ||
        !clones.items.some((item) => item.id === selected.id)
      ) {
        stream.stop();
        throw new Error('The call or voice changed before the cloned voice stream could start');
      }
      await sender.replaceTrack(stream.track);
      savedLiveRef.current = { sender, original, stream, cloneId: selected.id };
      setSavedLive({ phase: 'on', error: '', cloneId: selected.id });
      toast.success(
        'Cloned voice is live',
        `${selected.name} now speaks on your microphone. Press Stop to return to your own voice.`
      );
    } catch (err) {
      try {
        stream?.stop();
      } catch {
        /* already stopped */
      }
      setSavedLive({ phase: 'off', error: err.message, cloneId: '' });
      toast.error('Cloned voice did not start', err.message);
    }
  };

  const hangup = useCallback(async () => {
    const session = sessionRef.current;
    try {
      if (session?.state === 'Established') await session.bye();
      else if (session) await session.cancel?.();
    } catch {
      /* already gone */
    }
    sessionRef.current = null;
    pcRef.current = null;
    stopMedia();
    withdrawCallerClone();
    // Hanging up while it rings is a cancel; the tone must stop with the call.
    stopRingtone();
    setIncoming(false);
    setCall(null);
    setMuted(false);
    setCameraOn(false);
    setSharing(false);
    setSecure(null);
    setElapsed(0);
    // Reset here too: a completed call must not make the next failed dial look
    // like it was answered, or the refusal would never be reported.
    startedAtRef.current = 0;
    sendPresence('idle', '');
    callIdRef.current = '';
    wsRef.current?.send(JSON.stringify({ type: 'bye' }));
  }, [sendPresence, stopMedia, withdrawCallerClone]);

  const disconnect = useCallback(async () => {
    await hangup();
    try {
      await uaRef.current?.unregister();
      await uaRef.current?.stop();
    } catch {
      /* ignore */
    }
    uaRef.current = null;
    sessionRef.current = null;
    setSession(null);
    setRegState('off');
    setConnectError('');
    clearTimeout(presenceRetryRef.current);
    wsRef.current?.close();
    wsRef.current = null;
  }, [hangup]);

  useEffect(() => () => {
    // Leaving the page must not leave the microphone hot.
    sessionRef.current?.bye?.().catch?.(() => {});
    uaRef.current?.stop?.();
    maskRef.current?.mask.stop();
    maskRef.current = null;
    callerLiveRef.current?.stream?.stop?.();
    callerLiveRef.current = null;
    savedLiveRef.current?.stream?.stop?.();
    savedLiveRef.current = null;
    localStreamRef.current?.getTracks().forEach((track) => track.stop());
    clearTimeout(presenceRetryRef.current);
    wsRef.current?.close();
  }, []);

  /* -------------------------------------------------------------- connect -- */

  /**
   * Bring a dropped line back on its own. Backoff is deliberately slow at the
   * top and capped: a switch restart takes a few seconds, and a softphone that
   * hammers a dead socket is noise in a log rather than a recovery.
   */
  const scheduleReconnect = useCallback((reason) => {
    if (!keepRef.current || reconnectTimer.current) return;
    if (callRef.current && callRef.current.state !== 'ended') return;
    attemptsRef.current += 1;
    if (attemptsRef.current > 8) {
      setReconnecting(false);
      setRegState('failed');
      setConnectError(`The line stayed down after 8 attempts (${reason}). Connect manually when the switch is back.`);
      return;
    }
    const delay = Math.min(30_000, 1000 * 2 ** attemptsRef.current);
    setReconnecting(true);
    reconnectTimer.current = setTimeout(() => {
      reconnectTimer.current = null;
      connectRef.current?.({ auto: true });
    }, delay);
  }, []);

  /**
   * Dial by voice: recognition turns what was said into digits, and the dial
   * field is filled rather than called, so a misheard word is visible before it
   * becomes a call.
   */
  const dictateNumber = () => {
    if (!recognitionSupported()) {
      toast.error('No speech recognition', 'This browser has none. Chrome, Edge and Safari do.');
      return;
    }
    toast.info('Listening', 'Say a number — “call one oh one”.');
    startDictation({
      onFinal: (text) => {
        const digits = digitsFromSpeech(text);
        if (!digits) {
          toast.error('Nothing dialable heard', text ? `Heard “${text}”.` : 'Try again a little closer to the microphone.');
          return;
        }
        setDial(digits);
      },
      onError: (message) => toast.error('Could not listen', message),
    });
  };

  const connect = async ({ auto = false } = {}) => {
    if (!extension) return;
    // A locked line asks the platform for nothing, so there is no SIP secret to
    // leak and no endpoint to ring. The gate is here and not in the markup
    // because a hidden button is not a security boundary.
    if (lockedRef.current) {
      setConnectError('Locked — unlock with Face ID to bring this line up.');
      return;
    }
    // A ringing browser needs an AudioContext that was created and resumed
    // under a click, and connecting is the click that precedes every call.
    primeRingtone();
    setConnecting(!auto);
    setConnectError('');
    try {
      const data = await api.post('/softphone/session', { extension, voiceTicket: voiceTicketRef.current || undefined });
      // Spent by the server, whatever happened next.
      voiceTicketRef.current = '';
      setVoiceNeeded(false);
      if (data.scif) setScif(data.scif);
      // The installed SCIF app opens with `scif=1`: arm the line itself, so the
      // promise holds for the handset too and survives this browser.
      if (armedRef.current && data.scif && !data.scif.enabled) {
        api
          .post('/softphone/scif', { extension, scif: true })
          .then((result) => {
            setScif(result.scif);
            toast.success('SCIF armed on this line', 'Caller ID is withheld and recording is off at the switch.');
          })
          .catch(() => {
            /* the session still works; the operator can arm it by hand */
          });
      }

      const sip = await import('sip.js');
      const { UserAgent, Registerer } = sip;
      // SIP.js asks for its local media through a factory; that is the seam for
      // handing over the stream acquired while ringing, without patching
      // getUserMedia for the whole page.
      const { defaultSessionDescriptionHandlerFactory } = await import('sip.js/lib/platform/web');
      const domain = new URL(data.wssUrl.replace(/^wss:/, 'https:')).hostname;

      const constraints = {
        audio: settings.micId ? { deviceId: { exact: settings.micId } } : true,
        video: settings.video && settings.camId ? { deviceId: { exact: settings.camId } } : settings.video,
      };

      const attach = (sipSession) => {
        sessionRef.current = sipSession;
        sipSession.stateChange.addListener((state) => {
          if (state === 'Established') {
            startedAtRef.current = Date.now();
            setCall((current) => ({ ...current, state: 'incall', startedAt: Date.now() }));
            sendPresence('incall', sipSession.remoteIdentity?.uri?.user || '');
            const pc = sipSession.sessionDescriptionHandler?.peerConnection;
            pcRef.current = pc;
            if (pc) {
              const remote = new MediaStream();
              pc.getReceivers().forEach((receiver) => {
                if (receiver.track) remote.addTrack(receiver.track);
              });
              if (remoteVideoRef.current) {
                remoteVideoRef.current.srcObject = remote;
                remoteVideoRef.current.play?.().catch(() => {});
              }
              attachRemoteAudio(pc);
              const local = new MediaStream();
              pc.getSenders().forEach((sender) => sender.track && local.addTrack(sender.track));
              localStreamRef.current = local;
              if (localVideoRef.current) localVideoRef.current.srcObject = local;
              // DTLS state is the honest answer to "is this call encrypted".
              watchEncryption(pc, setSecure);
            }
          }
          if (state === 'Terminated') {
            // The caller gave up, or another phone took the call: the panel and the
            // tone go with the dialog instead of waiting for a button that can no
            // longer do anything.
            setIncoming(false);
            stopRingtone();
            sessionRef.current = null;
            pcRef.current = null;
            stopMedia();
            setCall(null);
            setSecure(null);
            setSharing(false);
            setMuted(false);
            withdrawCallerClone();
            sendPresence('idle', '');
            callIdRef.current = '';
            // Hand the record over: a call that ended is the only moment this
            // is worth anything to anyone.
            const timeline = callTimeline.finish();
            if (timeline && timeline.ev.length > 1) {
              api.post('/softphone/timeline', { extension, timeline }).catch(() => {});
            }
          }
        });
      };

      const ua = new UserAgent({
        uri: UserAgent.makeURI(data.sip.uri),
        transportOptions: { server: data.wssUrl },
        authorizationUsername: data.sip.authUser,
        authorizationPassword: data.sip.password,
        sessionDescriptionHandlerFactory: defaultSessionDescriptionHandlerFactory(async (wanted) => {
          const warm = warmStreamRef.current;
          // The factory being asked at all is the fact worth keeping: a handoff
          // that never happened because nobody asked looks like one that was
          // offered and declined.
          callTimeline.mark('media-request', { warm: !!warm });
          if (warm && !wanted?.video) {
            handoffRef.current = true;
            // The call owns this stream from here: teardown must not stop it
            // twice, and a later ring must not reuse it.
            warmStreamRef.current = null;
            warmWantedRef.current = false;
            return warm;
          }
          return navigator.mediaDevices.getUserMedia(wanted);
        }),
        // A self-signed switch certificate is the normal case on first boot; a
        // production deployment should install a real one and drop this.
        sessionDescriptionHandlerFactoryOptions: {
          peerConnectionConfiguration: {
            iceServers: data.iceServers,
            bundlePolicy: 'max-bundle',
            rtcpMuxPolicy: 'require',
          },
        },
        logLevel: 'error',
        delegate: {
          onDisconnect: (error) => {
            setRegState('failed');
            setConnectError(error?.message || 'The switch closed the connection');
            // A closed transport is exactly the case a kept line should recover
            // from without a human clicking anything.
            scheduleReconnect(error?.message || 'the switch closed the connection');
          },
          onInvite: (invitation) => {
            attach(invitation);
            // The dialplan asserts the caller's name alongside the number, so a
            // handoff reads as the reason it was passed over — not as a bare
            // number the operator has to guess at.
            callIdRef.current = newCallId();
            setCall({
              state: 'ringing',
              direction: 'inbound',
              peer: invitation.remoteIdentity?.uri?.user || 'unknown',
              peerName: invitation.remoteIdentity?.displayName || '',
            });
            setIncoming(true);
            startRingtone();
            sendPresence('ringing', invitation.remoteIdentity?.uri?.user || '');
            // Answer with the same media preferences as an outgoing call.
            constraintsRef.current = constraints;
            // Free time: the caller is hearing ringback, and the device can be
            // opening in it.
            warmMicrophone();
          },
        },
      });

      // Start and register first: a session that never reaches the switch must
      // leave the screen in its setup state, not a dialpad that cannot dial.
      await ua.start();
      const registerer = new Registerer(ua);
      registerer.stateChange.addListener((state) => {
        setRegState(
          state === 'Registered' ? 'registered' : state === 'Unregistered' ? 'off' : 'registering'
        );
        if (state === 'Registered') {
          // A registration that lands is the only proof a reconnect worked.
          attemptsRef.current = 0;
          setReconnecting(false);
        }
        // A registration that drops while nothing was asked for is a lost line.
        if (state === 'Unregistered' && keepRef.current) scheduleReconnect('the switch unregistered the line');
      });
      await registerer.register();

      uaRef.current = ua;
      setRegState('registering');
      setSession(data);
      openSocket(data.ticket);
      toast.info('Softphone connecting', `Registering ${data.extension.extension} over ${data.wssUrl}`);
    } catch (err) {
      try {
        await uaRef.current?.stop();
      } catch {
        /* never started */
      }
      uaRef.current = null;
      setSession(null);
      if (err?.code === 'voice_required') {
        // The line asked for a voice check and did not get one: say where the fix
        // is instead of blaming the switch.
        setVoiceNeeded(true);
        setConnectError('This line requires a voice check. Use Voice → Check my voice, then connect again.');
      } else {
        setConnectError(
          explain(err, status) ||
            `Could not reach the switch at ${status?.wssUrl}. Check that port ${status?.wssPort || 8089} is published and the certificate is trusted.`
        );
      }
      setRegState('failed');
      if (auto) {
        // Silent by design: an automatic retry must not stack up toasts.
        scheduleReconnect(err?.message || 'the switch did not answer');
      } else {
        toast.error('Softphone could not connect', err?.message || 'The switch did not answer');
      }
    } finally {
      setConnecting(false);
    }
  };

  /**
   * In the native app: register this phone for calls, and come back online when
   * one is answered from the lock screen. A browser has no such bridge, so this
   * does nothing there.
   */
  useEffect(() => {
    // Not gated on a live SIP session: a phone that can ring is worth having
    // even while the line is locked or reconnecting, and a session that comes
    // and goes would otherwise keep unregistering the handset.
    if (!extension) return undefined;
    return watchCalls({
      extension,
      onIncoming: (call) => {
        // The switch parks a call it cannot hand to a registered phone, and the
        // push carries the space it is waiting in.
        if (call?.parkingSpace) parkSpaceRef.current = String(call.parkingSpace);
        toast.info('Incoming call', call?.display || call?.from || 'Ringing on this phone');
      },
      onAnswered: () => {
        toast.success(
          'Answered on the phone',
          parkSpaceRef.current ? `Joining the call in ${parkSpaceRef.current}…` : 'Joining the line…'
        );
        // The app was suspended; CallKit is now holding the audio session. A
        // registration that lapsed while asleep is rebuilt here.
        if (!sessionRef.current) connectRef.current?.({ auto: true });
      },
      onEnded: () => {
        // Declined, or the caller gave up: nothing left to join.
        parkSpaceRef.current = '';
      },
      onError: (message) => {
        // watchCalls reports "" to clear an earlier error once the token is
        // registered, and this effect mounts twice on a fresh launch. Toasting
        // that empty string put a red "Native calls" banner with no message on
        // the screen at every startup.
        if (!message) return;
        const now = Date.now();
        const last = nativeErrorRef.current;
        if (last.message === message && now - last.at < 30000) return;
        nativeErrorRef.current = { message, at: now };
        toast.error('Native calls', message);
      },
    });
  }, [session]);

  // Joining the parked call. Answering CallKit does not by itself put the audio
  // anywhere: the line has to register and then dial the space, and that dial is
  // what bridges the caller in. Answering into silence is the bug this closes.
  useEffect(() => {
    const space = parkSpaceRef.current;
    if (!space || regState !== 'registered') return;
    if (call?.state === 'incall' || call?.state === 'dialing' || call?.state === 'ringing') return;
    // Claimed before dialing: the space is one attempt, not a number to redial
    // every time the call state changes.
    parkSpaceRef.current = '';
    setDial(space);
    dialRef.current?.(space, { parked: true });
  }, [regState, call]);

  // The reconnect timer and the online listener both need the current connect.
  useEffect(() => {
    connectRef.current = connect;
  });
  // The parked-call join dials from an effect, so it needs the current dial.
  useEffect(() => {
    dialRef.current = dialTarget;
  });
  useEffect(() => {
    keepRef.current = keep;
    if (!keep) {
      clearTimeout(reconnectTimer.current);
      reconnectTimer.current = null;
      setReconnecting(false);
    }
  }, [keep]);
  useEffect(() => {
    callRef.current = call;
  }, [call]);

  // Remember the line: extension, devices, video and whether to come back.
  useEffect(() => {
    saveLine({ extension, video: settings.video, micId: settings.micId, camId: settings.camId, keep });
  }, [extension, settings, keep]);

  // First load of a kept line: register without being asked — unless the line is
  // locked, in which case opening it is what the face is for.
  useEffect(() => {
    if (!status || !keep || session || connecting || regState !== 'off' || locked) return;
    if (!extension || !extensions.length) return;
    connectRef.current?.({ auto: true });
    // Only when the inputs that decide it change; connecting is the point.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, keep, extensions.length, extension, locked]);

  // A laptop that slept, a VPN that reconnected, a Wi-Fi that came back: all of
  // these are the browser telling us it is worth trying again.
  useEffect(() => {
    const onOnline = () => {
      if (keepRef.current && regState !== 'registered') scheduleReconnect('the network came back');
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [regState, scheduleReconnect]);

  // A registered phone on a docked laptop should not be put to sleep by the
  // screen timeout; the browser may refuse, which is not an error worth showing.
  useEffect(() => {
    if (regState !== 'registered' || !('wakeLock' in navigator)) return undefined;
    let lock = null;
    let canceled = false;
    navigator.wakeLock
      .request('screen')
      .then((granted) => {
        if (canceled) granted.release?.();
        else lock = granted;
      })
      .catch(() => {});
    return () => {
      canceled = true;
      lock?.release?.().catch?.(() => {});
    };
  }, [regState]);

  useEffect(
    () => () => {
      clearTimeout(reconnectTimer.current);
      stopRingtone();
    },
    []
  );

  /* ---------------------------------------------------------------- calls -- */

  /**
   * Dial something on this line.
   *
   * The number is an argument rather than read from the pad because two things
   * dial: the operator, and the phone answering a call that is already parked —
   * that one dials the parking space the push named.
   */
  const dialTarget = async (target, { parked = false } = {}) => {
    const ua = uaRef.current;
    if (!ua || !target) return;
    const sip = await import('sip.js');
    const domain = new URL(session.wssUrl.replace(/^wss:/, 'https:')).hostname;
    const media = {
      audio: settings.micId ? { deviceId: { exact: settings.micId } } : true,
      video: settings.video ? (settings.camId ? { deviceId: { exact: settings.camId } } : true) : false,
    };
    callTimeline.arm(extension);
    callTimeline.mark('dial', { to: target });
    const inviter = new sip.Inviter(ua, sip.UserAgent.makeURI(`sip:${target}@${domain}`), {
      // A call must not wait for ICE gathering to finish before it is placed:
      // one TURN server that never answers keeps gathering open, and the far end
      // hears silence long after it answered. A bounded wait keeps whatever
      // candidates arrived and sends the offer.
      sessionDescriptionHandlerOptions: { constraints: media, iceGatheringTimeout: 1500 },
    });
    constraintsRef.current = media;
    // The far end talks back in SIP responses before it answers: 180 and 183 are
    // "it is ringing", and a refusal has its own code. Without these a dial sits
    // on "dialing" through a busy signal and reports nothing at all.
    inviter.delegate = {
      onProgress: (response) => {
        const code = response?.message?.statusCode;
        if (code === 180 || code === 183) {
          setCall((current) => (current && current.state === 'dialing' ? { ...current, state: 'ringing' } : current));
        }
      },
      onReject: (response) => reportOutcome(response?.message?.statusCode),
      onRedirect: () => reportOutcome(302, 'The number has been redirected'),
    };
    callIdRef.current = newCallId();
    setCall({ state: 'dialing', direction: 'outbound', peer: target });
    setOutcome(null);
    setSecure(null);
    sendPresence('dialing', target);
    wsRef.current?.send(JSON.stringify({ type: 'dial', to: target, video: settings.video }));

    inviter.stateChange.addListener(async (state) => {
      if (state === 'Established') {
        startedAtRef.current = Date.now();
        setCall((current) => ({ ...current, state: 'incall', startedAt: Date.now() }));
        sendPresence('incall', target);
        const pc = inviter.sessionDescriptionHandler?.peerConnection;
        pcRef.current = pc;          if (pc) {
          const remote = new MediaStream();
          pc.getReceivers().forEach((receiver) => receiver.track && remote.addTrack(receiver.track));
          if (remoteVideoRef.current) {
            remoteVideoRef.current.srcObject = remote;
            remoteVideoRef.current.play?.().catch(() => {});
          }
          // Audio plays through its own element so the volume slider and the
          // speaker switch act on the call and nothing else.
          attachRemoteAudio(pc);
          const local = new MediaStream();
          pc.getSenders().forEach((sender) => sender.track && local.addTrack(sender.track));
          localStreamRef.current = local;
          if (localVideoRef.current) localVideoRef.current.srcObject = local;
          watchEncryption(pc, setSecure);
          setCameraOn(media.video !== false);
        }
      }
      if (state === 'Terminated') {
        // A call that ends before it was answered is a refusal, not a call that
        // happened: say why once, from the inviter's own response.
        if (!startedAtRef.current) reportOutcome(inviter.inviteResponse?.message?.statusCode);
        const timeline = callTimeline.finish();
        if (timeline && timeline.ev.length > 1) {
          api.post('/softphone/timeline', { extension, timeline }).catch(() => {});
        }
        sessionRef.current = null;
        startedAtRef.current = 0;
        stopMedia();
        setCall(null);
        setSecure(null);
        setSharing(false);
        setMuted(false);
        withdrawCallerClone();
        sendPresence('idle', '');
        callIdRef.current = '';
      }
    });
    sessionRef.current = inviter;
    inviter.invite().catch(async (err) => {
      setCall(null);
      // A space is only held for the parking timeout, so failing to reach one
      // means the caller went to voicemail — worth saying plainly.
      if (parked) {
        toast.error('The call is no longer parked', 'It may have gone to voicemail already.');
      } else {
        toast.error('Call failed', err.message);
      }
      withdrawCallerClone();
      sendPresence('idle', '');
      callIdRef.current = '';
      await inviter.dispose?.();
    });
  };

  const placeCall = () => dialTarget(dial.trim());

  const answer = async () => {
    const invitation = sessionRef.current;
    if (!invitation) return;
    setIncoming(false);
    stopRingtone();
    // Answer with the media this offer actually carries. The line defaults to
    // video, and asking for the camera on an audio-only call opens the device
    // and waits for it before the answer is sent — the caller keeps hearing
    // ringing long after Answer was pressed, and an encoder runs for a stream
    // nobody is watching.
    const constraints = constraintsRef.current || { audio: true, video: false };
    const offeredVideo = /^m=video\b/m.test(String(invitation.request?.body || ''));
    try {
      // The timeline starts at the click: the seconds between answering and
      // hearing the caller belong to the page, and only the page can time them.
      callTimeline.arm(extension, invitation.request?.getHeader?.('X-Telno-Call') || '');
      callTimeline.mark('answer-click');
      // The peer connection takes the ringing stream through the factory above,
      // so this only has to record whether it did.
      handoffRef.current = false;
      await invitation.accept({
        sessionDescriptionHandlerOptions: {
          constraints: offeredVideo ? constraints : { ...constraints, video: false },
          // The answer goes out after a bounded gathering wait, not after every
          // candidate has been tried: a stalled TURN allocation held the 200 OK
          // for 16 s and the caller kept hearing ringback.
          iceGatheringTimeout: 1500,
        },
      });
      callTimeline.mark('handoff', { used: handoffRef.current });
      // The tracks exist as soon as the answer is applied; wire the
      // caller's voice now instead of waiting for confirmation.
      attachRemoteAudio(sessionRef.current?.sessionDescriptionHandler?.peerConnection);
    } catch (err) {
      // A failed answer must not leave the device open for a call that is not
      // happening.
      releaseWarmMicrophone();
      toast.error('Could not answer', err.message);
    }
  };

  const decline = async () => {
    setIncoming(false);
    stopRingtone();
    // Refusing the call must not leave the microphone open for it.
    releaseWarmMicrophone();
    try {
      await sessionRef.current?.reject();
    } catch {
      /* already ended */
    }
    setCall(null);
    sessionRef.current = null;
    withdrawCallerClone();
    sendPresence('idle', '');
    callIdRef.current = '';
  };

  const toggleMute = () => {
    const pc = pcRef.current;
    if (!pc) return;
    const next = !muted;
    pc.getSenders()
      .filter((sender) => sender.track?.kind === 'audio')
      // Unmuting while on hold must not put the microphone back into the call:
      // the hold is what stops it, not the mute switch.
      .forEach((sender) => (sender.track.enabled = !next && !heldRef.current));
    setMuted(next);
  };

  /**
   * Put the call on hold, or take it off.
   *
   * The audio stops in both directions first, then the switch is told with a
   * re-INVITE; if that re-INVITE is refused the audio is put back, because a hold
   * the far end never learned about would leave the line looking held while the
   * caller was still hearing the room.
   */
  const toggleHold = async () => {
    const session = sessionRef.current;
    if (!session || call?.state !== 'incall') return;
    const next = !heldRef.current;
    if (next && callerLiveRef.current) stopCallerLive(true);
    if (next && savedLiveRef.current) stopSavedLive(true);
    const pc = pcRef.current;
    const setLocal = (on) => {
      pc?.getSenders()
        .filter((sender) => sender.track?.kind === 'audio')
        .forEach((sender) => (sender.track.enabled = !on && !muted));
      if (remoteAudioRef.current) remoteAudioRef.current.muted = on;
    };
    setLocal(next);
    // The offer is built from this on the next line, so setting it here is what
    // makes this particular re-INVITE the hold one.
    session.sessionDescriptionHandlerModifiersReInvite = next ? [holdDescription] : [];
    try {
      await session.invite({ sessionDescriptionHandlerOptions: { iceGatheringTimeout: 1500 } });
      heldRef.current = next;
      setHeld(next);
      sendPresence(next ? 'hold' : 'incall', call?.peer || '');
    } catch (err) {
      session.sessionDescriptionHandlerModifiersReInvite = next ? [] : [holdDescription];
      setLocal(heldRef.current);
      toast.error(next ? 'Could not hold the call' : 'Could not resume the call', err.message);
    }
  };

  const toggleCamera = async () => {
    const pc = pcRef.current;
    if (!pc) return;
    if (cameraOn) {
      pc.getSenders()
        .filter((sender) => sender.track?.kind === 'video')
        .forEach((sender) => (sender.track.enabled = false));
      setCameraOn(false);
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: settings.camId ? { deviceId: { exact: settings.camId } } : true,
      });
      const track = stream.getVideoTracks()[0];
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) await sender.replaceTrack(track);
      else await pc.addTrack(track, stream);
      cameraTrackRef.current = track;
      setCameraOn(true);
    } catch (err) {
      toast.error('Camera unavailable', err.message);
    }
  };

  const shareScreen = async () => {
    const pc = pcRef.current;
    if (!pc) return;
    try {
      if (sharing) {
        const original = cameraTrackRef.current;
        const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
        if (sender && original) await sender.replaceTrack(original);
        setSharing(false);
        return;
      }
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true });
      const track = stream.getVideoTracks()[0];
      const sender = pc.getSenders().find((s) => s.track?.kind === 'video');
      if (sender) await sender.replaceTrack(track);
      else await pc.addTrack(track, stream);
      track.onended = () => setSharing(false);
      setSharing(true);
    } catch (err) {
      if (err.name !== 'NotAllowedError') toast.error('Screen share failed', err.message);
    }
  };

  const sendDtmf = async (digit) => {
    setDial((value) => (call ? value : value + digit));
    const session = sessionRef.current;
    if (!call || !session?.info) return;
    try {
      await session.info({
        requestOptions: { body: { contentDisposition: 'render', contentType: 'application/dtmf-relay', content: `Signal=${digit}\r\nDuration=160` } },
      });
      wsRef.current?.send(JSON.stringify({ type: 'dtmf', digits: digit }));
    } catch {
      /* a keypress that cannot be sent must not break the call */
    }
  };

  /* ---------------------------------------------------------------- SCIF -- */

  // What this device can do, asked once. A phone with no face enrolled gets a
  // sentence saying so instead of a switch that fails when pressed.
  useEffect(() => {
    let canceled = false;
    biometry()
      .then((info) => {
        if (!canceled) setBiometryInfo(info);
      })
      .catch(() => {});
    return () => {
      canceled = true;
    };
  }, []);

  const biometryLabel = () => biometryInfo.label || 'Face ID';

  /** Recognize the person holding the phone, then bring the line up. */
  const unlockNow = async () => {
    const result = await unlockLine({ reason: 'Unlock this SCIF line' });
    if (!result.ok) {
      toast.error('Not unlocked', result.reason);
      return;
    }
    lockedRef.current = false;
    setLocked(false);
    toast.success(`Unlocked with ${methodLabel(result.method)}`, 'Bringing the line up…');
    connectRef.current?.({ auto: true });
  };

  /** Take the line down and require a face before it comes back. */
  const lockNow = async () => {
    lockedRef.current = true;
    setLocked(true);
    await disconnect();
    toast.info('Line locked', `${biometryLabel()} is required before it registers again.`);
  };

  /**
   * Turn the lock on or off for this install. Switching it on does not lock the
   * current call out — it applies to the next time the app opens, which is when
   * a lock is worth anything.
   */
  const setLockRequired = (value) => {
    setLockPolicy(saveLockPolicy({ required: value }));
    lockedRef.current = false;
    setLocked(false);
    toast.success(
      value ? `${biometryLabel()} required on open` : 'Biometric lock off',
      value ? 'The line stays down until a face is recognized.' : 'The line registers as soon as the app opens.'
    );
  };

  const saveScif = async (patch) => {
    if (!extension) return;
    setScifSaving(true);
    try {
      const result = await api.post('/softphone/scif', { extension, ...patch });
      setScif(result.scif);
      toast.success(
        'SCIF updated',
        result.applied ? 'Switch configuration written and reloaded.' : 'Saved for this line.'
      );
    } catch (err) {
      toast.error('Could not save the SCIF setting', err.message);
    } finally {
      setScifSaving(false);
    }
  };

  // A preview is five seconds of speech, then the same five seconds back through
  // the mask. It is off during a call on purpose: the microphone would be
  // capturing the operator mid-conversation and playing it into the room.
  const previewMask = async () => {
    if (previewingRef.current) return;
    const seconds = 5;
    previewingRef.current = true;
    setMaskPreview({ phase: 'recording', left: seconds });
    const countdown = setInterval(() => {
      setMaskPreview((current) =>
        current.phase === 'recording' ? { ...current, left: Math.max(0, current.left - 1) } : current
      );
    }, 1000);
    try {
      await previewMaskedVoice(scif.voiceMask, {
        seconds,
        onPhase: (phase) => setMaskPreview({ phase, left: 0 }),
      });
    } catch (err) {
      toast.error('Could not preview the mask', err.message);
    } finally {
      clearInterval(countdown);
      setMaskPreview({ phase: 'idle', left: 0 });
      previewingRef.current = false;
    }
  };

  // Put the mask into the outbound audio path, or take it out. The sender's own
  // track is kept, so "off" restores the real microphone exactly rather than a
  // second-hand copy of it.
  useEffect(() => {
    const pc = pcRef.current;
    if (!pc) return undefined;
    const wanted = scif.enabled ? scif.voiceMask : 'off';
    const sender = maskRef.current?.sender || pc.getSenders().find((entry) => entry.track?.kind === 'audio');
    if (!sender) return undefined;

    if (wanted === 'off') {
      const current = maskRef.current;
      if (!current) return undefined;
      maskRef.current = null;
      current.mask.stop();
      current.sender.replaceTrack(current.original).catch(() => {});
      return undefined;
    }
    if (maskRef.current) {
      // A different disguise on a live call: the graph stays, the ratio changes.
      maskRef.current.mask.setMode(wanted);
      return undefined;
    }

    let canceled = false;
    const original = sender.track;
    createVoiceMask(original, wanted)
      .then(async (mask) => {
        if (canceled) {
          await mask.stop();
          return;
        }
        await sender.replaceTrack(mask.track);
        maskRef.current = { sender, original, mask };
      })
      .catch((err) => toast.error('Voice masking is unavailable', err.message));
    return () => {
      canceled = true;
    };
  }, [scif.enabled, scif.voiceMask, call?.state, toast]);

  // SCIF refuses a call it cannot prove is encrypted. DTLS settles within a
  // second on a healthy path, so a call still unverified after seven is a call
  // that was never going to be.
  useEffect(() => {
    if (!scif.enabled || call?.state !== 'incall' || secure === true) return undefined;
    const timer = setTimeout(() => {
      toast.error('Call ended — media is not encrypted', 'SCIF refuses a call unless DTLS-SRTP is established.');
      hangup();
    }, 7000);
    return () => clearTimeout(timer);
  }, [scif.enabled, call?.state, secure, hangup, toast]);

  const clonePhaseText = (() => {
    switch (callerClone.phase) {
      case 'ask':
        return 'Ask the caller to press 1 on their phone keypad, or to say “I consent”. Then record the answer or wait for the keypress.';
      case 'consentRecording':
        return `Recording the caller’s answer… ${callerClone.left}s`;
      case 'uploading':
        return 'Checking the caller’s consent…';
      case 'dtmfWaiting':
        return `Waiting for the caller to press 1 on the phone keypad… ${callerClone.left}s`;
      case 'confirmed':
        return callerClone.transcript
          ? `Consent checked: “${callerClone.transcript}” Record a 12-second sample of the caller speaking.`
          : 'Consent recorded. Record a 12-second sample of the caller speaking.';
      case 'sampleRecording':
        return `Recording the caller voice sample… ${callerClone.left}s`;
      case 'sampleUploading':
        return 'Saving the caller voice sample…';
      case 'ready':
        return callerLive.phase === 'on'
          ? 'Caller voice is live on your microphone. The consent recording and sample are deleted when the call ends.'
          : callerLive.phase === 'connecting'
            ? 'Warming up the caller voice stream… keep talking while the first chunk converts.'
            : 'Caller voice is ready. Press Speak in caller voice to send your microphone in the caller’s cloned voice. The consent recording and sample are deleted when the call ends.';
      case 'error':
        return callerClone.error || 'Consent was not accepted.';
      default:
        return '';
    }
  })();

  if (!status) return <Loading rows={4} />;

  const registered = regState === 'registered';
  const inCall = call?.state === 'incall' || call?.state === 'dialing';
  const tlsReady = status.tls?.ready;

  return (
    <>
      <PageHeader
        title="Softphone"
        subtitle={
          standalone
            ? 'This window holds the line — close it to release the extension'
            : 'Encrypted audio and video in the browser — the switch is the media gateway'
        }
        actions={
          <>
            {registered ? (
              <Button variant="ghost" icon="phone" onClick={disconnect}>
                Disconnect
              </Button>
            ) : null}
            <Button variant="ghost" icon="logout" onClick={() => logout()} title="Sign out of the console">
              Log off
            </Button>
            {standalone ? (
              <Button variant="ghost" icon="x" onClick={() => window.close()} title="Close this window">
                Close window
              </Button>
            ) : (
              <Button variant="ghost" icon="external" onClick={popOut} title="Open the softphone in its own window">
                Open in a window
              </Button>
            )}
          </>
        }
      />

      <div className="grid stats">
        <Stat
          label="Registration"
          value={registered ? 'Registered' : regState === 'failed' ? 'Failed' : regState === 'registering' ? 'Connecting' : 'Offline'}
          foot={registered ? `Extension ${session?.extension?.extension}` : 'Not registered yet'}
          tone={registered ? 'var(--success)' : regState === 'failed' ? 'var(--danger)' : undefined}
        />
        <Stat
          label="Media"
          value={secure === true ? 'DTLS-SRTP' : secure === false ? 'Plain' : '—'}
          foot={
            secure === true
              ? 'Browser leg encrypted'
              : secure === false
                ? 'No DTLS on this leg'
                : 'Checked when the call connects'
          }
          tone={secure === true ? 'var(--success)' : secure === false ? 'var(--danger)' : undefined}
        />
        <Stat label="Signaling" value="WSS" foot={status.wssUrl} />
        <Stat
          label="Relay"
          value={status.ice?.relay ? 'TURN' : status.ice?.turn ? 'TURN (no secret)' : 'STUN only'}
          foot={
            status.ice?.relay
              ? 'Time-limited credentials'
              : status.ice?.turn
                ? 'Relay configured without a shared secret'
                : 'Direct media — STUN only'
          }
        />
      </div>

      {!tlsReady ? (
        <Card title="The switch has no TLS certificate" subtitle="WebSocket signaling cannot start until it does">
          <p className="tiny muted">
            Generate one by saving any extension, which rewrites the switch configuration, or point
            <code> SOFTPHONE_TLS_CERT</code> and <code>SOFTPHONE_TLS_KEY</code> at a real certificate.
            Browsers will refuse an encrypted WebSocket to a host with no certificate at all.
          </p>
        </Card>
      ) : null}

      <div className="grid two">
        <Card
          title="Line"
          subtitle={session ? `${session.extension.displayName} · ${session.extension.number || 'no DID'}` : 'Pick the extension to answer on'}
          actions={
            <Badge tone={registered ? 'success' : regState === 'failed' ? 'danger' : 'neutral'} dot={registered ? 'live' : undefined}>
              {registered ? 'Live' : regState === 'failed' ? 'Error' : 'Idle'}
            </Badge>
          }
        >
          {!session ? (
            <div className="stack">
              <Select label="Extension" value={extension} onChange={(e) => setExtension(e.target.value)}>
                {extensions.length ? (
                  extensions.map((row) => (
                    <option key={row.id || row.extension} value={row.extension}>
                      {row.extension} · {row.displayName || row.display_name}
                    </option>
                  ))
                ) : (
                  <option value="">No extensions configured</option>
                )}
              </Select>
              <div className="row wrap" style={{ gap: 12 }}>
                <Switch
                  checked={settings.video}
                  onChange={(value) => setSettings({ ...settings, video: value })}
                  label="Allow video"
                  disabled={!status.video}
                />
                <Switch
                  checked={keep}
                  onChange={setKeep}
                  label="Keep this line registered"
                />
              </div>
              <p className="tiny dim" style={{ margin: 0 }}>
                {keep
                  ? 'This browser comes back on its own: after a reload, a dropped network or a switch restart, and it remembers this extension and these devices.'
                  : 'The line ends when this page does. Turn this on to have it register again by itself.'}
              </p>
              <div className="row wrap" style={{ gap: 8 }}>
                <Select
                  label="Microphone"
                  value={settings.micId}
                  onChange={(e) => setSettings({ ...settings, micId: e.target.value })}
                >
                  <option value="">System default</option>
                  {devices.mics.map((device, index) => (
                    <option key={device.deviceId || index} value={device.deviceId}>
                      {device.label || `Microphone ${index + 1}`}
                    </option>
                  ))}
                </Select>
                <Select
                  label="Camera"
                  value={settings.camId}
                  onChange={(e) => setSettings({ ...settings, camId: e.target.value })}
                  disabled={!settings.video}
                >
                  <option value="">System default</option>
                  {devices.cams.map((device, index) => (
                    <option key={device.deviceId || index} value={device.deviceId}>
                      {device.label || `Camera ${index + 1}`}
                    </option>
                  ))}
                </Select>
              </div>
              <Button variant="primary" icon="phone" loading={connecting} disabled={!extension || !status.enabled} onClick={connect}>
                Connect softphone
              </Button>
              {reconnecting ? (
                <p className="tiny" style={{ color: 'var(--warning)' }}>
                  The line dropped — reconnecting automatically.
                </p>
              ) : null}
              {connectError ? (
                <p className="tiny" style={{ color: 'var(--danger)' }}>
                  {connectError}
                </p>
              ) : null}
              {voiceNeeded ? (
                <p className="tiny" style={{ color: 'var(--warning)' }}>
                  A voice check is required on this line. The Voice card on the right records it and connects you
                  when it passes.
                </p>
              ) : null}
              <p className="tiny dim">
                Registration goes to <span className="mono">{status.wssUrl}</span> using the extension's own
                credentials. The switch has no DTLS, ICE or AVPF switch to turn off: the generated endpoint is
                DTLS-SRTP only.
              </p>
            </div>
          ) : (
            <div className="stack">
              {incoming ? (
                <div className="panel" style={{ padding: 12, borderColor: 'var(--accent)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                    <div>
                      <strong>{call?.peerName || 'Incoming call'}</strong>
                      <p className="tiny dim">{prettyNumber(call?.peer) || call?.peer}</p>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      <Button variant="primary" size="sm" icon="phone" onClick={answer}>
                        Answer
                      </Button>
                      <Button variant="ghost" size="sm" onClick={decline}>
                        Decline
                      </Button>
                    </div>
                  </div>
                </div>
              ) : null}

              {/*
                Locked: the dial controls are not rendered at all, rather than
                drawn and disabled. The line is not registered in this state, so
                there is nothing to dial and nothing that can ring.
              */}
              {locked ? (
                <div className="panel" style={{ padding: 14, borderColor: 'var(--accent)' }}>
                  <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                    <div>
                      <strong>Line locked</strong>
                      <p className="tiny dim" style={{ margin: '4px 0 0' }}>
                        This line stays down until {biometryLabel()} recognizes you. No session is minted in the
                        meantime, so nothing rings and nothing can be dialed.
                      </p>
                    </div>
                    <Button variant="primary" icon="shield" onClick={unlockNow}>
                      Unlock
                    </Button>
                  </div>
                </div>
              ) : (
                <>
              <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                <input
                  className="input mono"
                  style={{ fontSize: '1.125rem', letterSpacing: '.04em', flex: 1 }}
                  value={dial}
                  onChange={(e) => setDial(e.target.value.replace(/[^\d+*#]/g, ''))}
                  placeholder="Number or extension"
                  inputMode="tel"
                  aria-label="Destination"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && !inCall) placeCall();
                  }}
                />
                <Button
                  variant="ghost"
                  icon="mic"
                  aria-label="Dial by voice"
                  title="Say a number, e.g. “call one oh one”"
                  disabled={!registered || !status.voice?.recognition}
                  onClick={dictateNumber}
                >
                  Say it
                </Button>
              </div>

              <div className="dialpad" role="group" aria-label="Keypad">
                {DIALPAD.map(([digit, letters]) => (
                  <button key={digit} className="key" type="button" onClick={() => sendDtmf(digit)}>
                    <span>{digit}</span>
                    <small>{letters}</small>
                  </button>
                ))}
              </div>

              <div className="row wrap" style={{ gap: 8 }}>
                <Button variant="primary" icon="phone" disabled={!dial || inCall || !registered} onClick={placeCall}>
                  Call
                </Button>
                <Button variant="ghost" icon={muted ? 'micOff' : 'mic'} onClick={toggleMute} disabled={!inCall}>
                  {muted ? 'Unmute' : 'Mute'}
                </Button>
                <Button
                  variant={held ? 'primary' : 'ghost'}
                  icon={held ? 'play' : 'pause'}
                  onClick={toggleHold}
                  disabled={call?.state !== 'incall'}
                  title={held ? 'Bring the caller back' : 'Stop both sides of the audio and tell the switch'}
                >
                  {held ? 'Resume' : 'Hold'}
                </Button>
                <span className="row" style={{ gap: 6, alignItems: 'center' }} title="Call volume">
                  <Icon name="volume" size={14} />
                  <input
                    type="range"
                    min="0"
                    max="1"
                    step="0.02"
                    value={volume}
                    onChange={(event) => setVolume(Number(event.target.value))}
                    aria-label="Call volume"
                    style={{ width: 96 }}
                  />
                </span>
                <Button
                  variant={sinkId ? 'primary' : 'ghost'}
                  icon="speaker"
                  onClick={toggleSpeaker}
                  disabled={!inCall || !(devices.outputs || []).length || typeof remoteAudioRef.current?.setSinkId !== 'function'}
                  title={
                    typeof remoteAudioRef.current?.setSinkId === 'function'
                      ? 'Route the call to another output device'
                      : 'This browser cannot choose an output device'
                  }
                >
                  Speaker
                </Button>
                <Button variant="ghost" icon={cameraOn ? 'video' : 'videoOff'} onClick={toggleCamera} disabled={!inCall || !status.video}>
                  Camera
                </Button>
                <Button variant="ghost" icon="screen" onClick={shareScreen} disabled={!inCall}>
                  {sharing ? 'Stop share' : 'Share screen'}
                </Button>
                <Button
                  variant="ghost"
                  icon="wave"
                  onClick={startCallerConsent}
                  disabled={call?.state !== 'incall' || held || scif.enabled || callerClone.phase !== 'idle'}
                  title={
                    scif.enabled
                      ? 'SCIF lines never record caller audio'
                      : 'Ask the caller for consent, then capture a voice sample'
                  }
                >
                  Clone caller voice
                </Button>
                <Button variant="danger" icon="x" onClick={hangup} disabled={!call}>
                  Hang up
                </Button>
              </div>

              {call?.state === 'incall' && callerClone.phase !== 'idle' ? (
                <div className="panel" style={{ padding: 12, borderColor: 'var(--accent)' }}>
                  <div
                    className="row"
                    style={{ justifyContent: 'space-between', gap: 8, alignItems: 'flex-start' }}
                  >
                    <div>
                      <strong>Clone caller voice</strong>
                      <p className="tiny dim" style={{ margin: '4px 0 0' }}>
                        {clonePhaseText}
                      </p>
                    </div>
                    <Button size="sm" variant="ghost" onClick={withdrawCallerClone}>
                      Close
                    </Button>
                  </div>
                  <div className="row wrap" style={{ gap: 8, marginTop: 8 }}>
                    {callerClone.phase === 'ask' ? (
                      <>
                        <Button size="sm" variant="primary" icon="phone" onClick={startDtmfConsent}>
                          Caller presses 1
                        </Button>
                        <Button size="sm" variant="primary" icon="mic" onClick={recordCallerConsent}>
                          Record “I consent” (5 s)
                        </Button>
                        <Button size="sm" variant="ghost" onClick={overrideCallerConsent}>
                          Override consent
                        </Button>
                      </>
                    ) : null}
                    {callerClone.phase === 'consentRecording' || callerClone.phase === 'uploading' ? (
                      <Badge tone="warning" dot="warn">
                        {callerClone.phase === 'uploading'
                          ? 'Checking consent…'
                          : `Listening… ${callerClone.left}s`}
                      </Badge>
                    ) : null}
                    {callerClone.phase === 'dtmfWaiting' ? (
                      <Badge tone="warning" dot="warn">
                        Waiting for 1… {callerClone.left}s
                      </Badge>
                    ) : null}
                    {callerClone.phase === 'confirmed' ? (
                      <Button size="sm" variant="primary" icon="mic" onClick={recordCallerSample}>
                        Record caller voice sample (12 s)
                      </Button>
                    ) : null}
                    {callerClone.phase === 'sampleRecording' || callerClone.phase === 'sampleUploading' ? (
                      <Badge tone="warning" dot="warn">
                        {callerClone.phase === 'sampleUploading'
                          ? 'Saving sample…'
                          : `Recording sample… ${callerClone.left}s`}
                      </Badge>
                    ) : null}
                    {callerClone.phase === 'error' ? (
                      <>
                        <Button size="sm" variant="primary" icon="phone" onClick={startDtmfConsent}>
                          Caller presses 1
                        </Button>
                        <Button size="sm" variant="primary" icon="mic" onClick={recordCallerConsent}>
                          Record “I consent” again
                        </Button>
                        <Button size="sm" variant="ghost" onClick={overrideCallerConsent}>
                          Override consent
                        </Button>
                      </>
                    ) : null}
                    {callerClone.phase === 'ready' ? (
                      <>
                        <Badge tone="success">Clone ready</Badge>
                        <Button
                          size="sm"
                          variant={callerLive.phase === 'on' ? 'danger' : 'primary'}
                          icon="wave"
                          onClick={() => (callerLiveRef.current ? stopCallerLive(true) : startCallerLive())}
                          disabled={callerLive.phase === 'connecting' || call?.state !== 'incall' || held || scif.enabled}
                          title={
                            scif.enabled
                              ? 'SCIF lines never send a cloned caller voice'
                              : 'Send your microphone in the caller’s cloned voice'
                          }
                        >
                          {callerLive.phase === 'connecting'
                            ? 'Starting…'
                            : callerLive.phase === 'on'
                              ? 'Stop caller voice'
                              : 'Speak in caller voice'}
                        </Button>
                        {callerLive.phase === 'on' ? (
                          <Badge tone="success" dot="live">
                            live on mic
                          </Badge>
                        ) : null}
                      </>
                    ) : null}
                  </div>
                  {callerClone.phase === 'confirmed' && callerClone.error ? (
                    <p className="tiny" style={{ color: 'var(--danger)', margin: '6px 0 0' }}>
                      {callerClone.error}
                    </p>
                  ) : null}
                  {callerLive.phase === 'off' && callerLive.error ? (
                    <p className="tiny" style={{ color: 'var(--danger)', margin: '6px 0 0' }}>
                      {callerLive.error}
                    </p>
                  ) : null}
                </div>
              ) : null}
                </>
              )}

              <div className="softphone-stage">
                {/* Audio is its own element: volume and output device act on the call. */}
                <audio ref={remoteAudioRef} autoPlay playsInline />
                <video ref={remoteVideoRef} className="remote" autoPlay playsInline muted />
                <video ref={localVideoRef} className="local" autoPlay playsInline muted />
                {!call ? (
                  <div className="stage-hint">
                    <Icon name="phone" size={20} />
                    <span>Ready on {session.extension.extension}</span>
                    {outcome ? (
                      <span className="tiny" style={{ color: 'var(--danger)' }}>
                        Last call: {outcome.text}{outcome.code ? ` (${outcome.code})` : ''}
                      </span>
                    ) : null}
                  </div>
                ) : (
                  <div className="stage-badge">
                    <Badge tone={call.state === 'incall' ? 'success' : 'warning'} dot={call.state === 'incall' ? 'live' : 'warn'}>
                      {call.state === 'incall'
                        ? fmtDuration(elapsed)
                        : call.state === 'ringing'
                          ? (call.direction === 'outbound' ? 'Ringing…' : 'Incoming')
                          : 'Dialing…'}
                    </Badge>
                    {call.direction === 'inbound' ? <Badge tone="info">inbound</Badge> : null}
                    {held ? <Badge tone="warning">on hold</Badge> : null}
                    {secure ? <Badge tone="success">DTLS-SRTP</Badge> : null}
                    {scif.enabled ? <Badge tone="info">SCIF</Badge> : null}
                    {reconnecting ? <Badge tone="warning" dot="warn">reconnecting</Badge> : null}
                  </div>
                )}
              </div>
            </div>
          )}
        </Card>

        <div className="stack">
          <Card title="This line" subtitle="Policy the switch enforces for the number">
            {session ? (
              <dl className="kv">
                <dt>Extension</dt>
                <dd className="mono">{session.extension.extension}</dd>
                <dt>Number</dt>
                <dd className="mono">{session.extension.number || '—'}</dd>
                <dt>Recording in</dt>
                <dd>
                  {session.recording?.inbound ? (
                    <Badge tone="warning">mixed to disk</Badge>
                  ) : (
                    <Badge tone="neutral">off</Badge>
                  )}
                </dd>
                <dt>Recording out</dt>
                <dd>
                  {session.recording?.outbound ? (
                    <Badge tone="warning">mixed to disk</Badge>
                  ) : (
                    <Badge tone="neutral">off</Badge>
                  )}
                </dd>
                <dt>Decided by</dt>
                <dd className="tiny">
                  {session.recording?.source === 'scif'
                    ? 'SCIF — this line never records'
                    : session.recording?.source === 'line'
                      ? 'This line’s recording switch'
                      : session.recording?.agent
                        ? `Voice agent “${session.recording.agent}”`
                        : 'Recording is off for this line'}
                </dd>
                <dt>Encryption</dt>
                <dd className="tiny">DTLS-SRTP, mandatory on this endpoint</dd>
              </dl>
            ) : (
              <Empty icon="shield" title="Connect to see policy">
                Recording follows the line’s recording switch or the voice agent attached to its number.
              </Empty>
            )}
          </Card>

          <Card
            title="SCIF"
            subtitle="Secure profile the switch enforces on this line"
            actions={
              <Badge tone={scif.enabled ? 'success' : 'neutral'} dot={scif.enabled ? 'live' : undefined}>
                {scif.enabled ? 'Armed' : 'Off'}
              </Badge>
            }
          >
            <div className="stack">
              <Switch
                checked={scif.enabled}
                label="SCIF mode — withhold identity, never record"
                onChange={(value) => saveScif({ scif: value })}
              />
              <div className="grid two">
                <Select
                  label="Caller ID"
                  value={scif.callerId?.mode || 'own'}
                  onChange={(event) => saveScif({ callerIdMode: event.target.value })}
                  disabled={!scif.enabled || scifSaving}
                >
                  <option value="own">Show this line's number</option>
                  <option value="anonymous">Withhold it (anonymous)</option>
                  <option value="custom">Present another number</option>
                </Select>
                <Select
                  label="Voice mask"
                  value={scif.voiceMask || 'off'}
                  onChange={(event) => saveScif({ voiceMask: event.target.value })}
                  disabled={!scif.enabled || scifSaving}
                >
                  {MASK_MODES.map((mode) => (
                    <option key={mode.value} value={mode.value}>
                      {mode.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="row" style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="mic"
                  loading={maskPreview.phase !== 'idle'}
                  disabled={!scif.enabled || scifSaving || inCall || scif.voiceMask === 'off'}
                  onClick={previewMask}
                >
                  {maskPreview.phase === 'recording'
                    ? `Listening… ${maskPreview.left}s`
                    : maskPreview.phase === 'playing'
                      ? 'Playing back…'
                      : 'Hear it'}
                </Button>
                <span className="tiny dim">
                  {maskPreview.phase === 'recording'
                    ? 'Say a sentence — it plays back masked.'
                    : maskPreview.phase === 'playing'
                      ? 'This is what the far end hears.'
                      : inCall
                        ? 'Available between calls.'
                        : scif.voiceMask === 'off'
                          ? 'Pick a mask to preview it.'
                          : 'Five seconds in, five seconds back, before you dial.'}
                </span>
              </div>
              {scif.callerId?.mode === 'custom' ? (
                <Input
                  label="Number to present"
                  defaultValue={scif.callerId.number}
                  placeholder="+14155550100"
                  onBlur={(event) => saveScif({ callerIdNumber: event.target.value })}
                  disabled={!scif.enabled || scifSaving}
                  hint="Applied by the switch, so it holds on every device on this line."
                />
              ) : null}
              <Switch
                checked={!!scif.maskText}
                label="Mask numbers and addresses in voicemail and messages"
                onChange={(value) => saveScif({ maskText: value })}
                disabled={!scif.enabled || scifSaving}
              />
              <Switch
                checked={!!lockPolicy.required}
                label={`Require ${biometryLabel()} to unlock this line`}
                onChange={setLockRequired}
                disabled={!biometryInfo.supported}
              />
              {!biometryInfo.supported ? (
                <p className="tiny dim" style={{ margin: 0 }}>
                  {biometryInfo.reason ||
                    'Biometric unlock runs in the SCIF app on a phone with a face or fingerprint enrolled.'}
                </p>
              ) : biometricsInApp() ? (
                <div className="row" style={{ gap: 8, alignItems: 'center' }}>
                  <Button variant="ghost" size="sm" icon="shield" onClick={locked ? unlockNow : lockNow}>
                    {locked ? 'Unlock now' : 'Lock now'}
                  </Button>
                  <span className="tiny dim">
                    {locked ? 'This line is locked.' : `Locking takes the line down until ${biometryLabel()} passes.`}
                  </span>
                </div>
              ) : null}
              <div className="panel" style={{ padding: 12 }}>
                <div className="stack" style={{ gap: 8 }}>
                  <div>
                    <strong>Cloned voice on the microphone</strong>
                    <p className="tiny dim" style={{ margin: '4px 0 0' }}>
                      Saved and Echo-imported voices, including on SCIF lines. The caller is not recorded; the voice
                      speaks from its own stored consent reference.
                    </p>
                  </div>
                  {clones.error ? (
                    <p className="tiny" style={{ color: 'var(--danger)', margin: 0 }}>
                      Could not read cloned voices: {clones.error}
                    </p>
                  ) : null}
                  {clones.items.length ? (
                    <>
                      <Select
                        label="Cloned voice"
                        value={cloneVoiceId}
                        onChange={(event) => setCloneVoiceId(event.target.value)}
                        disabled={savedLive.phase === 'connecting' || savedLive.phase === 'on'}
                      >
                        {clones.items.map((item) => (
                          <option key={item.id} value={item.id}>
                            {item.name}
                            {item.source === 'echo' ? ' (imported from Echo)' : ' (cloned)'}
                          </option>
                        ))}
                      </Select>
                      <div className="row wrap" style={{ gap: 8, alignItems: 'center' }}>
                        <Button
                          size="sm"
                          variant={savedLive.phase === 'on' ? 'danger' : 'primary'}
                          icon="wave"
                          loading={savedLive.phase === 'connecting'}
                          disabled={call?.state !== 'incall' || held}
                          onClick={() => (savedLiveRef.current ? stopSavedLive(true) : startSavedLive())}
                        >
                          {savedLive.phase === 'connecting'
                            ? 'Starting\u2026'
                            : savedLive.phase === 'on'
                              ? 'Stop cloned voice'
                              : 'Speak in cloned voice'}
                        </Button>
                        {savedLive.phase === 'on' ? (
                          <Badge tone="success" dot="live">
                            live on mic
                          </Badge>
                        ) : null}
                        {scif.enabled ? <Badge tone="info">SCIF allowed</Badge> : null}
                        {savedLive.phase === 'off' && savedLive.error ? (
                          <span className="tiny" style={{ color: 'var(--danger)' }}>
                            {savedLive.error}
                          </span>
                        ) : null}
                      </div>
                    </>
                  ) : (
                    <p className="tiny dim" style={{ margin: 0 }}>
                      No streaming clones on this account yet. Import a voice from Echo or clone one under{' '}
                      <a href="/extensions">Extensions</a> → voicemail greeting → Clone a voice.
                    </p>
                  )}
                </div>
              </div>
              <p className="tiny dim" style={{ margin: 0 }}>
                {scif.enabled
                  ? 'Media must be DTLS-SRTP or the call is ended. This line is never recorded, caller ID follows the setting above, and the voice mask runs on the microphone in this browser before anything is sent.'
                  : 'Off. Turning this on withholds your number, stops recording on this line at the switch, and enables the voice mask and text masking.'}
              </p>
            </div>
          </Card>

          <VoicePanel
            extension={extension}
            onTicket={(ticket) => {
              voiceTicketRef.current = ticket;
              toast.success('Voice check passed', 'Opening the line…');
              connectRef.current?.();
            }}
          />

          <Card title="Operators online" subtitle="Presence over the platform socket">
            {peers.length ? (
              <div className="stack" style={{ gap: 8 }}>
                {peers.map((peer) => (
                  <div key={peer.email} className="live-call">
                    <span className={`dot ${peer.state === 'idle' ? 'live' : 'warn'}`} />
                    <span className="truncate">{peer.email}</span>
                    <span className="right tiny dim">
                      {peer.extension} · {peer.state}
                      {peer.peer ? ` · ${peer.peer}` : ''}
                    </span>
                  </div>
                ))}
              </div>
            ) : (
              <Empty icon="users" title="No one else is on the line">
                Open the softphone in another tab to see presence here.
              </Empty>
            )}
            {inbox.length ? (
              <div className="stack" style={{ gap: 4, marginTop: 10 }}>
                {inbox.map((line, index) => (
                  <span key={`${line}-${index}`} className="tiny dim mono">
                    {line}
                  </span>
                ))}
              </div>
            ) : null}
          </Card>
        </div>
      </div>
    </>
  );
}
