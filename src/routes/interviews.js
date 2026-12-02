import { timingSafeEqual } from 'node:crypto';
import { config } from '../config.js';
import { db_, newId, now } from '../db/index.js';
import { logEvent } from '../lib/audit.js';
import { HttpError, notFound } from '../lib/errors.js';

/**
 * Graded mock interviews.
 *
 * These reports used to live in Grist and be read by the Capstone dashboard:
 * the n8n Interview Grader POSTed one row per hang-up (track, prospect, phone,
 * score, verdict, per-dimension evidence, transcript) and an operator opened a
 * second console to read them. The shape is kept — the grader's payload is the
 * ingest body — but the rows are this platform's now, so the interview report
 * is a page here rather than a front door somewhere else.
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

const view = (row) => ({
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
  runId: row.run_id,
  gradedAt: row.graded_at || row.created_at,
  deleted: !!row.deleted,
});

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

    const live = items.filter((item) => !item.deleted);
    const scores = live.map((item) => item.score).filter((score) => Number.isFinite(score)).sort((a, b) => a - b);
    const median = scores.length
      ? scores.length % 2
        ? scores[(scores.length - 1) / 2]
        : Math.round((scores[scores.length / 2 - 1] + scores[scores.length / 2]) / 2)
      : null;

    return {
      items,
      summary: {
        total: live.length,
        deleted: items.length - live.length,
        hireReady: live.filter((item) => item.verdict === 'strong_hire' || item.verdict === 'hire').length,
        median,
        tracks: [...new Set(live.map((item) => item.track))].length,
        lastGradedAt: live[0]?.gradedAt || null,
      },
      ingestConfigured: !!config.interviewIngestKey,
    };
  });

  app.delete('/interviews/:id', { preHandler: [requireWrite] }, async (request) => {
    const row = db_.get('SELECT id FROM interviews WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('No interview report with that id');
    db_.run('UPDATE interviews SET deleted = 1, updated_at = ? WHERE id = ?', [now(), row.id]);
    logEvent({ actor: request.user?.email || 'operator', action: 'interviews.deleted', subject: row.id });
    return { deleted: true, id: row.id };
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
   * The n8n Interview Grader runs on its own host and has no account here, so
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
        gradedAt: String(body.gradedAt ?? body.graded_at ?? now()).slice(0, 40),
      };

      // A report with no prospect and no run id is not a graded interview: it is
      // an empty body that would become an anonymous row nobody can attribute or
      // re-grade. Refusing it keeps the page honest and stops a misconfigured
      // grader from filling it with blank records.
      if (!record.prospect && !runId) {
        throw new HttpError(422, 'blank_report', 'A report needs a prospect or a runId — a blank row is not a graded interview');
      }

      const existing = runId ? db_.get('SELECT id FROM interviews WHERE run_id = ?', [runId]) : null;
      const id = existing ? existing.id : newId('int_');
      const stamp = now();

      if (existing) {
        db_.run(
          `UPDATE interviews
              SET track = ?, prospect = ?, phone = ?, score = ?, verdict = ?, summary = ?,
                  strengths = ?, improvements = ?, dimensions = ?, transcript = ?,
                  graded_at = ?, deleted = 0, updated_at = ?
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
            record.gradedAt,
            stamp,
            id,
          ]
        );
      } else {
        db_.run(
          `INSERT INTO interviews
             (id, track, prospect, phone, score, verdict, summary, strengths, improvements,
              dimensions, transcript, run_id, graded_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
