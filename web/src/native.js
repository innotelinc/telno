/**
 * The page's half of the native SCIF app.
 *
 * The wrapper loads this same softphone, so everything native has to be
 * discovered at runtime rather than built in: in a browser `Capacitor` is
 * undefined and every function here is a no-op, which is what keeps one build
 * serving both.
 *
 * Two bridges:
 *
 *   ScifCall    PushKit + CallKit. The page registers the phone's VoIP token
 *               against the line and reacts when a call is answered or declined.
 *   ScifSpeech  SFSpeechRecognizer. WKWebView has no Web Speech API, so the
 *               wrapped app needs Apple's recognizer for dialing by voice; this
 *               installs it as window.ScifNative, which speech.js prefers.
 */

import { api } from './api.js';

const plugins = () => (typeof window !== 'undefined' && window.Capacitor?.Plugins) || {};

export const nativeCall = () => plugins().ScifCall || null;

/** True inside the wrapped app, whether or not the call bridge is there. */
export const isNativeShell = () => {
  if (typeof window === 'undefined' || !window.Capacitor) return false;
  const platform = window.Capacitor.getPlatform?.() || '';
  return window.Capacitor.isNativePlatform?.() === true || platform === 'ios' || platform === 'android';
};

/**
 * ScifSso is ASWebAuthenticationSession. The app cannot follow the edge's
 * oauth2-proxy redirect, so the sheet opens Authentik itself and hands the
 * callback URL back; the page then trades the code for a session.
 */
export const nativeSso = () => plugins().ScifSso || null;

export const isNativeApp = () => !!nativeCall();

/**
 * What the native call bridge knows about this phone's push registration.
 *
 * `bridge: false` is the answer that matters when a line looks registered but
 * Apple has never been asked for a token: it means the page is in an app build
 * whose native half is missing, not that the phone is idle.
 */
export async function pushLink() {
  const call = nativeCall();
  if (!call) return { bridge: false, native: isNativeShell(), token: '', ringing: '', error: '' };
  try {
    const state = await call.state();
    return {
      bridge: true,
      native: true,
      token: String(state?.token || ''),
      ringing: String(state?.ringing || ''),
      error: '',
    };
  } catch (err) {
    return { bridge: true, native: true, token: '', ringing: '', error: err?.message || 'The call bridge did not answer' };
  }
}

/**
 * Expose dictation to speech.js. Idempotent: React remounts, the bridge does not
 * need rebuilding.
 */
export function installSpeechBridge() {
  const speech = plugins().ScifSpeech;
  if (!speech || typeof window === 'undefined' || window.ScifNative?.__installed) return;
  window.ScifNative = {
    __installed: true,
    recognize({ lang, onText, onFinal, onError }) {
      const handles = [];
      const stop = () => {
        handles.forEach((handle) => {
          try {
            handle?.remove?.();
          } catch {
            /* listener already gone */
          }
        });
        handles.length = 0;
      };
      handles.push(speech.addListener('partial', (data) => onText?.(data?.text || '')));
      handles.push(
        speech.addListener('final', (data) => {
          onFinal?.(data?.text || '');
          stop();
        })
      );
      handles.push(
        speech.addListener('error', (data) => {
          onError?.(data?.message || 'Speech recognition failed');
          stop();
        })
      );
      speech.recognize({ lang: lang || navigator.language || 'en-US' }).catch((err) => {
        onError?.(err?.message || 'Speech recognition could not start');
        stop();
      });
      return () => {
        try {
          speech.stop();
        } catch {
          /* already stopped */
        }
        stop();
      };
    },
  };
}

if (typeof window !== 'undefined') installSpeechBridge();

/**
 * Register this phone for calls, and keep the token current.
 *
 * A VoIP token is issued asynchronously and can rotate, so this listens rather
 * than reading once: the platform must learn the new token or the line stops
 * ringing and nobody knows why.
 *
 * It also asks again on a timer. PushKit hands the token to the native side at
 * launch, which can be before this page has loaded the bridge at all: the event
 * for that token was broadcast to nobody, and `register()` answered with an
 * empty string. Listening alone left the phone looking registered while Apple
 * had never been told — the line simply never rang on a locked screen.
 */
export function watchCalls({ extension, onIncoming, onAnswered, onEnded, onError } = {}) {
  if (!extension) return () => {};
  const call = nativeCall();
  if (!call) {
    // Nothing to hook. In the app that is a build whose native half is missing,
    // and it must say so: silence here is what makes a phone look registered
    // while nothing can ever ring it.
    if (isNativeShell()) onError?.('This app build has no call bridge. Install the current TestFlight build of Telno SCIF.');
    return () => {};
  }

  const handles = [];
  let environment = 'development';
  let bundleId = '';
  let posted = '';
  let stopped = false;

  const post = async (token) => {
    const clean = String(token || '');
    if (clean.length < 32 || stopped) return;
    // The token arrives by event and by poll; one registration per value is
    // enough, and a failed one clears `posted` so the next poll retries it.
    const key = `${clean}:${environment}`;
    if (posted === key) return;
    posted = key;
    try {
      await api.post('/softphone/push/register', {
        extension,
        token: clean,
        platform: 'ios',
        bundleId,
        environment,
        deviceName: 'iPhone',
      });
      onError?.('');
    } catch (err) {
      posted = '';
      onError?.(err?.message || 'This phone could not be registered for calls');
    }
  };

  call
    .register()
    .then((result) => {
      bundleId = result?.bundleId || '';
      // A debug build is signed against the sandbox; TestFlight and the store are
      // signed for production, and a token from one will never work against the
      // other.
      environment = result?.debug ? 'development' : 'production';
      if (result?.token) post(result.token);
    })
    .catch((err) => onError?.(err?.message || 'Push registration failed'));

  handles.push(call.addListener('token', (data) => post(data?.token)));
  handles.push(call.addListener('incomingCall', (callInfo) => onIncoming?.(callInfo)));
  handles.push(call.addListener('answered', (data) => onAnswered?.(data?.id || '')));
  handles.push(call.addListener('ended', (data) => onEnded?.(data?.id || '', data?.reason || '')));

  // The ask-again loop: cheap (a bridge call every few seconds), stopped as soon
  // as the platform has the token, and gone when the page is.
  const poll = setInterval(() => {
    if (stopped || posted) return;
    call
      .token?.()
      .then((result) => {
        if (result?.token) return post(result.token);
        return undefined;
      })
      .catch(() => {});
  }, 4000);

  return () => {
    stopped = true;
    clearInterval(poll);
    handles.forEach((handle) => {
      try {
        handle?.remove?.();
      } catch {
        /* already removed */
      }
    });
    // This page is leaving a phone that is still a phone: a signed-in line must
    // not keep ringing on a screen nobody is watching.
    call.removeAllListeners?.('token');
    call.removeAllListeners?.('incomingCall');
    call.removeAllListeners?.('answered');
    call.removeAllListeners?.('ended');
  };
}
