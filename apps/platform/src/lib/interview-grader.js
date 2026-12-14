/**
 * Grading, inside the platform.
 *
 * A completed mock interview lives in Dograh as a workflow run. The transcript
 * is the record; the report is a judgement about it. Grading used to be an n8n
 * workflow on another host that POSTed a finished report into
 * `/api/public/interviews/reports`, which meant a call that ended early — or a
 * workflow that quietly stopped running — produced nothing at all. This module
 * reads the switch's own record instead: every run of an active interview
 * agent, finished or not, with a transcript, is graded here and stored as a
 * report.
 *
 * Two rules make that honest:
 *
 *  - A call is graded only if there is a transcript with real answers in it. A
 *    hang-up at the greeting is not an interview, and a score for it would be
 *    noise on the page.
 *  - A run is graded once. `run_id` is unique, so a sweep that overlaps a
 *    manual grade replaces the row instead of duplicating the report.
 *
 * The ingest endpoint stays: an external grader can still post, and its report
 * replaces this one for the same run id.
 */
import { config } from '../config.js';
import { db_, newId, now } from '../db/index.js';
import { logEvent } from './audit.js';
import { aiConfigured, aiStatus, chatJson } from './ai.js';
import { dograhConnection, workflowRun, workflowRuns, workflowTextChatSession } from './dograh.js';
import { locationFromTranscript, noticeFromTranscript } from './recording-consent.js';
import { overrideEvidenceSummary, recordOverrideEvidence } from './recording-evidence.js';
import { isRunDismissed } from './interview-dismissals.js';

const RUN_PREFIX = 'dograh-run-';
const TRANSCRIPT_LIMIT = 48000;
const MAX_GRADES_PER_SWEEP = 5;
// A greeting and one answer is not an interview; grading it would put a number
// on the page that means nothing.
const MIN_TRANSCRIPT_CHARS = 120;

const TRACK_LABELS = {
  it: 'IT Help Desk',
  devops: 'DevOps',
  sql: 'SQL',
  full_stack_developer: 'Full Stack',
};

const trackLabel = (track) =>
  TRACK_LABELS[track] ||
  String(track || 'general')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());

function normalizeVerdict(value) {
  const key = String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (['strong_hire', 'strong', 'excellent'].includes(key)) return 'strong_hire';
  if (['hire', 'pass', 'recommended', 'yes'].includes(key)) return 'hire';
  if (['maybe', 'borderline', 'mixed', 'review'].includes(key)) return 'maybe';
  if (['no_hire', 'no', 'reject', 'fail', 'not_recommended'].includes(key)) return 'no_hire';
  return 'unknown';
}

const list = (value, max = 10, length = 300) =>
  (Array.isArray(value) ? value : [])
    .map((item) => String(item ?? '').trim().slice(0, length))
    .filter(Boolean)
    .slice(0, max);

const clampScore = (value) => {
  const score = Number(value);
  return Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null;
};

/** A caller ID, in the form the reports list shows. */
function callerNumber(run, detail) {
  const contexts = [detail?.initial_context, run?.initial_context, detail?.gathered_context, run?.gathered_context];
  for (const context of contexts) {
    if (!context || typeof context !== 'object') continue;
    for (const key of ['caller_number', 'callerNumber', 'from_number', 'from', 'phone', 'caller']) {
      const value = context[key];
      if (value && String(value).trim()) return String(value).trim().slice(0, 40);
    }
  }
  return '';
}

/** Digits only, last ten: the same number however a carrier wrote it. */
const digits = (value) => String(value || '').replace(/\D/g, '').slice(-10);

/**
 * The transcript the switch already holds for the run.
 *
 * Dograh stores the conversation in the run's own log as one entry per turn,
 * which is the reliable copy: the public download link sits behind the same
 * sign-in as the console, so fetching it from here returns the login page
 * rather than the call. Building the transcript from the log keeps grading
 * inside the platform's own credentials.
 */
function transcriptFromRun(detail) {
  const conversation = detail?.logs?.conversation;
  if (!Array.isArray(conversation)) return '';
  return conversation
    .filter((turn) => turn && typeof turn.content === 'string' && turn.content.trim())
    .map((turn) => `${turn.role === 'assistant' ? 'Interviewer' : 'Candidate'}: ${turn.content.trim()}`)
    .join('\n')
    .slice(0, TRANSCRIPT_LIMIT);
}

/**
 * A typed run's transcript, from the text session Dograh keeps for it.
 *
 * Same shape as the call log: one line per turn, named by who said it, so the
 * grader cannot tell — and does not need to — whether the words arrived as
 * audio or as text.
 */
