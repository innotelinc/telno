import { existsSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { db_, newId, now } from '../db/index.js';
import { logEvent } from '../lib/audit.js';
import { HttpError, badRequest, notFound } from '../lib/errors.js';
import { aiConfigured, aiStatus } from '../lib/ai.js';
import { isCallHistoryAdmin } from '../lib/call-history.js';
import { dograhConnection } from '../lib/dograh.js';
import { setRecordingOverrideAll } from '../lib/recording-override.js';
import { overrideEvidenceSummary, recordOverrideEvidence } from '../lib/recording-evidence.js';
import { gradeInterviewRuns } from '../lib/interview-grader.js';
import { US_STATES, areaCodeState, cityFromLocation, recordingLaw } from '../lib/recording-consent.js';
import {
  interviewAudioAttachment,
  interviewEmail,
  interviewFileName,
  interviewPdf,
} from '../lib/interview-report.js';
import { sendEmail } from '../lib/channels.js';
import { proxyRecording } from '../lib/audio-proxy.js';
import { dismissRun, isRunDismissed } from '../lib/interview-dismissals.js';
import * as v from '../lib/validate.js';
import { mediaPath, readStream } from '../lib/media.js';

/**
 * Graded mock interviews.
 *
 * These reports used to live in Grist and be read by the Capstone dashboard,
 * fed by a separate grader. Grading now runs here from each call's transcript
 * (see `lib/interview-grader.js`), and the rows are this platform's own, so the
 * interview report is a page here rather than a front door somewhere else. The
 * ingest body is kept as a shape: an external system can still post one row per
 * hang-up (track, prospect, phone, score, verdict, evidence, transcript).
 *
 * `deleted` is a soft delete, because throwing away a bad grade is a mis-click
 * away and the row is the only record of the call. `run_id` identifies the
 * grading run, so a re-grade replaces its own row instead of duplicating it.
 */

const TRACK_LABELS = {
  it: 'IT Help Desk',
  devops: 'DevOps',
  sql: 'SQL',
  full_stack_developer: 'Full Stack',
};

const VERDICTS = ['strong_hire', 'hire', 'maybe', 'no_hire', 'unknown'];

/** Constant-time equality, because a token compared with `===` leaks its length. */
function sameToken(sent, expected) {
  const a = Buffer.from(String(sent || ''));
  const b = Buffer.from(String(expected || ''));
  if (!a.length || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

const slug = (value) =>
  String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);

/** The grader's verdicts arrive with hyphens, capitals or a "no hire" space. */
function normalizeVerdict(value) {
  const key = slug(value);
  if (['stronghire', 'strong_hire', 'strong', 'excellent'].includes(key)) return 'strong_hire';
  if (['hire', 'pass', 'recommended', 'yes'].includes(key)) return 'hire';
  if (['maybe', 'borderline', 'mixed', 'review'].includes(key)) return 'maybe';
  if (['nohire', 'no_hire', 'no', 'reject', 'fail', 'not_recommended'].includes(key)) return 'no_hire';
  return 'unknown';
}

const stringList = (value, max = 12, length = 400) => {
  if (!Array.isArray(value)) return [];
  return value
    .map((item) => String(item ?? '').trim().slice(0, length))
    .filter(Boolean)
    .slice(0, max);
};

const dimensionList = (value) => {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, 20)
    .map((entry) => {
      const dim = typeof entry === 'string' ? { name: entry } : entry || {};
      const score = Number(dim.score);
      return {
        name: String(dim.name ?? dim.key ?? '').trim().slice(0, 80),
        score: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null,
        evidence: String(dim.evidence ?? '').trim().slice(0, 600),
      };
    })
    .filter((dim) => dim.name);
};

const jsonArray = (value) => {
  try {
    const parsed = JSON.parse(value || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const label = (track) =>
  TRACK_LABELS[track] ||
  String(track || 'general')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

const view = (row) => {
  const law = recordingLaw(row.consent_state);
  // The area code is where the caller's number says they are, not where they
  // said they were; the report shows it so the notice can be checked against it.
  const caller = areaCodeState(row.phone);
  return {
    id: row.id,
    track: row.track,
    trackLabel: label(row.track),
    prospect: row.prospect,
    phone: row.phone,
    score: row.score,
    verdict: row.verdict,
    summary: row.summary,
    strengths: jsonArray(row.strengths),
    improvements: jsonArray(row.improvements),
    dimensions: jsonArray(row.dimensions),
    transcript: row.transcript,
    // A report written from a recording says so, and names the notice that was
    // played. The link is what lets an operator hear the call the score is
    // about instead of trusting the transcript alone.
    recordingUrl: row.recording_url || '',
    // The player's own source: the same audio, fetched through this platform.
    // Dograh's public link answers a browser with its sign-in page, which is
    // what a player reports as "no supported sources".
    playbackUrl: /^https?:\/\//i.test(row.recording_url || '') ? `/api/interviews/${row.id}/recording` : '',
    // The words that were actually played, from the call's own transcript.
    disclaimer: row.disclaimer || '',
    // What the caller said when the interviewer asked where they are, which
    // is what the notice should follow; the area code below is only a hint.
    callerLocation: row.caller_location || '',
    // The city, when the answer named one, so the list row can say Austin, TX
    // rather than only the state; an answer naming no city stays blank.
    callerCity: cityFromLocation(row.caller_location),
    confirmedState: row.confirmed_state || '',
    confirmedStateName: row.confirmed_state ? recordingLaw(row.confirmed_state).name : '',
    confirmedStateConsent: row.confirmed_state ? recordingLaw(row.confirmed_state).consent : '',
    callerState: caller.known ? caller.state : '',
    callerStateName: caller.name || '',
    callerStateConsent: caller.consent,
    recording: row.recording_url
      ? {
          url: row.recording_url,
          state: row.consent_state || '',
          stateName: law.name,
          consent: law.consent,
        }
      : null,
    // The recording was kept because of a refusal override, and this report
    // names which decision did it and who moved it. It is null for a call the
    // ordinary consent rule governed.
    override: row.override_applied
      ? {
          scope: row.override_scope || 'all',
          actor: row.override_actor || '',
          at: row.override_at || '',
        }
      : null,
    runId: row.run_id,
    gradedAt: row.graded_at || row.created_at,
    deleted: !!row.deleted,
    archived: !!row.archived,
  };
};

export default async function interviewsRoutes(app) {
  const requireWrite = app.requireRole('owner', 'operator');

  app.get('/interviews', async (request) => {
    await app.authenticateAny(request, 'registry:read');
    const track = slug(request.query?.track);
    const verdict = normalizeVerdict(request.query?.verdict);
    const filteredVerdict = request.query?.verdict ? verdict : '';
    const needle = String(request.query?.q || '').trim().toLowerCase();

    const rows = db_.all(
      'SELECT * FROM interviews ORDER BY COALESCE(graded_at, created_at) DESC LIMIT 500'
    );

    const items = rows
      .filter((row) => (track ? row.track === track : true))
      .filter((row) => (filteredVerdict ? row.verdict === filteredVerdict : true))
      .filter((row) =>
        needle
          ? `${row.prospect} ${row.phone} ${row.track} ${row.summary}`.toLowerCase().includes(needle)
          : true
      )
      .map(view);

    const live = items.filter((item) => !item.deleted && !item.archived);
    const scores = live.map((item) => item.score).filter((score) => Number.isFinite(score)).sort((a, b) => a - b);
    const median = scores.length
      ? scores.length % 2
        ? scores[(scores.length - 1) / 2]
        : Math.round((scores[scores.length / 2 - 1] + scores[scores.length / 2]) / 2)
      : null;

    return {
      items,
      summary: {
        total: items.filter((item) => !item.deleted).length,
        active: live.length,
        deleted: items.filter((item) => item.deleted).length,
        archived: items.filter((item) => item.archived && !item.deleted).length,
        hireReady: live.filter((item) => item.verdict === 'strong_hire' || item.verdict === 'hire').length,
        median,
        tracks: [...new Set(live.map((item) => item.track))].length,
        lastGradedAt: live[0]?.gradedAt || null,
      },
      ingestConfigured: !!config.interviewIngestKey,
      // What the page needs to say when a call produced no report: whether the
      // grader has a model and a Dograh to read. A silent empty list is the
      // failure this replaces.
      grading: {
        configured: aiConfigured() && dograhConnection().configured,
        ...aiStatus(),
        dograhConfigured: dograhConnection().configured,
      },
    };
  });

  /**
   * The switch that keeps recording after a refusal, for every call.
   *
   * Off by default and admin-only, because it is the setting that can make a
   * recording unlawful in an all-party state. The audit entry names the operator
   * so a later question about one call has an answer that predates the call.
   */
  app.post('/interviews/recording-override', async (request) => {
    await app.authenticateAny(request, 'registry:read');
    if (!isCallHistoryAdmin(request.account)) {
      throw new HttpError(
        403,
        'override_forbidden',
        'Only the call-history administrators may change the recording override'
      );
    }
    const enabled = request.body?.enabled === true;
    const actor = request.account?.email || 'admin';
    const override = setRecordingOverrideAll(enabled, actor);
    logEvent({
      actor,
      action: enabled ? 'interviews.recording_override_on' : 'interviews.recording_override_off',
      subject: 'all calls',
      detail: enabled
        ? 'every agent set to end the call after a refusal now keeps recording'
        : 'refusals end the call again',
    });
    // The switch is a decision about recordings, so the ledger keeps it beside
    // the reports it affects. Without a Continuum the switch still moves; the
    // operator is told the evidence was not written.
    const written = await recordOverrideEvidence({
      subject: 'recording-override:all',
      actor,
      summary: enabled
        ? overrideEvidenceSummary({ scope: 'all', actor, at: override.at })
        : `${actor} turned the platform-wide recording override off at ${override.at || 'now'}; a refusal ends the call again.`,
    });
    return { override, evidenced: written.evidenced, evidenceNote: written.note };
  });

  /**
   * The recording, played through this platform.
   *
   * The stored link points at the Dograh host, whose edge asks for a second
   * sign-in, so a browser's player refused it. Reading the file here and
   * sending the bytes makes the audio play with the session the caller already
   * has; the report still keeps the original link.
   */
  app.get('/interviews/:id/recording', async (request, reply) => {
    await app.authenticate(request);
    const row = db_.get('SELECT id, recording_url FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    return proxyRecording(reply, row.recording_url);
  });

  /**
   * The report as a document.
   *
   * A hiring manager outside the console still needs the report, and a browser
   * can print the PDF it opens here. Serving it from the row, rather than from a
   * stored file, means the document always matches the grade on screen.
   */
  app.get('/interviews/:id/report.pdf', async (request, reply) => {
    await app.authenticate(request);
    const row = db_.get('SELECT * FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    return reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `inline; filename="${interviewFileName(row)}"`)
      .header('cache-control', 'private, max-age=0')
      .send(interviewPdf(row));
  });

  /**
   * The recording this report was graded from, when the platform holds the file
   * itself (a seeded review, or audio an operator attached to the report). The
   * file is named after the row, so the console can play it on the same origin
   * as the page: a cross-origin link on a cookie session is a player that says
   * "failed to load" instead of the call.
   */
  app.get('/interviews/:id/audio', async (request, reply) => {
    await app.authenticate(request);
    const row = db_.get('SELECT id FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    const file = `interview_${row.id}.wav`;
    if (!existsSync(mediaPath(file))) throw notFound('This report has no audio on this platform');
    return reply
      .header('content-type', 'audio/wav')
      .header('accept-ranges', 'bytes')
      .header('cache-control', 'private, max-age=0')
      .send(readStream(file));
  });

  /**
   * Email the same PDF. Delivery goes through the platform's one mail path
   * (`sendEmail`), so the provider is whichever the deployment already uses for
   * invoices and verification codes. An unconfigured mail key is answered, not
   * swallowed: the operator sees why the report did not go out.
   */
  app.post('/interviews/:id/email', { preHandler: [requireWrite] }, async (request) => {
    const row = db_.get('SELECT * FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    const to = v.email(request.body?.to, { name: 'to' });
    const note = String(request.body?.note ?? '').trim().slice(0, 2000);
    const message = interviewEmail(row, note);
    // The recording rides along when the provider can take it; a text-chat
    // session or an unreachable file simply sends the PDF alone.
    const audio = await interviewAudioAttachment(row);
    const delivery = await sendEmail({
      to,
      subject: message.subject,
      text: message.text,
      html: message.html,
      attachments: [
        {
          filename: interviewFileName(row),
          contentType: 'application/pdf',
          content: interviewPdf(row),
        },
        ...(audio
          ? [{ filename: audio.filename, contentType: audio.contentType, content: audio.content }]
          : []),
      ],
    });
    logEvent({
      actor: request.account?.email || request.user?.email || 'operator',
      action: 'interviews.emailed',
      subject: row.prospect || row.id,
      // The recipient, report and provider message id are what make a later
      // "did it arrive?" answerable from the audit trail alone.
      detail: [
        to,
        `report ${row.id}`,
        delivery.delivered ? `sent via ${delivery.provider}` : `failed: ${delivery.error}`,
        audio ? `audio ${Math.round(audio.bytes / 1024)} KB` : '',
        delivery.id ? `message ${delivery.id}` : '',
      ]
        .filter(Boolean)
        .join(' · '),
    });
    return {
      sent: delivery.delivered,
      provider: delivery.provider,
      error: delivery.error || null,
      to,
      audio: !!audio,
    };
  });

  /**
   * Permanently remove selected reports.
   *
   * The single-report delete is a soft delete on purpose: a report is the only
   * record of the call it grades. This route is the deliberate exception, and
   * the console asks for confirmation before calling it.
   */
  app.post('/interviews/bulk-delete', { preHandler: [requireWrite] }, async (request) => {
    const ids = Array.isArray(request.body?.ids)
      ? [...new Set(request.body.ids.map((id) => String(id)).filter(Boolean))]
      : [];
    if (!ids.length) throw badRequest('Select at least one interview report');
    if (ids.length > 100) throw badRequest('Select at most 100 reports at a time');
    const rows = db_.all(
      `SELECT id, prospect, run_id FROM interviews WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    if (!rows.length) throw notFound('None of those interview reports exist');
    const actor = request.user?.email || 'operator';
    db_.run(`DELETE FROM interviews WHERE id IN (${ids.map(() => '?').join(',')})`, ids);
    // Removing the row is not enough: the run it was graded from is still in
    // Dograh, and the next sweep would write the report again. The tombstone is
    // what makes this deletion stick.
    let dismissed = 0;
    for (const row of rows) {
      if (dismissRun(row.run_id, { reportId: row.id, actor })) dismissed += 1;
    }
    logEvent({
      actor,
      action: 'interviews.permanently_deleted',
      subject: `${rows.length} report(s)`,
      detail: `${rows.map((row) => row.prospect || row.id).join(', ').slice(0, 460)}${
        dismissed ? ` · ${dismissed} run(s) will not be graded again` : ''
      }`,
    });
    return {
      ok: true,
      deleted: rows.length,
      ids: rows.map((row) => row.id),
      dismissedRuns: dismissed,
    };
  });

  app.delete('/interviews/:id', { preHandler: [requireWrite] }, async (request) => {
    const row = db_.get('SELECT id FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    db_.run('UPDATE interviews SET deleted = 1, updated_at = ? WHERE id = ?', [now(), row.id]);
    logEvent({ actor: request.user?.email || 'operator', action: 'interviews.deleted', subject: row.id });
    return { deleted: true, id: row.id };
  });

  /**
   * Grade now, rather than waiting for the sweep.
   *
   * This is the button that answers "I just called and nothing appeared": it
   * reads the newest runs of every active interview agent, grades the ones with
   * a transcript, and reports what it found even when that is nothing.
   */
  app.post('/interviews/grade', { preHandler: [requireWrite] }, async (request) => {
    const limit = Math.max(1, Math.min(25, Number(request.body?.limit) || 10));
    const result = await gradeInterviewRuns({ limit });
    logEvent({
      actor: request.user?.email || 'operator',
      action: 'interviews.grade_now',
      subject: `${result.graded} graded`,
      detail: result.error || (result.errors || []).slice(0, 3).join('; '),
    });
    return result;
  });

  /** File a finished report away, or bring it back to the working list. */
  app.post('/interviews/:id/archive', { preHandler: [requireWrite] }, async (request) => {
    const row = db_.get('SELECT * FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    const archived = request.body?.archived !== false;
    db_.run('UPDATE interviews SET archived = ?, updated_at = ? WHERE id = ?', [archived ? 1 : 0, now(), row.id]);
    logEvent({
      actor: request.user?.email || 'operator',
      action: archived ? 'interviews.archived' : 'interviews.unarchived',
      subject: row.id,
    });
    return { report: view(db_.get('SELECT * FROM interviews WHERE id = ?', [row.id])) };
  });

  app.post('/interviews/:id/restore', { preHandler: [requireWrite] }, async (request) => {
    const row = db_.get('SELECT * FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    db_.run('UPDATE interviews SET deleted = 0, updated_at = ? WHERE id = ?', [now(), row.id]);
    logEvent({ actor: request.user?.email || 'operator', action: 'interviews.restored', subject: row.id });
    return { report: view(db_.get('SELECT * FROM interviews WHERE id = ?', [row.id])) };
  });

  /**
   * The grader's door: no session, a shared key.
   *
   * An external grader runs on its own host and has no account here, so
   * `INTERVIEW_INGEST_KEY` is the credential — sent as `x-interview-key` and
   * compared in constant time. With no key configured the endpoint refuses
   * rather than accepting anonymous writes of a candidate's transcript; a
   * signed-in operator can still post one by hand.
   */
  app.post(
    '/public/interviews/reports',
    { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } },
    async (request, reply) => {
      const expected = config.interviewIngestKey;
      const keyed = expected && sameToken(request.headers['x-interview-key'], expected);
      if (!keyed) {
        if (!expected) {
          throw new HttpError(
            503,
            'not_configured',
            'Interview ingest is not configured: set INTERVIEW_INGEST_KEY on the container'
          );
        }
        try {
          await app.authenticateAny(request, 'registry:write');
        } catch {
          throw new HttpError(401, 'unauthorized', 'A valid x-interview-key or staff session is required');
        }
      }

      const body = request.body && typeof request.body === 'object' ? request.body : {};
      const runId = String(body.runId ?? body.run_id ?? '').trim().slice(0, 120);
      const rawScore = body.score;
      // Only an http(s) link is a link a browser can play; anything else is
      // dropped rather than stored and rendered as a broken player.
      const rawRecording = String(body.recordingUrl ?? body.recording_url ?? '').trim().slice(0, 2000);
      const recordingUrl = /^https?:\/\//i.test(rawRecording) ? rawRecording : '';
      const rawState = String(body.consentState ?? body.consent_state ?? '').trim().toUpperCase();
      const consentState = US_STATES.some((state) => state.code === rawState) ? rawState : '';
      const rawConfirmed = String(body.confirmedState ?? body.confirmed_state ?? '').trim().toUpperCase();
      const confirmedState = US_STATES.some((state) => state.code === rawConfirmed) ? rawConfirmed : '';

      const record = {
        track: slug(body.track || body.trackLabel || body.track_label || 'general') || 'general',
        prospect: String(body.prospect ?? body.candidate ?? body.name ?? '').trim().slice(0, 120),
        phone: String(body.phone ?? body.callerNumber ?? body.caller_number ?? '').trim().slice(0, 40),
        score:
          rawScore === null || rawScore === undefined || rawScore === ''
            ? null
            : Number.isFinite(Number(rawScore))
              ? Math.max(0, Math.min(100, Math.round(Number(rawScore))))
              : null,
        verdict: normalizeVerdict(body.verdict),
        summary: String(body.summary ?? body.overview ?? '').trim().slice(0, 2000),
        strengths: JSON.stringify(stringList(body.strengths)),
        improvements: JSON.stringify(stringList(body.improvements ?? body.concerns ?? body.improvementAreas)),
        dimensions: JSON.stringify(dimensionList(body.dimensions)),
        transcript: String(body.transcript ?? '').slice(0, 60000),
        recordingUrl,
        consentState,
        disclaimer: String(body.disclaimer ?? '').trim().slice(0, 600),
        callerLocation: String(body.callerLocation ?? body.caller_location ?? '').trim().slice(0, 200),
        confirmedState,
        gradedAt: String(body.gradedAt ?? body.graded_at ?? now()).slice(0, 40),
      };

      // A report with no prospect and no run id is not a graded interview: it is
      // an empty body that would become an anonymous row nobody can attribute or
      // re-grade. Refusing it keeps the page honest and stops a misconfigured
      // grader from filling it with blank records.
      if (!record.prospect && !runId) {
        throw new HttpError(422, 'blank_report', 'A report needs a prospect or a runId — a blank row is not a graded interview');
      }

      // A run whose report was deleted on purpose stays deleted. A grader that
      // posts it again is told so, instead of quietly re-creating the row.
      if (runId && isRunDismissed(runId)) {
        throw new HttpError(
          410,
          'report_deleted',
          'This run\'s report was deleted on purpose; a re-grade will not restore it'
        );
      }

      const existing = runId ? db_.get('SELECT id FROM interviews WHERE run_id = ?', [runId]) : null;
      const id = existing ? existing.id : newId('int_');
      const stamp = now();

      if (existing) {
        db_.run(
          `UPDATE interviews
              SET track = ?, prospect = ?, phone = ?, score = ?, verdict = ?, summary = ?,
                  strengths = ?, improvements = ?, dimensions = ?, transcript = ?,
                  recording_url = ?, consent_state = ?, disclaimer = ?,
                  caller_location = ?, confirmed_state = ?,
                  graded_at = ?, updated_at = ?
            WHERE id = ?`,
          [
            record.track,
            record.prospect,
            record.phone,
            record.score,
            record.verdict,
            record.summary,
            record.strengths,
            record.improvements,
            record.dimensions,
            record.transcript,
            record.recordingUrl,
            record.consentState,
            record.disclaimer,
            record.callerLocation,
            record.confirmedState,
            record.gradedAt,
            stamp,
            id,
          ]
        );
      } else {
        db_.run(
          `INSERT INTO interviews
             (id, track, prospect, phone, score, verdict, summary, strengths, improvements,
              dimensions, transcript, recording_url, consent_state, disclaimer,
              caller_location, confirmed_state,
              run_id, graded_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            id,
            record.track,
            record.prospect,
            record.phone,
            record.score,
            record.verdict,
            record.summary,
            record.strengths,
            record.improvements,
            record.dimensions,
            record.transcript,
            record.recordingUrl,
            record.consentState,
            record.disclaimer,
            record.callerLocation,
            record.confirmedState,
            runId,
            record.gradedAt,
            stamp,
            stamp,
          ]
        );
      }

      logEvent({
        actor: 'grader',
        action: existing ? 'interviews.regraded' : 'interviews.graded',
        subject: record.prospect || record.phone || id,
        detail: record.verdict,
      });

      return reply
        .code(existing ? 200 : 201)
        .send({ report: view(db_.get('SELECT * FROM interviews WHERE id = ?', [id])), replaced: !!existing });
    }
  );
}
