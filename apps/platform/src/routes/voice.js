import WebSocket from 'ws';
import { db_, now } from '../db/index.js';
import { config } from '../config.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import * as v from '../lib/validate.js';
import {
  callStreamAllowed,
  callStreamReference,
  convertCallAudio,
  createCallConsent,
  createOverrideConsent,
  dtmfConsentStatus,
  issueCallStreamTicket,
  issueSavedCloneStreamTicket,
  savedCloneStreamAllowed,
  savedCloneStreamReference,
  startDtmfConsent,
  storeCallSample,
  takeCallStreamTicket,
  withdrawCallConsent,
} from '../lib/call-voice.js';
import { registerCallStream } from '../lib/call-streams.js';
import { chatterboxStreamTarget } from '../lib/voice-clone.js';
import {
  assertCanRequireVoice,
  deleteVoiceprint,
  enrollVoiceprint,
  issueVoiceTicket,
  recentAttempts,
  takeVoiceTicket,
  verifyVoiceprint,
  voiceGate,
  voiceprintFor,
} from '../lib/voiceprint.js';

/**
 * Voice on the line: enrollment, checks and the gate.
 *
 * The audio arrives as base64 inside JSON rather than as a raw body, because
 * enrollment is several samples of one phrase and a multipart form would be more
 * moving parts than the job needs. The browser decodes its own recording to
 * 16 kHz mono WAV first, so what lands here is always the same format.
 *
 * Nothing in this file trusts the client's opinion of a match: the score comes
 * from the embedding, and the ticket it may issue is single use and short-lived.
 */

const MAX_SAMPLE_BYTES = 512 * 1024;
const MAX_CALL_AUDIO_BYTES = 6 * 1024 * 1024;

function wavFrom(value, name = 'audio', maxBytes = MAX_SAMPLE_BYTES) {
  const text = String(value || '').replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, '');
  if (!text) throw badRequest(`Missing ${name}`);
  let buffer;
  try {
    buffer = Buffer.from(text, 'base64');
  } catch {
    throw badRequest(`${name} is not base64 audio`);
  }
  if (!buffer.length) throw badRequest(`${name} is empty`);
  if (buffer.length > maxBytes) throw badRequest(`${name} is too large`);
  return buffer;
}

function extensionFor(value, account) {
  const text = v.str(value, { name: 'extension', max: 12, required: true });
  const row = db_.get('SELECT * FROM extensions WHERE extension = ?', [text]);
  if (!row) throw notFound(`Extension ${text} does not exist`);
  if ((account?.account_kind || 'staff') === 'customer' && row.account_id !== account.id) {
    throw forbidden(`Extension ${text} is not on your account`);
  }
  return row;
}

const history = (accountId, extension, limit = 12) =>
  db_
    .all(
      'SELECT outcome, score, detail, at FROM voice_auth_events WHERE account_id = ? AND extension = ? ORDER BY at DESC LIMIT ?',
      [accountId, String(extension), limit]
    )
    .map((row) => ({ outcome: row.outcome, score: row.score, detail: row.detail, at: row.at }));