function transcriptFromTextSession(session) {
  const turns = session?.session_data?.turns;
  if (!Array.isArray(turns)) return '';
  const lines = [];
  for (const turn of turns) {
    const user = turn?.user_message?.text;
    const assistant = turn?.assistant_message?.text;
    if (typeof user === 'string' && user.trim()) lines.push(`Candidate: ${user.trim()}`);
    if (typeof assistant === 'string' && assistant.trim()) lines.push(`Interviewer: ${assistant.trim()}`);
  }
  return lines.join('\n').slice(0, TRANSCRIPT_LIMIT);
}

async function fetchTranscript(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return '';
    // A sign-in page is not a transcript. Anything served as HTML means the
    // request was answered by the edge, not by the artifact.
    const type = String(response.headers.get('content-type') || '').toLowerCase();
    if (type.includes('html')) return '';
    const text = await response.text();
    if (/^\s*<(?:!doctype|html)/i.test(text)) return '';
    return text.slice(0, TRANSCRIPT_LIMIT);
  } catch {
    return '';
  }
}

/**
 * One transcript, one judgement.
 *
 * The prompt asks for the same shape the ingest endpoint accepts, so a report
 * graded here and a report posted by an external grader are one kind of row.
 * It is told the call may be incomplete: a short interview still gets marked,
 * rather than being skipped until it is long enough to look complete.
 */
async function gradeTranscript({ transcript, agent, phone }) {
  const role = String(agent.role || trackLabel(agent.track)).trim();
  const focus = Array.isArray(agent.focus_areas) ? agent.focus_areas : [];

  const result = await chatJson({
    temperature: 0.2,
    maxTokens: 1400,
    messages: [
      {
        role: 'system',
        content: [
          'You grade a recorded mock interview transcript for a hiring report.',
          'Return one JSON object and nothing else, with these keys:',
          '{"candidateName": string, "score": 0-100, "verdict": "strong_hire"|"hire"|"maybe"|"no_hire",',
          ' "summary": string (max 900 chars), "strengths": string[], "improvements": string[],',
          ' "dimensions": [{"name": string, "score": 0-100, "evidence": string}]}',
          '',
          'Rules:',
          '- Grade the answers given, not the ones the candidate might have given.',
          '- The call may have ended early. Grade what is there and say so in the summary;',
          '  never invent answers that are not in the transcript.',
          '- candidateName is the name the candidate states. If they never say it, use "".',
          '- Use 4 to 6 dimensions that fit the role, each with a short quote as evidence.',
          '- A score below 50 means the answers did not meet the bar; say why concretely.',
        ].join('\n'),
      },
      {
        role: 'user',
        content: [
          `Role: ${role}`,
          focus.length ? `Focus areas: ${focus.filter(Boolean).join(', ')}` : '',
          phone ? `Caller ID: ${phone}` : '',
          '',
          'Transcript:',
          transcript,
        ]
          .filter(Boolean)
          .join('\n'),
      },
    ],
  });

  if (!result.ok) return { ok: false, error: result.error };
  const grade = result.value || {};

  return {
    ok: true,
    grade: {
      candidateName: String(grade.candidateName ?? '').trim().slice(0, 120),
      score: clampScore(grade.score),
      verdict: normalizeVerdict(grade.verdict),
      summary: String(grade.summary ?? '').trim().slice(0, 2000),
      strengths: list(grade.strengths),
      improvements: list(grade.improvements),
      dimensions: (Array.isArray(grade.dimensions) ? grade.dimensions : [])
        .slice(0, 8)
        .map((dim) => ({
          name: String(dim?.name ?? '').trim().slice(0, 80),
          score: clampScore(dim?.score),
          evidence: String(dim?.evidence ?? '').trim().slice(0, 600),
        }))
        .filter((dim) => dim.name || dim.evidence),
    },
  };
}

