import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { aiStatus, chatJson, aiConfigured } from '../lib/ai.js';
import {
  TEMPLATES,
  campaignTotals,
  campaignView,
  claimBatch,
  contactView,
  dialerCandidates,
  finishContact,
  generateReport,
  importContacts,
  placeAiCall,
  rebuildPdf,
  runCampaignSweep,
  reportRow,
  reportView,
  pickDialer,
  ruleGrade,
  templateById,
} from '../lib/marketing.js';
import * as v from '../lib/validate.js';
import { voiceDraft } from '../lib/generators.js';
import { archiveWorkflow, dograhConnection, listWorkflows } from '../lib/dograh.js';
import { ami } from '../telephony/ami.js';
import { lineIsUp, registeredAors } from './telephony.js';

/**
 * Marketing: campaigns over the voice agents.
 *
 * The console sends copy and a list; the platform owns the queue and the grade.
 * Dialing is deliberately split in two: `run` claims a batch and returns it (the
 * softphone or the agent engine places the calls), and everything that happened
 * comes back through the outcome endpoint. That is what makes the feature work
 * with whatever is answering the phone, including nothing at all — a campaign
 * can be worked by hand from the console.
 */

const CAMPAIGN_STATUSES = ['draft', 'running', 'paused', 'completed'];

// Longer than the generated context's ring (25s) plus the outbound leg (60s): a
// contact still marked `calling` past this has no call in progress.
const STALE_CALL_MS = 3 * 60 * 1000;
const OUTCOMES = [
  'interested',
  'callback',
  'not-interested',
  'wrong-number',
  'do-not-call',
  'voicemail',
  'no-answer',
  'busy',
  'failed',
];

/** Contacts joined with their site name, so the list reads like an address book. */
const campaignQuery = `
  SELECT c.*,
         a.name AS agent_name,
         a.dograh_workflow_id AS agent_workflow_id,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id) AS total,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'queued') AS queued,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'calling') AS calling,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'completed') AS completed,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'failed') AS failed,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'skipped') AS skipped,
         (SELECT COUNT(*) FROM campaign_contacts cc WHERE cc.campaign_id = c.id AND cc.status = 'do_not_call') AS blocked,
         -- A lead is measured against the campaign's own threshold, not a fixed
         -- number: one campaign's qualified call is another's warm maybe.
         (SELECT COUNT(*) FROM campaign_contacts cc
           WHERE cc.campaign_id = c.id AND cc.grade IS NOT NULL AND cc.status <> 'do_not_call'
             AND cc.grade >= c.grade_threshold) AS leads,
         (SELECT AVG(cc.grade) FROM campaign_contacts cc
           WHERE cc.campaign_id = c.id AND cc.grade IS NOT NULL AND cc.status <> 'do_not_call') AS avg_grade
    FROM campaigns c
    LEFT JOIN voice_agents a ON a.id = c.agent_id`;

const campaignFor = (id) => {
  const row = db_.get(`${campaignQuery} WHERE c.id = ?`, [id]);
  return row ? campaignView(row) : null;
};