export default async function voiceRoutes(app) {
  app.addHook('preHandler', async (request) => {
    if (request.method === 'OPTIONS') return;
    await app.authenticate(request);
  });

  /** What this line's voice settings are, and whether a session will be gated. */
  app.get('/voice/status', async (request) => {
    const extension = extensionFor(request.query?.extension, request.account);
    const print = voiceprintFor(extension.account_id, extension.extension);
    return {
      recognition: config.voice.recognition,
      available: config.voice.authEnabled,
      gate: voiceGate(extension),
      voiceprint: print
        ? {
            phrase: print.phrase,
            samples: print.samples,
            threshold: print.threshold,
            updatedAt: print.updatedAt,
            // Not the vector: a voiceprint that can be read back is a voiceprint
            // that can be copied.
            enrolled: true,
          }
        : { enrolled: false },
      // Minimum and maximum recording length, so the UI can stop recording on
      // its own rather than upload something the server will refuse.
      sample: {
        minSeconds: config.voice.minSeconds,
        maxSeconds: config.voice.maxSeconds,
        ticketTtlSec: config.voice.ticketTtlSec,
      },
      recent: history(extension.account_id, extension.extension),
      attemptsThisHour: recentAttempts(extension.account_id, extension.extension),
    };
  });

  /**
   * Enroll a line: two to five recordings of the same phrase.
   *
   * Re-enrolling replaces the print, which is also the way out of a bad print —
   * the account owner's own voice is the only thing needed.
   */
  app.post('/voice/enroll', async (request) => {
    if (!config.voice.authEnabled) throw forbidden('Voice authentication is switched off on this platform');
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const phrase = v.str(request.body?.phrase, { name: 'phrase', max: 120, required: false });
    const samples = Array.isArray(request.body?.samples) ? request.body.samples : [];
    const wavs = samples.map((sample, index) => wavFrom(sample, `sample ${index + 1}`));

    const result = enrollVoiceprint({
      accountId: extension.account_id || account.id,
      extension: extension.extension,
      phrase,
      wavs,
    });

    logEvent({
      actor: account.email,
      action: 'voice.enrolled',
      subject: extension.extension,
      detail: `${result.samples} sample(s), consistency ${result.consistency.toFixed(2)}`,
      ip: request.ip,
    });
    return { voiceprint: result, gate: voiceGate(extension) };
  });

  /**
   * One check. A pass issues a ticket the softphone session can spend; it is not
   * a session itself, so a stolen response cannot be reused.
   */
  app.post('/voice/verify', async (request) => {
    if (!config.voice.authEnabled) throw forbidden('Voice authentication is switched off on this platform');
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const wav = wavFrom(request.body?.audio, 'audio');
    const heard = v.str(request.body?.heard, { name: 'heard', max: 200, required: false });

    const result = verifyVoiceprint({
      accountId: extension.account_id || account.id,
      extension: extension.extension,
      wav,
      heard,
    });

    logEvent({
      actor: account.email,
      action: result.ok ? 'voice.passed' : 'voice.failed',
      subject: extension.extension,
      detail: `score ${result.score} (threshold ${result.threshold})`,
      ip: request.ip,
    });

    if (!result.ok) return { ...result, ticket: null, expiresIn: 0 };
    const ticket = issueVoiceTicket(extension.account_id || account.id, extension.extension);
    return { ...result, ...ticket };
  });

  /* ------------------------------------------------- live-call consent -- */

  /**
   * The caller confirms on the call. The platform checks the answer before it
   * accepts anything else; no sample is captured before this succeeds.
   */
  app.post('/voice/call-consent', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const callId = v.str(request.body?.callId, { name: 'callId', max: 120, required: true });
    const audio = wavFrom(request.body?.audio, 'consent audio', MAX_CALL_AUDIO_BYTES);
    const consent = await createCallConsent({
      accountId: account.id,
      extension,
      callId,
      buffer: audio,
      actor: account.email,
    });
    logEvent({
      actor: account.email,
      action: 'voice.call_consent',
      subject: extension.extension,
      detail: `call ${callId} consent ${consent.id}`,
      ip: request.ip,
    });
    return { consent };
  });

  /** Wait for the caller to press 1 on the phone keypad to confirm consent. */
  app.post('/voice/call-consent/dtmf-request', async (request) => {
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const callId = v.str(request.body?.callId, { name: 'callId', max: 120, required: true });
    const result = startDtmfConsent({
      accountId: account.id,
      extension,
      callId,
    });
    logEvent({
      actor: account.email,
      action: 'voice.call_consent_dtmf_started',
      subject: extension.extension,
      detail: `call ${callId} touch-tone ${result.digit}`,
      ip: request.ip,
    });
    return result;
  });

  /** Poll a touch-tone request until the caller has pressed 1 or it expires. */
  app.get('/voice/call-consent/dtmf-request/:id', async (request) => {
    return dtmfConsentStatus({ accountId: request.account.id, id: request.params.id });
  });

  /** Operator override: the operator confirms the caller consented on this call. */
  app.post('/voice/call-consent/override', async (request) => {
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const callId = v.str(request.body?.callId, { name: 'callId', max: 120, required: true });
    const consent = createOverrideConsent({
      accountId: account.id,
      extension,
      callId,
      actor: account.email,
      reason: v.str(request.body?.reason, { name: 'reason', max: 300, required: false }),
    });
    logEvent({
      actor: account.email,
      action: 'voice.call_consent_override',
      subject: extension.extension,
      detail: `call ${callId} consent ${consent.id}: ${consent.transcript}`,
      ip: request.ip,
    });
    return { consent };
  });

  /** Store a caller voice sample only after that call's consent is confirmed. */
  app.post('/voice/call-consent/:id/sample', { bodyLimit: 8 * 1024 * 1024 }, async (request) => {
    const account = request.account;
    const audio = wavFrom(request.body?.audio, 'voice sample', MAX_CALL_AUDIO_BYTES);
    const consent = storeCallSample({ accountId: account.id, id: request.params.id, buffer: audio });
    logEvent({
      actor: account.email,
      action: 'voice.call_sample',
      subject: consent.extension,
      detail: `call ${consent.callId} consent ${consent.id}`,
      ip: request.ip,
    });
    return { consent };
  });

  /** Convert a clip into the consented caller voice. */
  app.post('/voice/call-consent/:id/convert', { bodyLimit: 8 * 1024 * 1024 }, async (request, reply) => {
    const account = request.account;
    const audio = wavFrom(request.body?.audio, 'audio to convert', MAX_CALL_AUDIO_BYTES);
    const converted = await convertCallAudio({ accountId: account.id, id: request.params.id, buffer: audio });
    logEvent({
      actor: account.email,
      action: 'voice.call_converted',
      subject: request.params.id,
      ip: request.ip,
    });
    reply.type('audio/wav');
    return converted;
  });

  /** Withdraw consent and delete the audio immediately. */
  app.post('/voice/call-consent/:id/withdraw', async (request) => {
    const account = request.account;
    const result = withdrawCallConsent({ accountId: account.id, id: request.params.id });
    if (!result.removed) throw notFound('That call consent was not found');
    logEvent({ actor: account.email, action: 'voice.call_consent_withdrawn', subject: result.id, ip: request.ip });
    return result;
  });

  app.delete('/voice/call-consent/:id', async (request) => {
    const account = request.account;
    const result = withdrawCallConsent({ accountId: account.id, id: request.params.id });
    if (!result.removed) throw notFound('That call consent was not found');
    logEvent({ actor: account.email, action: 'voice.call_consent_deleted', subject: result.id, ip: request.ip });
    return result;
  });

  /** Mint a short-lived, single-use ticket for the live voice stream. */
  app.post('/voice/call-consent/:id/stream-ticket', async (request) => {
    const account = request.account;
    const result = issueCallStreamTicket({ accountId: account.id, id: request.params.id });
    logEvent({
      actor: account.email,
      action: 'voice.call_stream_ticket',
      subject: request.params.id,
      ip: request.ip,
    });
    return result;
  });

  /**
   * Mint a ticket for an account's saved or Echo-imported clone.
   *
   * SCIF is allowed here: the clone has its own stored consent record, and the
   * outgoing voice is synthesized from that reference. The caller is never
   * recorded, and no caller recording is sent to the converter.
   */
  app.post('/voice/clones/:id/stream-ticket', async (request) => {
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account).extension;
    const result = issueSavedCloneStreamTicket({
      accountId: account.id,
      id: request.params.id,
      extension,
    });
    logEvent({
      actor: account.email,
      action: 'voice.saved_clone_stream_ticket',
      subject: `clone:${request.params.id}`,
      detail: `extension ${extension}`,
      ip: request.ip,
    });
    return result;
  });

  /**
   * Live caller-voice stream: browser PCM in, Chatterbox PCM out.
   *
   * The browser records its microphone as 16 kHz mono int16 frames and sends
   * them over this socket. The bridge forwards them to the local Chatterbox
   * service's streaming endpoint, and sends converted frames back to the
   * browser's outgoing call track. The ticket is tied to one account and one
   * active consent row; the periodic check closes the socket on withdraw, hold
   * or call end even if the client forgets to close it.
   */
  const voiceStreamHandler = (socket, request) => {
    const ticket = takeCallStreamTicket(request.query?.ticket);
    if (!ticket) {
      socket.close(4401, 'invalid or expired stream ticket');
      return;
    }
    if (request.account && request.account.id !== ticket.accountId) {
      socket.close(4403, 'stream ticket is for another account');
      return;
    }

    let reference;
    let subjectId = '';
    let callIdLabel = '';
    let allowed = () => false;
    try {
      if (ticket.kind === 'clone') {
        const context = savedCloneStreamReference({
          accountId: ticket.accountId,
          id: ticket.id,
          extension: ticket.extension,
        });
        reference = context.reference;
        subjectId = `clone:${context.cloneId}`;
        callIdLabel = context.callId || '';
        allowed = () => savedCloneStreamAllowed(ticket.accountId, ticket.id, ticket.extension);
      } else {
        const context = callStreamReference({ accountId: ticket.accountId, id: ticket.id });
        reference = context.reference;
        subjectId = context.consent.id;
        callIdLabel = context.consent.callId || '';
        allowed = () => callStreamAllowed(ticket.accountId, ticket.id);
      }
    } catch (err) {
      socket.close(4403, String(err.message || 'stream is not available').slice(0, 120));
      return;
    }
    const target = chatterboxStreamTarget();
    if (!target) {
      socket.close(1011, 'Chatterbox streaming is not configured');
      return;
    }
    const actions =
      ticket.kind === 'clone'
        ? { ticket: 'voice.saved_clone_stream_ticket', started: 'voice.saved_clone_stream_started', stopped: 'voice.saved_clone_stream_stopped' }
        : { ticket: 'voice.call_stream_ticket', started: 'voice.call_stream_started', stopped: 'voice.call_stream_stopped' };

    let settled = false;
    let started = false;
    let upstream = null;
    let pendingAudio = [];
    let pendingBytes = 0;
    const streamStart = Date.now();
    let unregister = () => {};
    let checkTimer = null;
    let startTimer = null;

    const closeBoth = (code = 1000, reason = '') => {
      if (settled) return;
      settled = true;
      if (checkTimer) clearInterval(checkTimer);
      if (startTimer) clearTimeout(startTimer);
      unregister();
      try {
        socket.close(code, String(reason || '').slice(0, 120));
      } catch {
        /* already closed */
      }
      try {
        upstream?.close();
      } catch {
        /* already closed */
      }
      pendingAudio = [];
      pendingBytes = 0;
      logEvent({
        actor: request.account?.email || 'voice-stream',
        action: actions.stopped,
        subject: subjectId,
        detail: `${Date.now() - streamStart}ms${reason ? ` ${reason}` : ''}${callIdLabel ? ` call ${callIdLabel}` : ''}`,
      });
    };

    unregister = registerCallStream(subjectId, (reason) => closeBoth(4403, reason));
    socket.on('close', () => closeBoth(1000, ''));
    socket.on('error', () => closeBoth(1011, 'socket error'));
    startTimer = setTimeout(() => {
      if (!started) closeBoth(4408, 'start message timeout');
    }, 10_000);
    if (startTimer.unref) startTimer.unref();
    checkTimer = setInterval(() => {
      if (!allowed()) closeBoth(4403, 'consent or call ended');
    }, 1500);
    if (checkTimer.unref) checkTimer.unref();

    const connectUpstream = (chunkSeconds) => {
      started = true;
      if (startTimer) clearTimeout(startTimer);
      upstream = new WebSocket(target.url, { headers: target.headers || {}, handshakeTimeout: 10_000 });
      upstream.binaryType = 'nodebuffer';
      upstream.on('open', () => {
        upstream.send(
          JSON.stringify({
            type: 'start',
            reference_base64: reference.toString('base64'),
            sample_rate: 16000,
            chunk_seconds: chunkSeconds,
          })
        );
        logEvent({
          actor: request.account?.email || 'voice-stream',
          action: actions.started,
          subject: subjectId,
          detail: `call ${callIdLabel} chunk ${chunkSeconds}s`,
        });
      });
      upstream.on('message', (data, isBinary) => {
        if (settled) return;
        if (isBinary) {
          if (socket.readyState === 1) socket.send(data, { binary: true });
          return;
        }
        let message;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        if (message?.type === 'ready') {
          if (socket.readyState === 1) socket.send(JSON.stringify(message));
          for (const frame of pendingAudio) {
            if (upstream?.readyState === 1) upstream.send(frame, { binary: true });
          }
          pendingAudio = [];
          pendingBytes = 0;
          return;
        }
        if (message?.type === 'error') {
          if (socket.readyState === 1) socket.send(JSON.stringify(message));
          closeBoth(1011, String(message.message || 'voice stream failed').slice(0, 100));
          return;
        }
        if (socket.readyState === 1) socket.send(JSON.stringify(message));
      });
      upstream.on('error', (err) => {
        if (socket.readyState === 1) {
          socket.send(JSON.stringify({ type: 'error', message: `Chatterbox stream failed: ${err.message}` }));
        }
        closeBoth(1011, 'upstream error');
      });
      upstream.on('close', () => {
        if (!settled) closeBoth(1011, 'upstream closed');
      });
    };

    socket.on('message', (data, isBinary) => {
      if (settled) return;
      if (!isBinary) {
        let message;
        try {
          message = JSON.parse(String(data));
        } catch {
          return;
        }
        if (!message || typeof message !== 'object') return;
        if (message.type === 'start') {
          if (started) return;
          const seconds = Math.max(0.3, Math.min(3, Number(message.chunkSeconds) || 1));
          connectUpstream(seconds);
          return;
        }
        if (message.type === 'stop') {
          closeBoth(1000, 'client stopped');
          return;
        }
        if (message.type === 'ping') socket.send(JSON.stringify({ type: 'pong' }));
        return;
      }
      if (!started) return;
      if (upstream?.readyState === 1) {
        upstream.send(data, { binary: true });
        return;
      }
      // The upstream connection is still opening: hold a little audio so the
      // first words are not lost, but cap it so a slow connect cannot grow
      // memory without bound.
      pendingAudio.push(Buffer.from(data));
      pendingBytes += data.length;
      while (pendingBytes > 64_000 && pendingAudio.length > 1) {
        pendingBytes -= pendingAudio.shift().length;
      }
    });
  };
  app.get('/voice/call-consent/stream', { websocket: true }, voiceStreamHandler);
  app.get('/voice/clones/stream', { websocket: true }, voiceStreamHandler);

  /** Require (or stop requiring) the check before this line gets a session. */
  app.post('/voice/require', async (request) => {
    const account = request.account;
    const extension = extensionFor(request.body?.extension, account);
    const enabled = v.bool(request.body?.enabled);
    assertCanRequireVoice(extension, enabled);
    // Switching the requirement off is itself a protected act: the person doing
    // it passes the check first, and the ticket that pass issues is what this
    // accepts. Unchecking the switch alone must not get around the check.
    if (!enabled && voiceGate(extension).enforced) {
      const proved = takeVoiceTicket(request.body?.voiceTicket, {
        accountId: extension.account_id || account.id,
        extension: extension.extension,
      });
      if (!proved) throw forbidden('A passed voice check is required to switch this off');
    }
    db_.run('UPDATE extensions SET voice_auth = ?, updated_at = ? WHERE id = ?', [enabled ? 1 : 0, now(), extension.id]);
    logEvent({
      actor: account.email,
      action: enabled ? 'voice.required' : 'voice.not_required',
      subject: extension.extension,
      ip: request.ip,
    });
    const fresh = db_.get('SELECT * FROM extensions WHERE id = ?', [extension.id]);
    return { gate: voiceGate(fresh) };
  });

  /** Forget a voiceprint. Also stops the line requiring one, or it would lock. */
  app.delete('/voice', async (request) => {
    const account = request.account;
    const extension = extensionFor(request.query?.extension, account);
    const removed = deleteVoiceprint(extension.account_id || account.id, extension.extension);
    if (!removed) throw notFound('This line has no voiceprint');
    db_.run('UPDATE extensions SET voice_auth = 0, updated_at = ? WHERE id = ?', [now(), extension.id]);
    logEvent({
      actor: account.email,
      action: 'voice.forgotten',
      subject: extension.extension,
      ip: request.ip,
    });
    return { removed: true, gate: voiceGate(db_.get('SELECT * FROM extensions WHERE id = ?', [extension.id])) };
  });
}