function storeReport({ agent, run, grade, transcript, phone, recordingUrl }) {
  const runId = `${RUN_PREFIX}${run.id}`;
  const prospect = grade.candidateName || (phone ? `Caller ${phone}` : `Call ${run.id}`);
  // The caller's own answer about where they are, which is what the recording
  // rule follows; saying it came from the call keeps the report honest when
  // the transcript contains no answer at all.
  const location = locationFromTranscript(transcript);
  const existing = db_.get('SELECT id FROM interviews WHERE run_id = ?', [runId]);
  const id = existing ? existing.id : newId('int_');
  const stamp = now();
  // The override the workflow was synced with. It is only meaningful beside a
  // recording, and only when the call was actually recorded: a report that
  // names an override it has no audio for would overstate what was kept.
  const override = recordingUrl && agent.override_applied
    ? {
        applied: true,
        scope: agent.override_scope || 'all',
        actor: agent.override_actor || '',
        at: agent.override_at || '',
      }
    : { applied: false, scope: '', actor: '', at: '' };
  // The columns both statements write, in their order. run_id and the stamps
  // are added by each statement below, because an update keeps the run_id it
  // already has.
  const written = [
    agent.track || 'general',
    prospect,
    phone,
    grade.score,
    grade.verdict,
    grade.summary || '',
    JSON.stringify(grade.strengths),
    JSON.stringify(grade.improvements),
    JSON.stringify(grade.dimensions),
    transcript,
    recordingUrl || '',
    // The state is only meaningful beside a recording: it is which notice the
    // caller heard, not an attribute of the grade.
    recordingUrl ? String(agent.consent_state || '').toUpperCase() : '',
    // The exact wording from the transcript, not today's agent setting.
    noticeFromTranscript(transcript),
    location.location,
    location.state,
    override.applied ? 1 : 0,
    override.scope,
    override.actor,
    override.at,
  ];

  if (existing) {
    db_.run(
      `UPDATE interviews
          SET track = ?, prospect = ?, phone = ?, score = ?, verdict = ?, summary = ?,
              strengths = ?, improvements = ?, dimensions = ?, transcript = ?,
              recording_url = ?, consent_state = ?, disclaimer = ?,
              caller_location = ?, confirmed_state = ?,
              override_applied = ?, override_scope = ?, override_actor = ?, override_at = ?,
              graded_at = ?, updated_at = ?
        WHERE id = ?`,
      [...written, stamp, stamp, id],
    );
    return { id, replaced: true, override, prospect };
  }

  db_.run(
    `INSERT INTO interviews
       (id, track, prospect, phone, score, verdict, summary, strengths, improvements,
        dimensions, transcript, recording_url, consent_state, disclaimer,
        caller_location, confirmed_state,
        override_applied, override_scope, override_actor, override_at,
        run_id, graded_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, ...written, runId, stamp, stamp, stamp],
  );
  return { id, replaced: false, override, prospect };
}

/**
 * Save a grade and evidence the override it was recorded under.
 *
 * The report is the fact; the ledger entry is the copy that outlives the
 * switch. The two are one call so a sweep cannot save the report and forget
 * the evidence, and so the test that proves the pair can exercise the same
 * path the sweep uses rather than a copy of it. A ledger that is down does
 * not lose the report: the caller is told the entry was not written.
 */
export async function storeGradedReport(input) {
  const saved = storeReport(input);
  if (!saved.override?.applied) return { ...saved, evidenced: false, evidenceNote: '' };
  const written = await recordOverrideEvidence({
    subject: `interview:${saved.id}`,
    actor: saved.override.actor || 'platform',
    summary: overrideEvidenceSummary({
      ...saved.override,
      call: `${saved.prospect || 'an unnamed prospect'} (${RUN_PREFIX}${input.run.id})`,
    }),
  });
  return {
    ...saved,
    evidenced: written.evidenced,
    evidenceNote: written.note,
    evidence: written.entry,
  };
}

/**
 * Grade every interview run that does not have a report yet.
 *
 * The sweep is deliberately small: it reads the newest runs per agent and stops
 * after a handful of grades, so a backlog is worked through over a few minutes
 * instead of a burst of model calls at boot. `limit` is what a manual "Grade
 * now" raises.
 */
export async function gradeInterviewRuns({ limit = MAX_GRADES_PER_SWEEP } = {}) {
  if (!aiConfigured()) {
    return { ok: false, error: 'ai_not_configured', graded: 0, skipped: 0, refused: 0, gradedRunIds: [], errors: [] };
  }
  if (!dograhConnection().configured) {
    return { ok: false, error: 'dograh_not_configured', graded: 0, skipped: 0, refused: 0, gradedRunIds: [], errors: [] };
  }

  const agents = db_.all(
    "SELECT * FROM interview_agents WHERE status = 'active' AND COALESCE(dograh_workflow_id, 0) <> 0",
  );
  let graded = 0;
  let skipped = 0;
  let refused = 0;
  let probes = 0;
  let evidenced = 0;
  const gradedRunIds = [];
  const errors = [];

  for (const agent of agents) {
    if (graded >= limit) break;
    let runs = [];
    try {
      runs = await workflowRuns(agent.dograh_workflow_id, { limit: 25 });
    } catch (error) {
      errors.push(`${agent.name || agent.id}: ${error.message}`);
      continue;
    }

    for (const run of runs) {
      if (graded >= limit) break;
      const runId = `${RUN_PREFIX}${run.id}`;
      // A report somebody deleted on purpose must stay gone. Without this the
      // sweep read the same run, found no row for it and wrote the report again
      // on the next pass — the interviews that kept coming back.
      if (isRunDismissed(runId)) continue;
      if (db_.get('SELECT id FROM interviews WHERE run_id = ?', [runId])) continue;

      let detail;
      try {
        detail = await workflowRun(agent.dograh_workflow_id, run.id);
      } catch (error) {
        errors.push(`${runId}: ${error.message}`);
        continue;
      }

      // The audio probe calls this line on a schedule and says one line; its run
      // is a health check, not an interview. Grading it would manufacture a
      // no_hire on the page every day the probe ran.
      const probeNumber = digits(config.voiceProbe?.number);
      if (probeNumber && digits(callerNumber(run, detail)) === probeNumber) {
        probes += 1;
        continue;
      }

      // A caller who declined the recording never reached the interviewer: the
      // start node's consent gate went straight to the close node. That is a
      // completed call, but it is not a failed interview, and a score for it
      // would read as one. The call itself still appears beside the agent.
      const visited = detail?.gathered_context?.nodes_visited;
      // "Start and Close and nothing else" is the declined call. A run that logs
      // only "Start" is not one: a completed interview whose log names just the
      // first node was counted as a refusal and never graded, which is how real
      // interviews disappeared from the page. The Close node is what says the
      // call ended at the gate, so it has to be in the list.
      if (
        Array.isArray(visited) &&
        visited.length > 1 &&
        visited.every((node) => /^(start|close)$/i.test(String(node))) &&
        visited.some((node) => /^close$/i.test(String(node)))
      ) {
        refused += 1;
        continue;
      }

      const url = detail?.transcript_public_url || detail?.transcript_url;
      // The run's own conversation first; the download link is only a fallback
      // for a run whose log holds no turns.
      let transcript = transcriptFromRun(detail);
      const fromLog = !!transcript;
      // A typed run has no call log: its turns live in the text session.
      if (!transcript && String(run.mode || detail?.mode || '').toLowerCase() === 'textchat') {
        try {
          transcript = transcriptFromTextSession(
            await workflowTextChatSession(agent.dograh_workflow_id, run.id),
          );
        } catch (error) {
          errors.push(`${runId}: text transcript: ${error.message}`);
        }
      }
      if (!transcript && url) transcript = await fetchTranscript(url);
      // A run whose log holds only the interviewer's own lines is a call that
      // never got an answer. Marking it no_hire would read as a candidate who
      // failed, so it is a gap like an empty transcript, not a report.
      const candidateSpoke = !fromLog || /^Candidate: /m.test(transcript);
      if (!candidateSpoke || transcript.trim().length < MIN_TRANSCRIPT_CHARS) {
        // Audio-only runs exist; there is nothing to judge, and inventing a
        // report from an empty transcript would be worse than a gap.
        skipped += 1;
        continue;
      }

      const phone = callerNumber(run, detail);
      const result = await gradeTranscript({ transcript, agent, phone });
      if (!result.ok) {
        errors.push(`${runId}: ${result.error}`);
        continue;
      }

      // The storage key is what proves a recording exists: Dograh mints a
      // public URL for every run, including one with no audio, so hosting that
      // URL on the report would be a player for a file that is not there. Only
      // a run that stored a key gets the playable link.
      const recordingUrl = detail?.recording_url ? detail.recording_public_url || '' : '';
      const saved = await storeGradedReport({
        agent,
        run,
        grade: result.grade,
        transcript,
        phone,
        recordingUrl,
      });
      graded += 1;
      gradedRunIds.push(runId);
      if (saved.evidenced) evidenced += 1;
      logEvent({
        actor: 'grader',
        action: saved.replaced ? 'interviews.regraded' : 'interviews.graded',
        subject: result.grade.candidateName || phone || runId,
        detail: `${agent.track || 'general'} · ${result.grade.verdict}${detail?.is_completed === false ? ' · incomplete call' : ''}`,
      });
    }
  }

  return { ok: true, graded, skipped, refused, probes, evidenced, gradedRunIds, errors, ai: aiStatus() };
}

let timer = null;

/**
 * Grade on a schedule. The interval is the wait between a call ending and its
 * report appearing, and it is long enough that a sweep is never still running
 * when the next one starts.
 */
export function startInterviewGrading(intervalMs = Number(process.env.INTERVIEW_GRADE_MS) || 180_000) {
  if (timer) return () => {};
  const tick = () => {
    void gradeInterviewRuns().catch((error) => {
      console.error('[interviews] grading sweep failed:', error?.message || error);
    });
  };
  const boot = setTimeout(tick, 20_000);
  boot.unref?.();
  timer = setInterval(tick, Math.max(60_000, intervalMs));
  timer.unref?.();
  return () => {
    clearTimeout(boot);
    clearInterval(timer);
    timer = null;
  };
}
