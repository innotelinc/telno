import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { HttpError, badRequest, conflict, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import * as v from '../lib/validate.js';
import {
  DOGRAH_API_KEY_KEY,
  DOGRAH_ARI_SECRET_KEY,
  DOGRAH_CONFIG_KEY,
  DOGRAH_STASIS_KEY,
  DOGRAH_URL_KEY,
  dograhSettingsView,
  listWorkflows,
  normalizeDograhUrl,
  probeDograh,
  syncInterviewAgent,
  testInterviewAgent,
  workflowRun,
  workflowRuns,
  archiveWorkflow,
} from '../lib/dograh.js';
import {
  US_STATES,
  buildDisclaimer,
  needsConsent,
  recordingLaw,
} from '../lib/recording-consent.js';
import { proxyRecording } from '../lib/audio-proxy.js';
import { ami } from '../telephony/ami.js';
import { deleteSecret, putSecret } from '../lib/vault.js';
import { formatNumber } from '../lib/e164.js';
import { applyAfterChange } from '../telephony/index.js';
import { interviewDraft } from '../lib/generators.js';
import { voiceChoices } from '../lib/voice-choices.js';
import { isCallHistoryAdmin } from '../lib/call-history.js';
import {
  recordingOverrideFor,
  recordingOverrideView,
  withRecordingOverride,
} from '../lib/recording-override.js';

/**
 * Interview agents — the other half of the mock interview.
 *
 * The Interviews page holds what a finished call was worth: score, verdict and
 * transcript. This is what makes the call exist: a described interview, a
 * persona, a Dograh workflow built from it, and the real DID it answers on.
 *
 * The brief is the operator's own words about what the interview is about. It
 * is stored verbatim and becomes the agent node's prompt, because a rewritten
 * brief is how two roles end up asking the same questions.
 *
 * Sync is explicit. Saving a draft never calls a third party, and activating a
 * row refuses until Dograh has the workflow and the number — a live agent whose
 * number routes nowhere is worse than a draft.
 */

const DIFFICULTIES = ['junior', 'mid', 'senior'];
const STATUSES = ['draft', 'active', 'paused'];

const focusList = (value) => {
  const raw = Array.isArray(value) ? value : String(value || '').split(',');
  return raw
    .map((item) => String(item || '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 12);
};

const parseFocus = (raw) => {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

const rowById = (id) =>
  db_.get(
    `SELECT a.*, n.e164, n.status AS number_status, e.extension
       FROM interview_agents a
       LEFT JOIN numbers n ON n.id = a.number_id
       LEFT JOIN extensions e ON e.number_id = a.number_id
      WHERE a.id = ?`,
    [id]
  );

const view = (row) => ({
  id: row.id,
  name: row.name,
  role: row.role,
  track: row.track || 'general',
  difficulty: row.difficulty,
  durationMin: row.duration_min,
  brief: row.brief,
  focusAreas: parseFocus(row.focus_areas),
  greeting: row.greeting,
  voice: row.voice,
  language: row.language,
  // Recording is stored as a choice plus the notice it implies. A blank
  // disclaimer means "use the wording this state requires", so switching the
  // state keeps the notice correct instead of freezing an old sentence.
  recording: {
    enabled: !!row.record_calls,
    // What actually happens on the call. "Run unrecorded" is a whole-agent
    // choice because a recording cannot be stopped once the call has started.
    active: !!row.record_calls && (row.decline_action || 'end') !== 'unrecorded',
    declineAction: row.decline_action || 'end',
    // This agent's own override: it keeps recording after a refusal, and the
    // card says so because it is not the lawful default.
    override: (row.decline_action || 'end') === 'override',
    // What the workflow last sent to Dograh does, which is the only answer that
    // describes a call: the setting and the platform switch are resolved when
    // the agent is synced, not when this page is opened.
    overrideApplied: !!row.override_applied,
    overrideScope: row.override_scope || '',
    overrideActor: row.override_actor || '',
    overrideAt: row.override_at || '',
    state: row.consent_state || '',
    stateName: recordingLaw(row.consent_state).name,
    consent: recordingLaw(row.consent_state).consent,
    // A caller no longer has to agree when the refusal is overridden: the call
    // continues either way, and the notice says so.
    requiresConsent:
      !!row.record_calls &&
      (row.decline_action || 'end') !== 'unrecorded' &&
      (row.decline_action || 'end') !== 'override' &&
      needsConsent(row.consent_state),
    disclaimer:
      row.record_calls && (row.decline_action || 'end') !== 'unrecorded'
        ? String(row.disclaimer || '').trim() || buildDisclaimer(row.consent_state)
        : '',
    disclaimerIsCustom: !!String(row.disclaimer || '').trim(),
    lawNote: recordingLaw(row.consent_state).note,
  },
  numberId: row.number_id || null,
  number: row.e164 ? formatNumber(row.e164) : '',
  endpoint: row.e164 || '',
  // The extension the DID also rings, if an operator attached one. An agent
  // takes precedence over that ring in the dialplan; showing it explains why a
  // number that was somebody's desk line now talks to an interviewer.
  extension: row.extension || '',
  status: row.status,
  dograh: {
    status: row.dograh_status,
    workflowId: row.dograh_workflow_id || null,
    phoneNumberId: row.dograh_phone_number_id || null,
    stasisApp: row.dograh_stasis_app || '',
    address: row.dograh_address || '',
    error: row.dograh_error || '',
    syncedAt: row.synced_at || null,
  },
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** An eligible endpoint: a real DID the platform holds, not a retired row. */
function linkNumber(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const row = db_.get('SELECT * FROM numbers WHERE id = ? OR e164 = ?', [String(raw), String(raw)]);
  if (!row) {
    throw badRequest(`No number in the registry matches ${raw}. Import or buy a DID first.`);
  }
  if (row.released_at) {
    throw badRequest(`${formatNumber(row.e164)} was deleted at the carrier and cannot answer calls`);
  }
  if (row.status === 'retired') {
    throw badRequest(`${formatNumber(row.e164)} is retired and cannot answer calls`);
  }
  return row.id;
}

const readAgent = (body, { partial = false } = {}) => {
  const out = {};
  const has = (key) => body[key] !== undefined;

  if (!partial || has('name')) {
    out.name = v.str(body.name, { name: 'name', max: 80 });
  }
  if (!partial || has('role')) {
    out.role = v.str(body.role, { name: 'role', max: 120, required: false });
  }
  if (!partial || has('track')) {
    out.track =
      v.str(body.track, { name: 'track', max: 40, required: false, fallback: 'general' })
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '') || 'general';
  }
  if (!partial || has('difficulty')) {
    out.difficulty = v.oneOf(body.difficulty || 'mid', DIFFICULTIES, 'difficulty');
  }
  if (!partial || has('durationMin')) {
    out.durationMin = v.integer(body.durationMin, {
      name: 'durationMin',
      min: 5,
      max: 120,
      required: false,
      fallback: 30,
    });
  }
  if (!partial || has('brief')) {
    out.brief = v.str(body.brief, {
      name: 'brief',
      min: 20,
      max: 4000,
      required: !partial,
    });
  }
  if (!partial || has('focusAreas')) {
    out.focusAreas = focusList(body.focusAreas);
  }
  if (!partial || has('greeting')) {
    out.greeting = v.str(body.greeting, { name: 'greeting', max: 500, required: false });
  }
  if (!partial || has('voice')) {
    out.voice = v.str(body.voice, { name: 'voice', max: 120, required: false, fallback: 'aria' });
  }
  if (!partial || has('language')) {
    out.language = v.str(body.language, { name: 'language', max: 16, required: false, fallback: 'en-US' });
  }
  if (!partial || has('status')) {
    out.status = v.oneOf(body.status || 'draft', STATUSES, 'status');
  }
  if (!partial || has('recordCalls')) {
    // A checkbox posts a boolean, a form posts a string, and a JSON client may
    // send 1. All three mean the same thing here.
    out.recordCalls = [true, 1, '1', 'true', 'yes', 'on'].includes(body.recordCalls);
  }
  if (!partial || has('consentState')) {
    const raw = String(body.consentState || '').trim().toUpperCase();
    if (raw && !US_STATES.some((state) => state.code === raw)) {
      throw badRequest(`${raw} is not a US state or territory this platform knows`);
    }
    out.consentState = raw;
  }
  if (!partial || has('disclaimer')) {
    out.disclaimer = v.str(body.disclaimer, {
      name: 'disclaimer',
      max: 1000,
      required: false,
    });
  }
  if (!partial || has('declineAction')) {
    // Three answers to an all-party "no": close the call (the default), never
    // record this agent, or keep recording and tell the caller so. The third is
    // `override`; it is admin-gated by the routes below. Stopping a recording
    // mid-call is still the one thing Dograh cannot do.
    out.declineAction = v.oneOf(
      body.declineAction || 'end',
      ['end', 'unrecorded', 'override'],
      'declineAction'
    );
  }
  return out;
};

/**
 * An override is not an ordinary field.
 *
 * It changes what a recorded call does after a caller has refused, which in an
 * all-party state is the difference between a lawful recording and an unlawful
 * one. So it is reserved to the call-history administrators, the same identities
 * that authorise removing anything, and the refusal names them.
 */
function requireOverridePermission(request, read) {
  if (read.declineAction !== 'override') return;
  if (isCallHistoryAdmin(request.account)) return;
  throw new HttpError(
    403,
    'override_forbidden',
    'Only the call-history administrators may set an agent to record after a refusal'
  );
}

const COLUMNS = {
  name: 'name',
  role: 'role',
  track: 'track',
  difficulty: 'difficulty',
  durationMin: 'duration_min',
  brief: 'brief',
  greeting: 'greeting',
  voice: 'voice',
  language: 'language',
  status: 'status',
  recordCalls: 'record_calls',
  consentState: 'consent_state',
  disclaimer: 'disclaimer',
  declineAction: 'decline_action',
};

export default async function interviewAgentRoutes(app) {
  app.addHook('preHandler', async (request) => {
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'registry:read' : 'registry:write';
    await app.authenticateAny(request, scope);
  });
  const requireWrite = app.requireRole('owner', 'operator');

  app.get('/interviews/agents', async (request) => {
    const items = db_
      .all(
        `SELECT a.*, n.e164, n.status AS number_status, e.extension
           FROM interview_agents a
           LEFT JOIN numbers n ON n.id = a.number_id
           LEFT JOIN extensions e ON e.number_id = a.number_id
          ORDER BY a.status = 'active' DESC, a.name`
      )
      .map(view);

    // A real DID is the endpoint, so the picker offers what the platform
    // actually holds. A number already attached to another interview agent is
    // still listed but marked, because two agents cannot answer one DID.
    const taken = new Map(
      db_
        .all('SELECT number_id, name FROM interview_agents WHERE number_id IS NOT NULL')
        .map((row) => [row.number_id, row.name])
    );
    const numbers = db_
      .all(
        `SELECT id, e164, status, provider, account_id, released_at FROM numbers
          WHERE status <> 'retired' AND released_at IS NULL
          ORDER BY e164`
      )
      .map((row) => ({
        id: row.id,
        e164: row.e164,
        display: formatNumber(row.e164),
        provider: row.provider || '',
        status: row.status,
        assignedTo: taken.get(row.id) || '',
      }));

    // The workflows in the GUI, so a card can name the one its agent became
    // instead of showing a bare id. A GUI that is down is not a failure of this
    // page: the agents still load, and the card falls back to the id.
    let workflows = [];
    if (dograhSettingsView().configured) {
      try {
        workflows = await listWorkflows();
      } catch {
        workflows = [];
      }
    }

    // A workflow deleted or archived in the GUI leaves the agent pointing at
    // nothing. The card says so, and Sync is the way back. A GUI that cannot be
    // read is not evidence of a missing workflow, so the flag stays off.
    const live = new Set(workflows.map((workflow) => Number(workflow.id)));
    const withState = items.map((item) => ({
      ...item,
      workflowMissing:
        !!item.dograh.workflowId && live.size > 0 && !live.has(Number(item.dograh.workflowId)),
    }));

    return {
      items: withState,
      numbers,
      workflows,
      voices: voiceChoices(request.account?.id),
      // The state list lives on the server with the law it encodes; the page
      // renders it instead of keeping a second, drifting copy.
      recording: {
        states: US_STATES,
        allParty: US_STATES.filter((state) => needsConsent(state.code)).map((state) => state.code),
        // The per-agent option is only offered to an admin, and the platform
        // switch is reported so the page can show when it is on for every call.
        canOverride: isCallHistoryAdmin(request.account),
        overrideAll: recordingOverrideView(),
      },
      setup: {
        ...dograhSettingsView(),
        // The dialplan uses the Stasis name; without it a synced agent has no
        // route even though Dograh holds the workflow.
        ariUser: config.dograh.ariUser,
        ariSecretConfigured: !!config.dograh.ariSecret,
      },
      summary: {
        total: items.length,
        active: items.filter((item) => item.status === 'active').length,
        synced: items.filter((item) => item.dograh.status === 'synced').length,
        errors: items.filter((item) => item.dograh.status === 'error').length,
      },
    };
  });

  app.get('/interviews/agents/:id', async (request) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    return { agent: view(row) };
  });

  app.post('/interviews/agents', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const read = readAgent(body);
    requireOverridePermission(request, read);
    if (db_.get('SELECT id FROM interview_agents WHERE name = ?', [read.name])) {
      throw conflict(`An interview agent named ${read.name} already exists`);
    }
    const numberId = linkNumber(body.number ?? body.numberId);
    const id = newId('iva_');
    const stamp = now();
    db_.run(
      `INSERT INTO interview_agents
         (id, name, role, track, difficulty, duration_min, brief, focus_areas,
          greeting, voice, language, record_calls, consent_state, disclaimer,
          decline_action, number_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        read.name,
        read.role,
        read.track,
        read.difficulty,
        read.durationMin,
        read.brief,
        JSON.stringify(read.focusAreas),
        read.greeting,
        read.voice,
        read.language,
        read.recordCalls ? 1 : 0,
        read.consentState || '',
        read.disclaimer || '',
        read.declineAction || 'end',
        numberId,
        read.status,
        stamp,
        stamp,
      ]
    );
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_created',
      subject: read.name,
      detail: `${read.track}/${read.difficulty}`,
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    reply.status(201);
    return { agent: view(rowById(id)), applied: applied || null };
  });

  /**
   * A complete draft from a type and a role.
   *
   * The generator is a starting point, not an activation: the row is a draft,
   * no number is attached and nothing is sent to Dograh until the operator
   * reviews it, attaches a DID and presses Sync.
   */
  app.post('/interviews/agents/generate', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const draft = interviewDraft(body);
    const read = readAgent(draft);
    let name = read.name;
    for (let n = 2; db_.get('SELECT id FROM interview_agents WHERE name = ?', [name]); n += 1) {
      name = `${read.name.slice(0, 76)} ${n}`;
    }
    read.name = name;
    const id = newId('iva_');
    const stamp = now();
    db_.run(
      `INSERT INTO interview_agents
         (id, name, role, track, difficulty, duration_min, brief, focus_areas,
          greeting, voice, language, record_calls, consent_state, disclaimer,
          decline_action, number_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        read.name,
        read.role,
        read.track,
        read.difficulty,
        read.durationMin,
        read.brief,
        JSON.stringify(read.focusAreas),
        read.greeting,
        read.voice,
        read.language,
        read.recordCalls ? 1 : 0,
        read.consentState || '',
        read.disclaimer || '',
        read.declineAction || 'end',
        null,
        read.status,
        stamp,
        stamp,
      ]
    );
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_generated',
      subject: read.name,
      detail: `${read.track}/${read.difficulty}`,
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    reply.status(201);
    return { agent: view(rowById(id)), applied: applied || null };
  });

  app.patch('/interviews/agents/:id', { preHandler: requireWrite }, async (request) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    const body = request.body || {};
    const read = readAgent(body, { partial: true });
    requireOverridePermission(request, read);

    if (read.name && read.name !== row.name) {
      if (db_.get('SELECT id FROM interview_agents WHERE name = ? AND id <> ?', [read.name, row.id])) {
        throw conflict(`An interview agent named ${read.name} already exists`);
      }
    }

    const patch = {};
    for (const [key, column] of Object.entries(COLUMNS)) {
      if (read[key] !== undefined) patch[column] = read[key];
    }
    if (read.focusAreas !== undefined) patch.focus_areas = JSON.stringify(read.focusAreas);
    if (body.number !== undefined || body.numberId !== undefined) {
      patch.number_id = linkNumber(body.number ?? body.numberId);
      // The old DID stops being this agent's endpoint: the remote mapping has
      // to be written again, and the switch must stop sending that number here.
      // Until it is, the agent pauses rather than answering on a number Dograh
      // has not been told about.
      patch.dograh_status = 'not_synced';
      patch.dograh_error = '';
      if (body.status === undefined) patch.status = 'paused';
    }

    if (read.status === 'active' || (patch.status === undefined && body.status === 'active')) {
      const numberId = patch.number_id !== undefined ? patch.number_id : row.number_id;
      if (!numberId) throw conflict('Attach a phone number before activating this agent');
      if (!row.dograh_workflow_id) {
        throw conflict('Sync this agent to Dograh before activating it — an active agent with no workflow answers nothing');
      }
      if (!row.dograh_stasis_app && !dograhSettingsView().stasisApp) {
        throw conflict(
          'The Stasis app name is missing. Enter it in Dograh setup and sync again, or the switch cannot hand the DID over'
        );
      }
    }

    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
    db_.run(`UPDATE interview_agents SET ${sets}, updated_at = ? WHERE id = ?`, [
      ...Object.values(patch),
      now(),
      row.id,
    ]);
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_updated',
      subject: row.name,
      detail: JSON.stringify(Object.keys(patch)),
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    return { agent: view(rowById(row.id)), applied: applied || null };
  });

  app.delete('/interviews/agents/:id', { preHandler: requireWrite }, async (request) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    // Deleting the agent also retires the workflow it built. Dograh has no
    // delete, so its archive is the close match: the workflow stops being run
    // or listed, and the platform row that described it is gone.
    const archive = row.dograh_workflow_id
      ? await archiveWorkflow(row.dograh_workflow_id)
      : { archived: false, error: '' };
    db_.run('DELETE FROM interview_agents WHERE id = ?', [row.id]);
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_deleted',
      subject: row.name,
      detail: row.dograh_workflow_id
        ? `dograh workflow ${row.dograh_workflow_id} ${archive.archived ? 'archived' : `not archived: ${archive.error || 'unknown'}`}`
        : '',
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    return {
      ok: true,
      agentKeptInDograh: !!row.dograh_workflow_id,
      workflowArchived: archive.archived,
      workflowError: archive.error || '',
      applied: applied || null,
    };
  });

  /** Delete several interview agents in one deliberate action. */
  app.post('/interviews/agents/bulk-delete', { preHandler: requireWrite }, async (request) => {
    const ids = Array.isArray(request.body?.ids)
      ? [...new Set(request.body.ids.map((id) => String(id)).filter(Boolean))]
      : [];
    if (!ids.length) throw badRequest('Select at least one interview agent');
    if (ids.length > 100) throw badRequest('Select at most 100 interview agents at a time');
    const rows = db_.all(
      `SELECT * FROM interview_agents WHERE id IN (${ids.map(() => '?').join(',')})`,
      ids
    );
    if (!rows.length) throw notFound('None of those interview agents exist');
    // Each workflow is retired with its agent, so no orphan keeps answering or
    // keeps filling the GUI's workflow list.
    let archived = 0;
    const archiveErrors = [];
    for (const row of rows) {
      if (!row.dograh_workflow_id) continue;
      const result = await archiveWorkflow(row.dograh_workflow_id);
      if (result.archived) archived += 1;
      else if (result.error) archiveErrors.push(`${row.name}: ${result.error}`);
    }
    db_.tx(() => {
      for (const row of rows) db_.run('DELETE FROM interview_agents WHERE id = ?', [row.id]);
    });
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agents_bulk_deleted',
      subject: `${rows.length} agent(s)`,
      detail: `${rows.map((row) => row.name).join(', ').slice(0, 460)}${
        archived ? ` · ${archived} dograh workflow(s) archived` : ''
      }`,
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    return {
      ok: true,
      deleted: rows.length,
      names: rows.map((row) => row.name),
      workflowsArchived: archived,
      workflowErrors: archiveErrors,
      applied: applied || null,
    };
  });

  /**
   * A demo agent, in one click.
   *
   * The recording and consent demo explains what each combination does, but an
   * explanation is not a workflow an operator can open, edit, sync or call. This
   * creates that agent: a real draft row with the demo's own settings (recording
   * on, California, a refusal ends the call), so the next steps are the ones the
   * page already teaches — attach a DID, sync, test. It is a draft and it calls
   * nobody; pressing Sync is still a separate, deliberate act.
   */
  app.post('/interviews/agents/demo', { preHandler: requireWrite }, async (request, reply) => {
    const name = v.str(request.body?.name, {
      name: 'name',
      max: 80,
      required: false,
      fallback: 'Demo — recording and consent',
    });
    const existing = db_.get('SELECT * FROM interview_agents WHERE name = ?', [name]);
    if (existing) {
      reply.status(200);
      return { agent: view(rowById(existing.id)), created: false };
    }
    // No admin gate here: the demo agent is a draft with the lawful default (a
    // refusal ends the call). Only the override itself needs an administrator.
    const id = newId('iva_');
    const stamp = now();
    db_.run(
      `INSERT INTO interview_agents
         (id, name, role, track, difficulty, duration_min, brief, focus_areas,
          greeting, voice, language, record_calls, consent_state, disclaimer,
          decline_action, number_id, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        'SQL Data Engineer',
        'sql',
        'mid',
        30,
        'A practice interview for a SQL data engineering role: query plans, indexes, joins and window functions. ' +
          'Ask for one concrete example per claim, and leave time for the candidate to ask questions.',
        JSON.stringify(['query plans', 'indexes', 'joins']),
        '',
        'aria',
        'en-US',
        1,
        'CA',
        '',
        'end',
        null,
        'draft',
        stamp,
        stamp,
      ]
    );
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.demo_agent_created',
      subject: name,
      detail: 'draft · recorded · CA · a refusal ends the call',
      ip: request.ip,
    });
    reply.status(201);
    return { agent: view(rowById(id)), created: true };
  });

  /** Re-sync every interview agent that has a number attached. */
  app.post('/interviews/agents/sync-all', { preHandler: requireWrite }, async (request) => {
    if (!dograhSettingsView().configured) {
      throw conflict('Dograh is not connected. Add its URL and API key in Interview agents → Dograh setup.');
    }
    const rows = db_.all('SELECT * FROM interview_agents ORDER BY name');
    const synced = [];
    const skipped = [];
    const errors = [];
    for (const row of rows) {
      const number = row.number_id ? db_.get('SELECT * FROM numbers WHERE id = ?', [row.number_id]) : null;
      if (!number) {
        skipped.push({ id: row.id, name: row.name, reason: 'No phone number attached' });
        continue;
      }
      const agent = withRecordingOverride({
        ...row,
        focusAreas: parseFocus(row.focus_areas),
        durationMin: row.duration_min,
        recordCalls: !!row.record_calls,
        consentState: row.consent_state || '',
        disclaimer: row.disclaimer || '',
        declineAction: row.decline_action || 'end',
        dograhWorkflowId: row.dograh_workflow_id,
      });
      try {
        const result = await syncInterviewAgent(agent, number);
        const override = recordingOverrideFor(agent);
        db_.run(
          `UPDATE interview_agents
              SET dograh_workflow_id = ?, dograh_phone_number_id = ?, dograh_stasis_app = ?,
                  dograh_address = ?, dograh_status = 'synced', dograh_error = '', synced_at = ?,
                  override_applied = ?, override_scope = ?, override_actor = ?, override_at = ?,
                  updated_at = ?
            WHERE id = ?`,
          [
            result.workflowId,
            result.phoneNumberId || null,
            result.stasisApp || '',
            result.address || '',
            now(),
            override.applied ? 1 : 0,
            override.scope,
            override.actor,
            override.at,
            now(),
            row.id,
          ]
        );
        synced.push({
          id: row.id,
          name: row.name,
          workflowId: result.workflowId,
          voiceSynced: result.voice?.synced !== false,
        });
      } catch (err) {
        db_.run(
          "UPDATE interview_agents SET dograh_status = 'error', dograh_error = ?, updated_at = ? WHERE id = ?",
          [String(err.message || 'sync failed').slice(0, 600), now(), row.id]
        );
        errors.push(`${row.name}: ${err.message}`);
      }
    }
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agents_synced',
      subject: `${synced.length} agent(s)`,
      detail: errors.length ? errors.slice(0, 3).join(' · ') : '',
      ip: request.ip,
    });
    const applied = await applyAfterChange(request).catch(() => null);
    return { ok: true, synced, skipped, errors, applied: applied || null };
  });

  /** Create or update the workflow in Dograh and attach the DID. */
  app.post('/interviews/agents/:id/sync', { preHandler: requireWrite }, async (request, reply) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    const number = row.number_id
      ? db_.get('SELECT * FROM numbers WHERE id = ?', [row.number_id])
      : null;
    if (!number) throw conflict('Attach a phone number before syncing this agent to Dograh');

    const agent = withRecordingOverride({
      ...row,
      focusAreas: parseFocus(row.focus_areas),
      durationMin: row.duration_min,
      recordCalls: !!row.record_calls,
      consentState: row.consent_state || '',
      disclaimer: row.disclaimer || '',
      declineAction: row.decline_action || 'end',
      dograhWorkflowId: row.dograh_workflow_id,
    });

    let result;
    try {
      result = await syncInterviewAgent(agent, number);
    } catch (err) {
      db_.run(
        `UPDATE interview_agents
            SET dograh_status = 'error', dograh_error = ?, updated_at = ?
          WHERE id = ?`,
        [String(err.message || 'sync failed').slice(0, 600), now(), row.id]
      );
      logEvent({
        actor: request.account?.email || request.apiKey?.label || 'api',
        action: 'interviews.agent_sync_failed',
        subject: row.name,
        detail: String(err.message || '').slice(0, 300),
        ip: request.ip,
      });
      throw err;
    }

    // The definition sent above is the workflow the number will answer, so the
    // override has to be stamped now: the switch can move before the first call,
    // and reading it at grading time would describe a different workflow.
    const override = recordingOverrideFor(agent);
    db_.run(
      `UPDATE interview_agents
          SET dograh_workflow_id = ?, dograh_phone_number_id = ?, dograh_stasis_app = ?,
              dograh_address = ?, dograh_status = 'synced', dograh_error = '', synced_at = ?,
              override_applied = ?, override_scope = ?, override_actor = ?, override_at = ?,
              updated_at = ?
        WHERE id = ?`,
      [
        result.workflowId,
        result.phoneNumberId || null,
        result.stasisApp || '',
        result.address || '',
        now(),
        override.applied ? 1 : 0,
        override.scope,
        override.actor,
        override.at,
        now(),
        row.id,
      ]
    );
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_synced',
      subject: row.name,
      detail: `workflow ${result.workflowId}${result.stasisApp ? ` @ ${result.stasisApp}` : ''}`,
      ip: request.ip,
    });
    const applied = await applyAfterChange(request);
    reply.status(200);
    return { agent: view(rowById(row.id)), sync: result, applied: applied || null };
  });

  /** What a call needs, checked against Dograh without placing one. */
  app.post('/interviews/agents/:id/test', { preHandler: requireWrite }, async (request) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    const number = row.number_id
      ? db_.get('SELECT * FROM numbers WHERE id = ?', [row.number_id])
      : null;
    const agent = withRecordingOverride({
      ...row,
      focusAreas: parseFocus(row.focus_areas),
      durationMin: row.duration_min,
      recordCalls: !!row.record_calls,
      consentState: row.consent_state || '',
      disclaimer: row.disclaimer || '',
      declineAction: row.decline_action || 'end',
      dograhWorkflowId: row.dograh_workflow_id,
    });
    const result = await testInterviewAgent(agent, number);
    logEvent({
      actor: request.account?.email || request.apiKey?.label || 'api',
      action: 'interviews.agent_tested',
      subject: row.name,
      detail: `${result.ok ? 'ready' : 'not ready'}: ${result.checks.map((c) => `${c.name}=${c.ok ? 'ok' : 'no'}`).join(', ')}`,
      ip: request.ip,
    });
    return { ...result, agent: view(rowById(row.id)) };
  });

  /**
   * Place a real test call into the agent's DID.
   *
   * The call is originated by the switch into `Local/<DID>@registry` — the same
   * extension a carrier's inbound call lands on — so the dialplan, the Stasis
   * hand-off and Dograh's workflow all run exactly as they would for a caller.
   * It does not leave the switch, so there is no carrier minute to pay for, and
   * no phone rings; the proof is a workflow run appearing in Dograh.
   *
   * The test channel is given 15 seconds to be answered and is hung up whether
   * the run appears or not: a failed test must not leave a channel talking to
   * an empty room.
   */
  app.post('/interviews/agents/:id/call', { preHandler: requireWrite }, async (request, reply) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    if (row.status !== 'active') {
      throw conflict('Activate this agent before placing a test call — a draft has no route');
    }
    if (!row.dograh_workflow_id) throw conflict('Sync this agent to Dograh first');
    if (!row.e164) throw conflict('Attach a phone number before placing a test call');

    const digits = String(row.e164).replace(/\D/g, '');
    const actionId = `ivtest-${row.id.slice(-8)}-${Date.now()}`;
    const startedAt = Date.now();
    const actor = request.account?.email || request.apiKey?.label || 'api';

    let response;
    try {
      response = await ami().send('Originate', {
        Channel: `Local/${digits}@registry`,
        Application: 'Wait',
        Data: '45',
        CallerID: `"Telno interview test" <${digits}>`,
        Async: 'true',
        ActionID: actionId,
      });
    } catch (err) {
      throw new HttpError(502, 'switch_error', `The switch refused the test call: ${err.message}`);
    }

    const checks = [];
    if (!response) {
      reply.status(503);
      return {
        answered: false,
        checks: [{ name: 'Switch originated the call', ok: false, detail: 'AMI is not connected' }],
        error: 'The switch is not connected over AMI, so no test call could be placed',
      };
    }
    if (response.Response === 'Error') {
      reply.status(502);
      return {
        answered: false,
        checks: [{ name: 'Switch originated the call', ok: false, detail: response.Message || 'refused' }],
        error: response.Message || 'The switch refused the originate',
      };
    }
    checks.push({
      name: 'Switch originated the call',
      ok: true,
      detail: `${response.Channel || `Local/${digits}@registry`} → the agent's DID route`,
    });

    // A call is answered when Dograh has a run for it, not when the originate
    // was accepted: the switch answers 200 for a channel it is about to fail.
    let run = null;
    let pollError = '';
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && !run) {
      await new Promise((resolve) => setTimeout(resolve, 1250));
      try {
        const runs = await workflowRuns(row.dograh_workflow_id, { limit: 10 });
        run = runs.find((entry) => {
          const created = Date.parse(entry.created_at || '');
          return (
            Number.isFinite(created) &&
            created >= startedAt - 5000 &&
            (!entry.workflow_id || Number(entry.workflow_id) === Number(row.dograh_workflow_id))
          );
        });
      } catch (err) {
        pollError = err.message;
      }
    }

    // Hang up the test leg; a successful run is already ending on its own, but
    // the Wait application would otherwise keep a dead channel for 45 seconds.
    const channel = response.Channel || '';
    if (channel) {
      try {
        await ami().send('Hangup', { Channel: channel });
      } catch {
        /* best effort: the call has already been proved or not */
      }
    }

    checks.push({
      name: 'Dograh answered',
      ok: !!run,
      detail: run
        ? `workflow run ${run.id} started ${run.created_at}`
        : pollError || 'no workflow run appeared within 15 seconds',
    });

    const waitedMs = Date.now() - startedAt;
    logEvent({
      actor,
      action: run ? 'interviews.agent_test_call' : 'interviews.agent_test_call_failed',
      subject: row.name,
      detail: run ? `run ${run.id} after ${waitedMs} ms` : pollError || 'no run within 15 s',
      ip: request.ip,
    });

    if (!run) {
      // The test itself completed: it simply did not connect. That is a result
      // the page has to show (and the checks explain where it stopped), not an
      // HTTP failure the browser would reduce to "request failed".
      reply.status(200);
      return {
        answered: false,
        checks,
        waitedMs,
        channel,
        error: pollError || 'The switch placed the call, but Dograh did not start a workflow run',
      };
    }

    return {
      answered: true,
      checks,
      waitedMs,
      channel,
      actionId,
      run: {
        id: run.id,
        createdAt: run.created_at,
        workflowId: run.workflow_id,
        mode: run.mode,
      },
    };
  });

  /**
   * Past calls for one agent.
   *
   * Dograh owns the run history; this reads it rather than keeping a second,
   * soon-stale copy. Only what an operator needs is returned — when the call
   * happened, whether it finished, and the transcript and recording links —
   * with public URLs preferred because those are the ones a browser can open.
   */
  app.get('/interviews/agents/:id/calls', async (request) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    if (!row.dograh_workflow_id) throw conflict('Sync this agent to Dograh to see its calls');

    let runs;
    try {
      runs = await workflowRuns(row.dograh_workflow_id, { limit: 50 });
    } catch (err) {
      throw new HttpError(502, 'dograh_error', `Dograh did not return this agent's calls: ${err.message}`);
    }

    // The list endpoint reports the artifact's storage key, not a URL a browser
    // can open; only the run detail mints the public download link. So a run
    // with a recording is read once more, and a failure to read it keeps the key
    // rather than losing the call from the list.
    const calls = await Promise.all(
      runs.map(async (run) => {
        let recordingUrl = run.recording_public_url || run.recording_url || '';
        let transcriptUrl = run.transcript_public_url || run.transcript_url || '';
        if (run.recording_url && !run.recording_public_url) {
          try {
            const detail = await workflowRun(row.dograh_workflow_id, run.id);
            recordingUrl = detail?.recording_public_url || recordingUrl;
            transcriptUrl = detail?.transcript_public_url || transcriptUrl;
          } catch {
            /* keep the key: the call is still the record */
          }
        }
        // Dograh reports how a call ended in `gathered_context` and how long it
        // lasted in `cost_info`; the flat `duration` fields are not part of a
        // real run. A run that dies on its first turn (no model configured, a
        // provider refusing the key) is `is_completed` with status `error`, so
        // the status and its reason are what stop that reading as a finished
        // conversation.
        const context = run.gathered_context || {};
        const duration = [
          run.cost_info?.call_duration_seconds,
          run.duration_seconds,
          run.duration,
        ].find((value) => Number.isFinite(value));
        return {
          id: run.id,
          name: run.name || `Call ${run.id}`,
          mode: run.mode || '',
          direction: run.call_type || run.initial_context?.direction || '',
          createdAt: run.created_at,
          completed: !!run.is_completed,
          status: context.call_status || context.call_disposition || (run.is_completed ? 'completed' : 'in progress'),
          error: context.error || '',
          durationSeconds: duration ?? null,
          transcriptUrl,
          recordingUrl,
          // The player's own source: the same file, fetched through this
          // platform, because the stored link answers a browser with the
          // Dograh sign-in page.
          playbackUrl: run.recording_url
            ? `/api/interviews/agents/${row.id}/calls/${run.id}/recording`
            : '',
        };
      })
    );

    return {
      agent: { id: row.id, name: row.name },
      calls,
    };
  });

  /** One call's recording, played through this platform. */
  app.get('/interviews/agents/:id/calls/:runId/recording', async (request, reply) => {
    const row = rowById(request.params.id);
    if (!row) throw notFound('Interview agent not found');
    if (!row.dograh_workflow_id) throw conflict('Sync this agent to Dograh to play its calls');

    let detail;
    try {
      detail = await workflowRun(row.dograh_workflow_id, request.params.runId);
    } catch (err) {
      throw new HttpError(502, 'dograh_error', `Dograh did not return this call: ${err.message}`);
    }
    if (!detail?.recording_public_url) {
      throw notFound('This call has no recording');
    }
    return proxyRecording(reply, detail.recording_public_url);
  });

  /* --------------------------------------------------------------- setup -- */

  app.get('/interviews/dograh', async (request) => {
    const setup = dograhSettingsView();
    if (String(request.query?.probe || '') === '1') {
      return { setup, probe: await probeDograh() };
    }
    return { setup };
  });

  /**
   * Save the connection.
   *
   * The key is write-only: sending it stores it, leaving it out keeps the
   * stored one, and `clearApiKey` removes it. The response only ever carries a
   * hint, so the page cannot leak what it did not receive.
   */
  app.put('/interviews/dograh', { preHandler: requireWrite }, async (request) => {
    const body = request.body || {};
    const actor = request.account?.email || request.apiKey?.label || 'api';
    const saved = [];

    if (body.url !== undefined) {
      const url = normalizeDograhUrl(body.url);
      if (url) {
        putSecret(DOGRAH_URL_KEY, url, actor);
        saved.push('url');
      } else {
        deleteSecret(DOGRAH_URL_KEY);
        saved.push('url');
      }
    }
    if (body.apiKey !== undefined && String(body.apiKey).trim()) {
      putSecret(DOGRAH_API_KEY_KEY, String(body.apiKey).trim(), actor);
      saved.push('apiKey');
    }
    if (body.clearApiKey) {
      deleteSecret(DOGRAH_API_KEY_KEY);
      saved.push('apiKey');
    }
    if (body.stasisApp !== undefined) {
      const app = v.str(body.stasisApp, { name: 'stasisApp', max: 120, required: false });
      if (app) {
        putSecret(DOGRAH_STASIS_KEY, app, actor);
      } else {
        deleteSecret(DOGRAH_STASIS_KEY);
      }
      saved.push('stasisApp');
    }
    if (body.telephonyConfigId !== undefined) {
      // Empty or zero means "use whichever ARI configuration Dograh reports".
      const empty = body.telephonyConfigId === '' || Number(body.telephonyConfigId) === 0;
      if (empty) {
        deleteSecret(DOGRAH_CONFIG_KEY);
      } else {
        const id = v.integer(body.telephonyConfigId, {
          name: 'telephonyConfigId',
          min: 1,
          max: 1_000_000,
          required: true,
        });
        putSecret(DOGRAH_CONFIG_KEY, String(id), actor);
      }
      saved.push('telephonyConfigId');
    }
    if (body.ariSecret !== undefined && String(body.ariSecret).trim()) {
      putSecret(DOGRAH_ARI_SECRET_KEY, String(body.ariSecret).trim(), actor);
      saved.push('ariSecret');
    }
    if (body.clearAriSecret) {
      deleteSecret(DOGRAH_ARI_SECRET_KEY);
      saved.push('ariSecret');
    }

    if (!saved.length) throw badRequest('Nothing to save');
    logEvent({
      actor,
      action: 'interviews.dograh_setup',
      subject: 'dograh',
      detail: saved.join(', '),
      ip: request.ip,
    });
    return { setup: dograhSettingsView(), saved, probe: await probeDograh() };
  });

  app.post('/interviews/dograh/test', { preHandler: requireWrite }, async () => ({
    probe: await probeDograh(),
  }));
}