export default async function marketingRoutes(app) {
  // Every route here is somebody's pipeline data — campaign names, the agents
  // behind them, transcripts. The read routes had no hook and answered the open
  // internet; a session is required for all of them, entitlement included, and
  // the write routes below tighten it to a role on top of this.
  app.addHook('preHandler', async (request) => {
    await app.authenticate(request);
  });

  const requireWrite = app.requireRole('owner', 'operator');

  app.get('/marketing/overview', async () => {
    const campaigns = db_.all(`${campaignQuery} ORDER BY c.created_at DESC LIMIT 50`).map(campaignView);
    const agents = db_
      .all('SELECT id, name, status, voice FROM voice_agents ORDER BY name')
      .map((row) => ({ id: row.id, name: row.name, status: row.status, voice: row.voice }));
    // A campaign rings a handset before it dials the customer, so the dialer has
    // to be a line a person answers. A fax line is one nobody answers, and an
    // auto-detect line may be a machine; neither is offered.
    const dialers = db_
      .all(
        `SELECT e.extension, e.display_name FROM extensions e
           LEFT JOIN numbers n ON n.id = e.number_id
          WHERE e.enabled = 1 AND COALESCE(n.fax_mode, 'voice') = 'voice'
          ORDER BY e.extension`
      )
      .map((row) => ({ extension: row.extension, displayName: row.display_name }));

    const totals = campaigns.reduce(
      (acc, campaign) => ({
        campaigns: acc.campaigns + 1,
        dialed: acc.dialed + campaign.counts.calling + campaign.counts.completed,
        completed: acc.completed + campaign.counts.completed,
        leads: acc.leads + campaign.counts.leads,
      }),
      { campaigns: 0, dialed: 0, completed: 0, leads: 0 }
    );

    // The workflows this section runs. A campaign dials through its voice
    // agent, and that agent's workflow is read here so the Marketing page can
    // name it instead of leaving it in a list on the Voice agents page. A GUI
    // that is down is not a failure of this screen: the campaigns still load.
    let workflows = [];
    if (dograhConnection().configured) {
      try {
        workflows = await listWorkflows();
      } catch {
        workflows = [];
      }
    }

    return {
      campaigns,
      templates: TEMPLATES,
      agents,
      dialers,
      workflows,
      // A campaign is graded with the model; the console says which one, and
      // whether the pipeline is running on rules instead.
      ai: aiStatus(),
      // Dialing is simulated when the switch runs without AMI, which is the
      // local/dev container. Saying so beats a campaign that appears to dial.
      telephony: { simulate: config.telephony.simulate },
      totals,
    };
  });

  /* ------------------------------------------------------------ campaigns -- */

  app.get('/marketing/campaigns', async () => ({
    items: db_.all(`${campaignQuery} ORDER BY c.created_at DESC LIMIT 100`).map(campaignView),
  }));

  app.post('/marketing/campaigns', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', min: 3, max: 120 });
    if (db_.get('SELECT id FROM campaigns WHERE name = ?', [name])) {
      throw conflict(`A campaign named "${name}" already exists`);
    }
    const template = body.template ? templateById(body.template) : null;
    if (body.template && !template) throw badRequest('Unknown template');
    const goal = v.str(body.goal || template?.goal, { name: 'goal', max: 400, required: false });
    const script = v.str(body.script || template?.script, { name: 'script', max: 8000, required: false });
    let agent = body.agentId
      ? db_.get('SELECT * FROM voice_agents WHERE id = ?', [String(body.agentId)]) || null
      : null;
    // A campaign without a named agent gets its own outbound persona. That is
    // the value of the marketing add-on: every campaign is callable the moment
    // it is created, instead of waiting for somebody to build an agent by hand.
    if (!agent && body.createAgent !== false) {
      const baseName = `${name} — outbound`.slice(0, 80);
      let agentName = baseName;
      for (let n = 2; db_.get('SELECT id FROM voice_agents WHERE name = ?', [agentName]); n += 1) {
        agentName = `${baseName.slice(0, 76)} ${n}`;
      }
      const draft = voiceDraft({ type: 'sales', business: name });
      // The draft persona greets a caller, which is the wrong way round for a
      // campaign: the first thing this customer hears has to say who called and
      // why. An inbound "thanks for calling" on an outbound call is the one
      // line that makes people hang up.
      const greeting = `Hi, this is Alex from Innotel Labs. Is now a good time for a quick question about your phones?`;
      const agentId = newId('vag_');
      const prompt = [
        `You are the outbound voice agent for the "${name}" campaign. You called this person; they did not call you.`,
        goal ? `Goal: ${goal}` : 'Goal: qualify the contact and agree a clear next step.',
        `Open with: ${greeting}`,
        script ? `Script to follow:\n${script}` : 'Introduce the reason for the call, ask permission to continue, qualify the contact and offer a clear next step.',
        'If the person asks not to be called, acknowledge it, end the call politely and record the refusal.',
      ].join('\n\n').slice(0, 2000);
      db_.run(
        `INSERT INTO voice_agents (id, name, voice, language, model, greeting, prompt, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`,
        [agentId, agentName, draft.voice, draft.language, draft.model, greeting, prompt]
      );
      agent = db_.get('SELECT * FROM voice_agents WHERE id = ?', [agentId]);
    }
    const dialer = v.str(body.dialerExtension, { name: 'dialerExtension', max: 12, required: false });
    // Where the finished report goes on its own. A campaign that has to be
    // asked for its report is a campaign whose report is written late.
    const reportEmail = body.reportEmail ? v.email(body.reportEmail) : '';

    const id = newId('cmp_');
    db_.run(
      `INSERT INTO campaigns (id, name, goal, template, agent_id, script, status, daily_limit,
                              grade_threshold, dialer_extension, report_email, created_by)
       VALUES (?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        goal,
        template?.id || '',
        agent?.id || null,
        script,
        v.integer(body.dailyLimit ?? 50, { name: 'dailyLimit', min: 1, max: 1000 }),
        v.integer(body.gradeThreshold ?? 60, { name: 'gradeThreshold', min: 0, max: 100 }),
        dialer,
        reportEmail,
        request.account.email,
      ]
    );
    logEvent({
      actor: request.account.email,
      action: 'marketing.campaign_created',
      subject: name.slice(0, 80),
      detail: template ? `from template ${template.id}` : 'custom script',
      ip: request.ip,
    });
    reply.status(201);
    return { campaign: campaignFor(id) };
  });

  app.get('/marketing/campaigns/:id', async (request) => {
    if (!db_.get('SELECT id FROM campaigns WHERE id = ?', [request.params.id])) {
      throw notFound('Campaign not found');
    }
    // The switch gives up inside the ring and dial windows, so a contact still
    // saying `calling` long after that has no call behind it. Release it, or the
    // row reports a call that ended and the next click is refused.
    db_.run(
      `UPDATE campaign_contacts SET status = 'queued'
        WHERE campaign_id = ? AND status = 'calling'
          AND (called_at IS NULL OR julianday('now') - julianday(called_at) > ?)`,
      [request.params.id, STALE_CALL_MS / 86400000]
    );
    const campaign = campaignFor(request.params.id);
    const contacts = db_
      .all('SELECT * FROM campaign_contacts WHERE campaign_id = ? ORDER BY created_at DESC LIMIT 500', [campaign.id])
      .map(contactView);
    const reports = db_
      .all('SELECT * FROM campaign_reports WHERE campaign_id = ? ORDER BY created_at DESC LIMIT 20', [campaign.id])
      .map(reportView);
    return {
      campaign,
      contacts,
      reports,
      totals: campaignTotals(campaign.id),
      template: campaign.template ? templateById(campaign.template) : null,
    };
  });

  app.patch('/marketing/campaigns/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Campaign not found');
    const body = request.body || {};

    const cast = {
      name: (value) => v.str(value, { name: 'name', min: 3, max: 120 }),
      goal: (value) => v.str(value, { name: 'goal', max: 400, required: false }),
      script: (value) => v.str(value, { name: 'script', max: 8000, required: false }),
      status: (value) => v.oneOf(value, CAMPAIGN_STATUSES, 'status'),
      dailyLimit: (value) => v.integer(value, { name: 'dailyLimit', min: 1, max: 1000 }),
      gradeThreshold: (value) => v.integer(value, { name: 'gradeThreshold', min: 0, max: 100 }),
      template: (value) => (value ? v.oneOf(value, TEMPLATES.map((entry) => entry.id), 'template') : ''),
      agentId: (value) => {
        if (!value) return null;
        const agent = db_.get('SELECT id FROM voice_agents WHERE id = ?', [String(value)]);
        if (!agent) throw badRequest('Choose a voice agent that exists');
        return agent.id;
      },
      reportEmail: (value) => (value ? v.email(value) : ''),
      dialerExtension: (value) => {
        const extension = v.str(value, { name: 'dialerExtension', max: 12, required: false });
        if (!extension) return '';
        if (!db_.get('SELECT extension FROM extensions WHERE extension = ?', [extension])) {
          throw badRequest('That dialer extension does not exist');
        }
        if (db_.get(
          `SELECT 1 FROM extensions e JOIN numbers n ON n.id = e.number_id
            WHERE e.extension = ? AND n.fax_mode <> 'voice'`,
          [extension]
        )) {
          throw badRequest(`${extension}'s number is not a voice line, so it cannot be a campaign's dialer`);
        }
        return extension;
      },
    };

    const columns = {
      name: 'name',
      goal: 'goal',
      script: 'script',
      status: 'status',
      dailyLimit: 'daily_limit',
      gradeThreshold: 'grade_threshold',
      template: 'template',
      agentId: 'agent_id',
      dialerExtension: 'dialer_extension',
      reportEmail: 'report_email',
    };

    const sets = [];
    const params = [];
    for (const [field, column] of Object.entries(columns)) {
      if (body[field] === undefined) continue;
      sets.push(`${column} = ?`);
      params.push(cast[field](body[field]));
    }
    if (!sets.length) return { campaign: campaignFor(row.id) };

    sets.push('updated_at = ?');
    params.push(now(), row.id);
    db_.run(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = ?`, params);
    logEvent({
      actor: request.account.email,
      action: 'marketing.campaign_updated',
      subject: row.name.slice(0, 80),
      detail: Object.keys(body).join(', '),
      ip: request.ip,
    });
    return { campaign: campaignFor(row.id) };
  });

  app.delete('/marketing/campaigns/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Campaign not found');
    // A campaign dials through its voice agent, so the workflow it uses belongs
    // to that agent, not to the campaign. It is retired with the campaign only
    // when nothing else needs it: no other campaign dials through the agent, and
    // no number is attached to it — an attached DID means the workflow answers
    // calls, and archiving it would take a line off the air.
    const agent = row.agent_id
      ? db_.get('SELECT * FROM voice_agents WHERE id = ?', [row.agent_id])
      : null;
    let archive = { archived: false, error: '' };
    if (agent?.dograh_workflow_id) {
      const others =
        db_.get('SELECT COUNT(*) AS n FROM campaigns WHERE agent_id = ? AND id <> ?', [agent.id, row.id])?.n || 0;
      if (!others && !agent.number_id) archive = await archiveWorkflow(agent.dograh_workflow_id);
    }
    db_.run('DELETE FROM campaigns WHERE id = ?', [row.id]);
    logEvent({
      actor: request.account.email,
      action: 'marketing.campaign_deleted',
      subject: row.name.slice(0, 80),
      detail: archive.archived ? `workflow ${agent.dograh_workflow_id} archived` : archive.error || '',
      ip: request.ip,
    });
    return { ok: true, workflowArchived: archive.archived, workflowError: archive.error || '' };
  });

  /* -------------------------------------------------------------- contacts -- */

  app.post('/marketing/campaigns/:id/contacts', { preHandler: requireWrite }, async (request, reply) => {
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!campaign) throw notFound('Campaign not found');
    const body = request.body || {};
    const text = v.str(body.text, { name: 'text', max: 200_000 });
    const report = importContacts(campaign.id, text);
    logEvent({
      actor: request.account.email,
      action: 'marketing.contacts_imported',
      subject: campaign.name.slice(0, 80),
      detail: `${report.added} added, ${report.duplicates} duplicate, ${report.optedOut} opted out, ${report.invalid} invalid`,
      ip: request.ip,
    });
    // `duplicates` is not an error: importing the same list twice is normal, and
    // the reply says exactly how many were already there.
    reply.status(report.added ? 201 : 200);
    return { report, campaign: campaignFor(campaign.id) };
  });

  app.delete('/marketing/contacts/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Contact not found');
    db_.run('DELETE FROM campaign_contacts WHERE id = ?', [row.id]);
    return { ok: true };
  });

  /**
   * Claim the next batch. Claims are exclusive, so two operators working the
   * same campaign never call the same person.
   */
  app.post('/marketing/campaigns/:id/run', { preHandler: requireWrite }, async (request) => {
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!campaign) throw notFound('Campaign not found');
    if (campaign.status === 'draft' || campaign.status === 'paused' || campaign.status === 'completed') {
      throw badRequest(`A ${campaign.status} campaign does not dial. Set it to running first.`);
    }
    const body = request.body || {};
    const limit = v.integer(body.limit ?? 10, { name: 'limit', min: 1, max: 100 });
    const batch = claimBatch(campaign.id, Math.min(limit, campaign.daily_limit));

    logEvent({
      actor: request.account.email,
      action: 'marketing.batch_claimed',
      subject: campaign.name.slice(0, 80),
      detail: `${batch.length} contact(s)`,
      ip: request.ip,
    });
    return {
      campaign: campaignFor(campaign.id),
      batch,
      // What the console says while the batch is worked: dialing is off when the
      // switch is simulated, and the softphone has to place the call itself.
      telephony: {
        simulate: config.telephony.simulate,
        dialerExtension: campaign.dialer_extension || '',
      },
    };
  });

  /**
   * Call one contact now.
   *
   * The line that works the campaign rings first; the contact is dialled only
   * after somebody answers, so a missed click never reaches a customer. The
   * switch owns the call — the console does not need a softphone open — and the
   * contact is marked `calling` so two operators cannot ring the same person.
   */
  app.post('/marketing/contacts/:id/call', { preHandler: requireWrite }, async (request, reply) => {
    const contact = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [request.params.id]);
    if (!contact) throw notFound('Contact not found');
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [contact.campaign_id]);
    if (!campaign) throw notFound('Campaign not found');
    if (contact.status === 'do_not_call') throw conflict('This contact asked not to be called');
    // A call that was never answered and never dispositioned would otherwise
    // hold the contact in `calling` forever, and the Call button would refuse
    // for good. A call older than the ring window is over: let it be worked again.
    if (contact.status === 'calling') {
      const started = Date.parse(contact.called_at || '');
      const stale = Number.isFinite(started) && Date.now() - started > STALE_CALL_MS;
      if (!stale) throw conflict('This contact is already being called');
    }
    const digits = String(contact.e164 || '').replace(/\D/g, '');
    if (digits.length < 10) throw badRequest('This contact has no dialable number');

    // An AI campaign has nobody to ring first: the agent is the one who
    // answers, so the call goes straight to the contact and Dograh takes the
    // channel. Everything below — the dialer handset, its number — is the
    // human path, which still applies to a campaign with no agent.
    const ai = await placeAiCall(contact, campaign);
    if (ai) {
      if (!ai.ok) {
        reply.status(ai.statusCode || 502);
        return { ok: false, error: ai.error };
      }
      logEvent({
        actor: request.account.email,
        action: 'marketing.contact_called',
        subject: contact.e164,
        detail: `AI agent, caller ID ${ai.callerId}, run ${ai.runId}`,
        ip: request.ip,
      });
      return {
        ok: true,
        ai: true,
        contact: contactView(db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [contact.id])),
        campaign: campaignFor(campaign.id),
        dialing: { dialer: 'ai', number: contact.e164, callerId: ai.callerId, runId: ai.runId },
      };
    }

    // The lowest extension is only a good default if nobody says otherwise: a
    // campaign without a dialer line should ring a handset that is actually up,
    // not whichever extension sorts first and happens to be a switched-off desk
    // phone. When the switch cannot say what is registered, keep the old order.
    const up = await registeredAors();
    const lines = dialerCandidates(
      db_.all(
        `SELECT e.extension, n.fax_mode FROM extensions e JOIN numbers n ON n.id = e.number_id
          WHERE e.enabled = 1 ORDER BY e.extension`
      )
    );
    const dialer =
      campaign.dialer_extension ||
      (up.live ? pickDialer(lines, (extension) => lineIsUp(up.users, extension)) : '') ||
      lines[0]?.extension ||
      '';
    if (!dialer) throw badRequest('Assign a number to a line before calling a campaign contact');
    // The generated context exists only for a line with a number of its own, so
    // checking the row here is what keeps an originate from naming nothing.
    const line = db_.get(
      `SELECT e.extension, n.e164, n.fax_mode FROM extensions e JOIN numbers n ON n.id = e.number_id
        WHERE e.extension = ? AND e.enabled = 1`,
      [dialer]
    );
    if (!line || !line.e164) throw badRequest(`${dialer} has no number assigned, so it cannot call out`);
    // The picker offers voice lines only, but an API client can name anything.
    if (line.fax_mode !== 'voice') {
      throw badRequest(`${dialer}'s number is set to ${line.fax_mode}, so a machine may answer it. Give it a voice line as its dialer, or set that number to voice.`);
    }
    // The called party sees the number on the customer's account, not the
    // extension: an extension is an internal short number, and a caller ID a
    // carrier cannot verify is refused. The line is only the fallback for an
    // account with no number of its own.
    const accountNumber =
      db_.get(
        `SELECT n.e164 FROM numbers n
          WHERE n.account_id = (SELECT account_id FROM extensions WHERE extension = ?)
            AND n.account_id IS NOT NULL AND n.account_id <> ''
            AND n.status = 'active'
          ORDER BY CASE n.fax_mode WHEN 'voice' THEN 0 ELSE 1 END, n.e164
          LIMIT 1`,
        [dialer]
      )?.e164 || '';
    const shownId = String(accountNumber || line.e164).replace(/\D/g, '');
    // A line with nothing registered still accepts the originate: the Local
    // channel is created, the dialplan runs and the ring finds no device, so the
    // console said "Calling…" while nothing rang anywhere and the call died 25
    // seconds later. Ask the switch which lines are up before promising a call.
    if (up.live && !lineIsUp(up.users, dialer)) {
      reply.status(409);
      return {
        ok: false,
        error: `${dialer} has no phone registered, so nobody would answer. Open the softphone on ${dialer}, plug in the handset, or give this campaign a dialer line that is up.`,
      };
    }
    if (!ami().connected) {
      reply.status(503);
      return { ok: false, error: 'The switch is not connected over AMI, so the call was not placed' };
    }

    let response;
    try {
      response = await ami().send('Originate', {
        Channel: `Local/s@marketing-${dialer}`,
        Variable: `TELNO_CONTACT=${digits},TELNO_CID_OVERRIDE=${shownId}`,
        CallerID: `"${String(campaign.name).replace(/["<>]/g, '').slice(0, 40)}" <${shownId}>`,
        Async: 'true',
        ActionID: `campaign-${contact.id.slice(-8)}-${Date.now()}`,
      });
    } catch (err) {
      reply.status(502);
      return { ok: false, error: `The switch refused the call: ${err.message}` };
    }
    if (!response) {
      reply.status(503);
      return { ok: false, error: 'The switch did not answer the originate request' };
    }
    if (response.Response === 'Error') {
      reply.status(502);
      return { ok: false, error: response.Message || 'The switch refused the call' };
    }

    const stamp = now();
    db_.run(
      "UPDATE campaign_contacts SET status = 'calling', attempts = attempts + 1, called_at = ? WHERE id = ?",
      [stamp, contact.id]
    );
    db_.run('UPDATE campaigns SET last_run_at = ?, updated_at = ? WHERE id = ?', [stamp, stamp, campaign.id]);
    logEvent({
      actor: request.account.email,
      action: 'marketing.contact_called',
      subject: contact.e164,
      detail: `from ${dialer}`,
      ip: request.ip,
    });
    return {
      ok: true,
      contact: contactView(db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [contact.id])),
      campaign: campaignFor(campaign.id),
      dialing: { dialer, number: contact.e164 },
    };
  });

  /**
   * Post what happened. This is where a disposition becomes a grade, so it is
   * the only way a contact leaves `calling`.
   */
  app.post('/marketing/contacts/:id/outcome', { preHandler: requireWrite }, async (request) => {
    const contact = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [request.params.id]);
    if (!contact) throw notFound('Contact not found');
    const body = request.body || {};
    const outcome = v.oneOf(body.outcome, OUTCOMES, 'outcome');
    const status =
      outcome === 'do-not-call'
        ? 'do_not_call'
        : body.status
          ? v.oneOf(body.status, ['completed', 'failed', 'skipped'], 'status')
          : 'completed';

    const graded = await finishContact(contact.id, {
      status,
      outcome,
      transcript: v.str(body.transcript, { name: 'transcript', max: 20_000, required: false }),
      durationSec: v.integer(body.durationSec ?? 0, { name: 'durationSec', min: 0, max: 86_400 }),
    });
    logEvent({
      actor: request.account.email,
      action: 'marketing.outcome_recorded',
      subject: contact.e164,
      detail: `${outcome}${graded?.grade !== undefined && graded?.grade !== null ? ` grade ${graded.grade}` : ''}`,
      ip: request.ip,
    });
    return { contact: graded, campaign: campaignFor(contact.campaign_id) };
  });

  /** Re-grade everything already answered — after a prompt change, say. */
  app.post('/marketing/campaigns/:id/grade', { preHandler: requireWrite }, async (request) => {
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!campaign) throw notFound('Campaign not found');
    const contacts = db_.all(
      "SELECT * FROM campaign_contacts WHERE campaign_id = ? AND status = 'completed' AND outcome <> 'do-not-call'",
      [campaign.id]
    );
    let graded = 0;
    for (const contact of contacts) {
      const value = aiConfigured()
        ? await finishContact(contact.id, {
            status: 'completed',
            outcome: contact.outcome,
            transcript: contact.transcript,
            durationSec: contact.duration_sec,
          })
        : null;
      if (!value) {
        const rules = ruleGrade({
          outcome: contact.outcome,
          transcript: contact.transcript,
          durationSec: contact.duration_sec,
        });
        db_.run('UPDATE campaign_contacts SET grade = ?, reasons = ? WHERE id = ?', [
          rules.grade,
          JSON.stringify(rules.reasons),
          contact.id,
        ]);
      }
      graded += 1;
    }
    logEvent({
      actor: request.account.email,
      action: 'marketing.campaign_regraded',
      subject: campaign.name.slice(0, 80),
      detail: `${graded} call(s) re-graded`,
      ip: request.ip,
    });
    return { graded, campaign: campaignFor(campaign.id) };
  });

  /**
   * Work the queue now. The sweep runs on its own every half minute; this is
   * what an operator presses when they do not want to wait for it.
   */
  app.post('/marketing/sweep', { preHandler: requireWrite }, async () => ({
    ok: true,
    ...(await runCampaignSweep()),
  }));

  /* ---------------------------------------------------------------- report -- */

  app.post('/marketing/campaigns/:id/report', { preHandler: requireWrite }, async (request, reply) => {
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [request.params.id]);
    if (!campaign) throw notFound('Campaign not found');
    const body = request.body || {};
    const email = body.email ? v.email(body.email) : '';

    const report = await generateReport(campaign.id, { email, actor: request.account.email });
    if (!report) throw notFound('Campaign not found');

    logEvent({
      actor: request.account.email,
      action: 'marketing.report_generated',
      subject: campaign.name.slice(0, 80),
      detail: `${report.bytes} bytes${email ? ` -> ${email} (${report.delivery.channel}${report.delivery.delivered ? '' : `: ${report.delivery.error}`})` : ' (not emailed)'}`,
      ip: request.ip,
    });

    reply.status(201);
    return {
      report: {
        id: report.id,
        file: report.file,
        bytes: report.bytes,
        totals: report.totals,
        narrative: report.narrative,
        generatedAt: report.generatedAt,
        delivery: report.delivery,
        downloadPath: `/api/marketing/reports/${report.id}/download`,
      },
    };
  });

  app.get('/marketing/reports/:id/download', async (request, reply) => {
    const row = reportRow(request.params.id);
    if (!row) throw notFound('Report not found');
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [row.campaign_id]);
    // The PDF is rebuilt from the stored totals: the numbers are the record, and
    // a regenerated document cannot drift from what was emailed.
    const pdf = rebuildPdf(row.totals, campaign?.name || 'Campaign', row.created_by);
    const name = `${String(campaign?.name || 'campaign').replace(/[^\w.-]+/g, '-').slice(0, 60)}-report.pdf`;
    return reply
      .header('content-type', 'application/pdf')
      .header('content-disposition', `attachment; filename="${name}"`)
      .header('cache-control', 'private, max-age=0')
      .send(pdf);
  });

  /* ------------------------------------------------------------ suggestion -- */

  /**
   * Improve a script against its goal. The model is told what the campaign is
   * for and what is on the page; it is not allowed to invent offers or prices.
   */
  app.post('/marketing/suggest', { preHandler: requireWrite }, async (request) => {
    const body = request.body || {};
    const goal = v.str(body.goal, { name: 'goal', min: 5, max: 400 });
    const script = v.str(body.script, { name: 'script', max: 8000, required: false });

    if (!aiConfigured()) {
      const template = TEMPLATES[0];
      return {
        ok: false,
        error: 'ai_not_configured',
        fallback: {
          script: script || template.script,
          tips: template.tips,
          note: 'Add LLM_API_KEY in Settings to get suggestions written for this goal.',
        },
      };
    }

    const result = await chatJson({
      maxTokens: 900,
      temperature: 0.5,
      messages: [
        {
          role: 'system',
          content:
            'You write short outbound phone scripts for a business telephony provider. ' +
            'Return JSON: script (a 45-second spoken script, no stage directions), ' +
            'tips (array of 3 short coaching notes), objection (the most likely objection and one line to answer it). ' +
            'Never invent prices, discounts or promises. Plain American English, no marketing adjectives.',
        },
        {
          role: 'user',
          content: `Goal: ${goal}\n\nCurrent script:\n${script || '(none yet)'}`,
        },
      ],
    });

    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true, suggestion: result.value, model: result.model };
  });
}
