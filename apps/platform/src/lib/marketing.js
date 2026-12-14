import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { normalizeNumber, formatNumber } from './e164.js';
import { chatJson, aiConfigured } from './ai.js';
import { buildPdf, row } from './pdf.js';
import { deliverNotice } from './channels.js';
import { createWorkflowRun, dograhConnection, ensureWorkflowProvider, workflowRun } from './dograh.js';
import { ami } from '../telephony/ami.js';

/**
 * Outbound marketing over the voice agents.
 *
 * A campaign is a list, a script and a goal. The platform owns the queue, the
 * disposition and the graded report; the agent engine (or a softphone on the
 * dialer extension) owns the talking. Everything here is written so a campaign
 * is useful on the day it is created:
 *
 *   import contacts → claim a batch → post what happened → grade → report
 *
 * Grading is the reason this is not just a call list. A transcript is read
 * against the campaign's own goal, so "interested" on a renewal campaign and
 * "interested" on a cold campaign do not score the same, and the report says
 * why each call scored what it did instead of showing a number nobody can
 * defend.
 */

/* ------------------------------------------------------------- templates -- */

/**
 * Starting points, each with the goal it is for and how to read a good call.
 * A template is copy in the database, not code: choosing one copies its script
 * into the campaign, where it can be edited freely.
 */
export const TEMPLATES = [
  {
    id: 'renewal',
    name: 'Renewal outreach',
    goal: 'Renew a subscription that is close to its end date.',
    script:
      'Hi, this is Alex from Innotel Labs about the line we look after for you. ' +
      'Your plan renews soon and I wanted to make sure the number and the handset are still exactly what you need. ' +
      'If they are, I can confirm the renewal today and keep the price the same. ' +
      'If something has changed, tell me what would work better and I will price it before we hang up.',
    tips: [
      'Name the renewal date early; vague urgency reads as a sales pitch.',
      'Ask one question at a time and let the customer finish.',
      'Agree the next step, with a date, before ending the call.',
    ],
  },
  {
    id: 'winback',
    name: 'Win-back',
    goal: 'Bring back a customer who left or canceled in the last year.',
    script:
      'Hi, this is Alex from Innotel Labs. We used to look after the phones for your business and I am not calling to sell you anything today. ' +
      'I am checking whether the reason you left is something we have since fixed. Can I ask what the old setup got wrong? ' +
      'If it is still a problem I will say so honestly; if it is fixed, I can show you what it would cost now.',
    tips: [
      'Acknowledge the reason they left before mentioning price.',
      'One concrete improvement beats a list of features.',
      'A clear "no" is a good outcome; record it and stop calling.',
    ],
  },
  {
    id: 'lead-qualify',
    name: 'Lead qualification',
    goal: 'Find out whether an inbound lead has a real requirement and a budget.',
    script:
      'Hi, this is Alex from Innotel Labs returning your inquiry about business phone service. ' +
      'So I point you at the right thing: how many people need a line, and are they in one office or several? ' +
      'Who handles the phone bill today? And is there a date you need this working by?',
    tips: [
      'Three questions, no more. Qualification is not an interrogation.',
      'Repeat the requirement back before proposing anything.',
      'Book the next step while you are still on the call.',
    ],
  },
  {
    id: 'appointment',
    name: 'Appointment booking',
    goal: 'Book a 20-minute review call with a decision maker.',
    script:
      'Hi, this is Alex from Innotel Labs. I work with businesses on their phone systems and I have 20 minutes on Thursday or Friday. ' +
      'Would a short review of what you are paying for now be useful, with no obligation to change anything? ' +
      'If Thursday works, I will send the invite while we are talking.',
    tips: [
      'Offer exactly two times; open-ended availability stalls the call.',
      'Confirm the email address and send the invite during the call.',
      'Never book a review you cannot staff.',
    ],
  },
  {
    id: 'payment',
    name: 'Payment follow-up',
    goal: 'Collect an overdue balance without damaging the relationship.',
    script:
      'Hi, this is Alex from Innotel Labs calling about the balance on your account. ' +
      'I can see the invoice and I would rather sort out the timing with you than send another notice. ' +
      'Can you clear it this week, or would a short plan work better? I can put the plan in place now.',
    tips: [
      'State the amount and the invoice date plainly, once.',
      'Offer a plan before mentioning suspension.',
      'Record the promise date exactly as the customer says it.',
    ],
  },
  {
    id: 'survey',
    name: 'Customer check-in',
    goal: 'Learn how the service is working and surface churn risk early.',
    script:
      'Hi, this is Alex from Innotel Labs. This is a short check-in, not a sales call. ' +
      'On a scale of one to ten, how likely are you to recommend us, and what is the main reason for that number? ' +
      'Is there anything about the phones that has been annoying you lately?',
    tips: [
      'Ask for the reason behind the score, not just the score.',
      'Write down the complaint in the customer\'s words.',
      'Anything below seven is a follow-up task, not a data point.',
    ],
  },
];

export const templateById = (id) => TEMPLATES.find((entry) => entry.id === id) || null;

/* ------------------------------------------------------------------ views -- */

export const campaignView = (row) => ({
  id: row.id,
  name: row.name,
  goal: row.goal,
  template: row.template,
  agentId: row.agent_id || '',
  agentName: row.agent_name || '',
  // The workflow in the Voice Agent GUI this campaign's calls run. In this
  // tree a campaign dials through its voice agent, so the workflow comes from
  // that agent rather than a second column on the campaign.
  workflowId: row.agent_workflow_id || row.dograh_workflow_id || '',
  script: row.script,
  status: row.status,
  dailyLimit: row.daily_limit,
  gradeThreshold: row.grade_threshold,
  dialerExtension: row.dialer_extension || '',
  reportEmail: row.report_email || '',
  reportSentAt: row.report_sent_at || null,
  createdBy: row.created_by,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  lastRunAt: row.last_run_at || null,
  counts: {
    total: row.total ?? 0,
    queued: row.queued ?? 0,
    calling: row.calling ?? 0,
    completed: row.completed ?? 0,
    failed: row.failed ?? 0,
    skipped: row.skipped ?? 0,
    blocked: row.blocked ?? 0,
    // Contacts at or above the campaign's own grade threshold.
    leads: row.leads ?? 0,
  },
  avgGrade: row.avg_grade === null || row.avg_grade === undefined ? null : Math.round(row.avg_grade),
});

export const contactView = (row) => {
  let reasons = [];
  try {
    const parsed = JSON.parse(row.reasons || '[]');
    reasons = Array.isArray(parsed) ? parsed : [];
  } catch {
    reasons = [];
  }
  return {
    id: row.id,
    campaignId: row.campaign_id,
    name: row.name,
    number: row.e164 ? formatNumber(row.e164) : '',
    e164: row.e164,
    email: row.email,
    notes: row.notes,
    status: row.status,
    attempts: row.attempts,
    outcome: row.outcome,
    grade: row.grade,
    reasons,
    transcript: row.transcript,
    durationSec: row.duration_sec,
    calledAt: row.called_at,
    createdAt: row.created_at,
    siteName: row.site_name || '',
  };
};

/* ------------------------------------------------------------------ lines -- */

/**
 * The line a campaign should ring when it does not name one.
 *
 * Extension order is not a good proxy for "somebody is there": a fax adaptor at
 * 101 would win over a registered desk phone at 102 simply because it sorts
 * first, and the click-to-call then rang nothing. Take the first line the switch
 * can see and fall back to the old order when it cannot see any of them.
 */
/**
 * Until now a campaign with no dialer line took the lowest registered extension,
 * and a fax line is registered and sorts early: the click-to-call rang the fax
 * machine while the console promised a call, so nobody was on the line to be
 * connected and the contact sat in `calling`. A dialer has to be a line a person
 * answers, so only unambiguous voice lines are picked; `auto` stays out because
 * the machine at the other end may be a fax, and `fax` obviously so. An operator
 * can still name one by hand.
 */
export const dialerCandidates = (rows) =>
  rows.filter((row) => String(row.fax_mode || 'voice') === 'voice');

export const pickDialer = (lines, isUp) =>
  (lines.find((line) => isUp(line.extension)) || lines[0])?.extension || '';

/* --------------------------------------------------------------- contacts -- */

/**
 * Import a pasted list. Accepts `Name, +1 415 555 0123` per line, or columns
 * separated by tabs, commas or semicolons; the first column that parses as a
 * phone number wins, and anything before it is the name.
 *
 * Dedupe is the point: a list imported twice must not dial anyone twice, so the
 * unique index on (campaign, number) is what actually enforces it and the reply
 * reports what it did rather than claiming a clean import.
 */
export function importContacts(campaignId, text) {
  const report = { added: 0, duplicates: 0, optedOut: 0, invalid: 0, skipped: [] };
  const existing = new Set(
    db_.all('SELECT e164 FROM campaign_contacts WHERE campaign_id = ?', [campaignId]).map((r) => r.e164)
  );
  const optouts = new Set(db_.all('SELECT e164 FROM optouts').map((r) => r.e164));

  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const parts = line.split(/\t|,|;/).map((part) => part.trim()).filter((part) => part !== '');
    if (!parts.length) continue;

    let e164 = '';
    let name = '';
    let email = '';
    for (const part of parts) {
      if (part.includes('@') && !email) {
        email = part.toLowerCase();
        continue;
      }
      if (!e164) {
        const parsed = normalizeNumber(part, { defaultCountry: config.defaultCountry });
        if (parsed.ok) {
          e164 = parsed.e164;
          continue;
        }
        /* not a number: it is part of the name */
      }
      name = name ? `${name} ${part}` : part;
    }

    if (!e164) {
      report.invalid += 1;
      if (report.skipped.length < 8) report.skipped.push(line.slice(0, 60));
      continue;
    }
    if (optouts.has(e164)) {
      report.optedOut += 1;
      continue;
    }
    if (existing.has(e164)) {
      report.duplicates += 1;
      continue;
    }

    db_.run(
      `INSERT INTO campaign_contacts (id, campaign_id, name, e164, email)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT (campaign_id, e164) DO NOTHING`,
      [newId('cc_'), campaignId, name.slice(0, 120), e164, email.slice(0, 160)]
    );
    existing.add(e164);
    report.added += 1;
  }

  return report;
}

/**
 * Claim the next batch. A contact is claimed by being moved to `calling` in the
 * same statement that selects it, so two runs can never dial the same person.
 * Claims older than the stale window are released first: a crashed run must not
 * strand a list forever.
 */
export function claimBatch(campaignId, limit, staleMinutes = 30) {
  const staleBefore = new Date(Date.now() - staleMinutes * 60_000).toISOString();
  db_.run(
    `UPDATE campaign_contacts SET status = 'queued'
      WHERE campaign_id = ? AND status = 'calling' AND (called_at IS NULL OR called_at < ?)`,
    [campaignId, staleBefore]
  );

  const rows = db_.all(
    `SELECT * FROM campaign_contacts
      WHERE campaign_id = ? AND status = 'queued'
      ORDER BY created_at LIMIT ?`,
    [campaignId, limit]
  );
  const stamp = now();
  for (const contact of rows) {
    db_.run(
      `UPDATE campaign_contacts SET status = 'calling', attempts = attempts + 1, called_at = ? WHERE id = ?`,
      [stamp, contact.id]
    );
  }
  db_.run('UPDATE campaigns SET last_run_at = ?, updated_at = ? WHERE id = ?', [stamp, stamp, campaignId]);
  return rows.map((contact) => contactView({ ...contact, status: 'calling', attempts: contact.attempts + 1, called_at: stamp }));
}

/**
 * How the platform scores a call when no model is configured. Deliberately
 * simple and visible: it exists so the pipeline still produces a defensible
 * report instead of an empty column, and the report says which one ran.
 */
const RULE_GRADES = {
  interested: 85,
  callback: 65,
  'not-interested': 25,
  'wrong-number': 5,
  'do-not-call': 0,
  voicemail: 15,
  'no-answer': 10,
  busy: 10,
  failed: 0,
};

const POSITIVE_SIGNALS = [
  [/\b(budget|approved|decision|quote|proposal)\b/i, 6, 'Discussed commercial detail'],
  [/\b(next week|thursday|friday|monday|tuesday|wednesday|tomorrow)\b/i, 5, 'Named a specific time'],
  [/\b(email|send me|invite|calendar)\b/i, 4, 'Agreed to receive something'],
  [/\b(interesting|sounds good|yes|go ahead|tell me more)\b/i, 4, 'Responded positively'],
  [/\b(cancel|already have|not interested|remove|stop calling)\b/i, -12, 'Said no or asked to stop'],
  [/\b(complaint|angry|unhappy|frustrated)\b/i, -8, 'Raised a complaint'],
];

export function ruleGrade({ outcome, transcript = '', durationSec = 0 }) {
  const base = RULE_GRADES[outcome] ?? 20;
  const reasons = [];
  let score = base;

  if (transcript) {
    for (const [pattern, points, reason] of POSITIVE_SIGNALS) {
      if (pattern.test(transcript)) {
        score += points;
        reasons.push(reason);
      }
    }
  }
  if (durationSec >= 120) {
    score += 5;
    reasons.push('Conversation lasted two minutes or more');
  }
  if (durationSec > 0 && durationSec < 20 && outcome === 'interested') {
    // A 15-second "yes" is not a qualified lead; it is a hang-up with manners.
    score -= 15;
    reasons.push('Very short call for a positive outcome');
  }

  const grade = Math.max(0, Math.min(100, Math.round(score)));
  if (!reasons.length) reasons.push(`Disposition: ${outcome || 'not recorded'}`);
  return { grade, reasons, summary: '', nextStep: '', by: 'rules' };
}

/**
 * Grade one call against the campaign's goal. The model is asked for a score,
 * the reasons that justify it, and the next step; anything it cannot do falls
 * back to the rule grader, so a campaign is never left ungraded because the
 * gateway was slow.
 */
export async function gradeContact({ campaign, contact }) {
  const fallback = ruleGrade({
    outcome: contact.outcome,
    transcript: contact.transcript,
    durationSec: contact.duration_sec,
  });

  if (!aiConfigured()) return fallback;

  const result = await chatJson({
    maxTokens: 600,
    temperature: 0.1,
    messages: [
      {
        role: 'system',
        content:
          'You grade outbound sales calls for a business telephony provider. ' +
          'You return JSON with: grade (0-100 integer), reasons (array of up to 4 short strings), ' +
          'summary (one sentence), nextStep (one short imperative sentence). ' +
          'Be strict: interest without a concrete next step is not a lead. ' +
          'If the customer asked not to be called again, the grade must be 0.',
      },
      {
        role: 'user',
        content:
          `Campaign: ${campaign.name}\n` +
          `Goal: ${campaign.goal}\n` +
          `Script the agent followed:\n${campaign.script}\n\n` +
          `Disposition recorded by the agent: ${contact.outcome || 'none'}\n` +
          `Call length: ${contact.duration_sec || 0} seconds\n` +
          `Transcript:\n${(contact.transcript || '(no transcript)').slice(0, 6000)}`,
      },
    ],
  });

  if (!result.ok) return { ...fallback, by: 'rules', error: result.error };
  const value = result.value || {};
  const grade = Number(value.grade);
  if (!Number.isFinite(grade)) return { ...fallback, by: 'rules', error: 'ai_ungraded' };

  const reasons = Array.isArray(value.reasons)
    ? value.reasons.filter((reason) => typeof reason === 'string').slice(0, 4)
    : fallback.reasons;

  return {
    grade: Math.max(0, Math.min(100, Math.round(grade))),
    reasons: reasons.length ? reasons : fallback.reasons,
    summary: typeof value.summary === 'string' ? value.summary.slice(0, 300) : '',
    nextStep: typeof value.nextStep === 'string' ? value.nextStep.slice(0, 200) : '',
    by: 'ai',
    model: result.model || null,
  };
}

/** Record what happened and grade it in one step, so a route cannot forget. */
export async function finishContact(contactId, { status, outcome, transcript, durationSec } = {}) {
  const contact = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [contactId]);
  if (!contact) return null;
  const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [contact.campaign_id]);
  if (!campaign) return null;

  const nextStatus = status || 'completed';
  db_.run(
    `UPDATE campaign_contacts
        SET status = ?, outcome = ?, transcript = ?, duration_sec = ?
      WHERE id = ?`,
    [
      ['queued', 'calling', 'completed', 'failed', 'skipped', 'do_not_call'].includes(nextStatus) ? nextStatus : 'completed',
      String(outcome || '').slice(0, 40),
      String(transcript || '').slice(0, 20000),
      Math.max(0, Math.min(86_400, Number(durationSec) || 0)),
      contact.id,
    ]
  );

  const fresh = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [contact.id]);
  // A do-not-call is not graded; it is honored, and the number is added to the
  // platform-wide opt-out list so no future campaign can dial it either.
  if (nextStatus === 'do_not_call' || outcome === 'do-not-call') {
    db_.run(
      'INSERT INTO optouts (e164, reason) VALUES (?, ?) ON CONFLICT (e164) DO NOTHING',
      [fresh.e164, `Campaign: ${campaign.name}`]
    );
    db_.run("UPDATE campaign_contacts SET status = 'do_not_call', grade = 0, reasons = ? WHERE id = ?", [
      JSON.stringify(['Customer asked not to be called again']),
      fresh.id,
    ]);
    return contactView(db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [fresh.id]));
  }

  if (nextStatus === 'failed' || nextStatus === 'skipped') {
    return contactView(fresh);
  }

  const graded = await gradeContact({ campaign, contact: fresh });
  db_.run('UPDATE campaign_contacts SET grade = ?, reasons = ? WHERE id = ?', [
    graded.grade,
    JSON.stringify(graded.reasons.concat(graded.nextStep ? [graded.nextStep] : [])),
    fresh.id,
  ]);
  return contactView(db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [fresh.id]));
}

/* ---------------------------------------------------------------- totals -- */

export function campaignTotals(campaignId) {
  const contacts = db_.all('SELECT * FROM campaign_contacts WHERE campaign_id = ?', [campaignId]);
  const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
  const threshold = campaign?.grade_threshold ?? 60;

  const byOutcome = {};
  for (const contact of contacts) {
    if (contact.status !== 'completed') continue;
    const key = contact.outcome || 'unrecorded';
    byOutcome[key] = (byOutcome[key] || 0) + 1;
  }

  // A do-not-call is counted, but never averaged: it was not a conversation,
  // and a zero in the average would make a good campaign look bad.
  const graded = contacts.filter(
    (contact) => contact.grade !== null && contact.grade !== undefined && contact.status !== 'do_not_call'
  );
  const average = graded.length ? graded.reduce((sum, c) => sum + Number(c.grade), 0) / graded.length : 0;
  const leads = graded.filter((contact) => Number(contact.grade) >= threshold);
  const talked = contacts.filter((contact) => contact.status === 'completed' && (contact.duration_sec || 0) > 0);
  const totalSeconds = talked.reduce((sum, contact) => sum + Number(contact.duration_sec || 0), 0);

  // Reason tallies: what the grader said most often is the campaign's lesson.
  const reasonCounts = new Map();
  for (const contact of graded) {
    let reasons = [];
    try {
      reasons = JSON.parse(contact.reasons || '[]');
    } catch {
      reasons = [];
    }
    for (const reason of reasons) {
      if (typeof reason !== 'string' || !reason) continue;
      reasonCounts.set(reason, (reasonCounts.get(reason) || 0) + 1);
    }
  }
  const topReasons = [...reasonCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([reason, count]) => ({ reason, count }));

  return {
    campaign: campaign?.name || '',
    goal: campaign?.goal || '',
    threshold,
    contacts: contacts.length,
    dialed: contacts.filter((c) => (c.attempts || 0) > 0).length,
    completed: contacts.filter((c) => c.status === 'completed').length,
    queued: contacts.filter((c) => c.status === 'queued').length,
    blocked: contacts.filter((c) => c.status === 'do_not_call').length,
    leads: leads.length,
    averageGrade: Math.round(average),
    totalTalkSeconds: totalSeconds,
    byOutcome: Object.entries(byOutcome)
      .sort((a, b) => b[1] - a[1])
      .map(([outcome, count]) => ({ outcome, count })),
    topReasons,
    leaders: leads
      .sort((a, b) => Number(b.grade) - Number(a.grade))
      .slice(0, 10)
      .map((contact) => ({
        name: contact.name || formatNumber(contact.e164),
        number: formatNumber(contact.e164),
        grade: Number(contact.grade),
        outcome: contact.outcome,
      })),
  };
}

/* ---------------------------------------------------------------- report -- */

const duration = (seconds) => {
  const total = Math.round(Number(seconds) || 0);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (hours) return `${hours}h ${minutes}m`;
  return `${minutes}m ${total % 60}s`;
};

/**
 * A closing summary written from the totals, not from individual transcripts:
 * it is the paragraph a manager reads before the numbers.
 */
async function reportNarrative(totals) {
  const shape =
    `${totals.campaign}: ${totals.dialed} calls placed, ${totals.completed} completed, ` +
    `${totals.leads} at or above the ${totals.threshold} grade threshold, ` +
    `average grade ${totals.averageGrade}, ${duration(totals.totalTalkSeconds)} of talk time. ` +
    `Goal: ${totals.goal}`;

  if (!aiConfigured()) {
    return {
      ok: false,
      text:
        `${shape}\n\n` +
        (totals.byOutcome.length
          ? `Dispositions: ${totals.byOutcome.map((entry) => `${entry.outcome} ${entry.count}`).join(', ')}.`
          : 'No dispositions recorded yet.'),
    };
  }

  const result = await chatJson({
    maxTokens: 500,
    temperature: 0.3,
    messages: [
      {
        role: 'system',
        content:
          'You write the executive summary of an outbound call campaign for its operator. ' +
          'Return JSON: headline (one sentence), findings (array of up to 4 short strings), ' +
          'recommendation (one short paragraph). Be concrete, use the numbers given, do not invent any.',
      },
      {
        role: 'user',
        content: JSON.stringify({
          campaign: totals.campaign,
          goal: totals.goal,
          contacts: totals.contacts,
          dialed: totals.dialed,
          completed: totals.completed,
          leads: totals.leads,
          averageGrade: totals.averageGrade,
          talkTimeSeconds: totals.totalTalkSeconds,
          dispositions: totals.byOutcome,
          recurringReasons: totals.topReasons,
        }),
      },
    ],
  });

  if (!result.ok) return { ok: false, text: shape };
  const value = result.value || {};
  const findings = Array.isArray(value.findings) ? value.findings.filter((f) => typeof f === 'string') : [];
  return {
    ok: true,
    headline: typeof value.headline === 'string' ? value.headline : '',
    findings,
    recommendation: typeof value.recommendation === 'string' ? value.recommendation : '',
    text: [
      typeof value.headline === 'string' ? value.headline : '',
      ...findings.map((finding) => `- ${finding}`),
      typeof value.recommendation === 'string' ? `\n${value.recommendation}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** The PDF: numbers first, then the narrative, then the lead list. */
function renderPdf(totals, narrative, generatedAt, by) {
  const blocks = [
    { style: 'title', text: 'Campaign report' },
    { style: 'heading', text: totals.campaign },
    { style: 'body', text: `Goal: ${totals.goal || 'not stated'}` },
    { style: 'fine', text: `Generated ${generatedAt} by ${by || 'telno'}` },
    { style: 'space', size: 10 },
    { style: 'rule' },
    { style: 'heading', text: 'Results' },
    { style: 'mono', text: row(['Contacts', 'Dialed', 'Completed', 'Leads'], [14, 10, 12, 10]) },
    {
      style: 'mono',
      text: row(
        [String(totals.contacts), String(totals.dialed), String(totals.completed), String(totals.leads)],
        [14, 10, 12, 10]
      ),
    },
    { style: 'space', size: 6 },
    { style: 'body', text: `Average grade: ${totals.averageGrade} (lead threshold ${totals.threshold})` },
    { style: 'body', text: `Talk time: ${duration(totals.totalTalkSeconds)}` },
    { style: 'space', size: 6 },
    { style: 'heading', text: 'Dispositions' },
  ];

  if (totals.byOutcome.length) {
    blocks.push({ style: 'mono', text: row(['Outcome', 'Calls', 'Share'], [22, 8, 8]) });
    for (const entry of totals.byOutcome) {
      const share = totals.completed ? Math.round((entry.count / totals.completed) * 100) : 0;
      blocks.push({
        style: 'mono',
        text: row([entry.outcome, String(entry.count), `${share}%`], [22, 8, 8]),
      });
    }
  } else {
    blocks.push({ style: 'body', text: 'No completed calls yet.' });
  }

  blocks.push({ style: 'space', size: 8 }, { style: 'rule' }, { style: 'heading', text: 'Summary' });
  for (const line of String(narrative.text || '').split('\n')) {
    blocks.push({ style: 'body', text: line || ' ' });
  }

  if (totals.topReasons.length) {
    blocks.push({ style: 'space', size: 8 }, { style: 'heading', text: 'What the grader saw most' });
    for (const entry of totals.topReasons) {
      blocks.push({ style: 'body', text: `${entry.count} x ${entry.reason}` });
    }
  }

  if (totals.leaders.length) {
    blocks.push({ style: 'space', size: 8 }, { style: 'heading', text: 'Top graded calls' });
    blocks.push({ style: 'mono', text: row(['Grade', 'Name', 'Number', 'Outcome'], [6, 22, 17, 14]) });
    for (const lead of totals.leaders) {
      blocks.push({
        style: 'mono',
        text: row([String(lead.grade), lead.name, lead.number, lead.outcome || '-'], [6, 22, 17, 14]),
      });
    }
  }

  return buildPdf(blocks, { footer: `${totals.campaign} - Telno campaign report` });
}

const escapeHtml = (text) =>
  String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** The email body: the same report, readable without opening the attachment. */
function renderHtml(totals, narrative) {
  const outcomeRows = totals.byOutcome.length
    ? totals.byOutcome
        .map(
          (entry) =>
            `<tr><td style="padding:6px 0;border-bottom:1px solid #eef0f4">${escapeHtml(entry.outcome)}</td>` +
            `<td style="padding:6px 0;border-bottom:1px solid #eef0f4;text-align:right">${entry.count}</td></tr>`
        )
        .join('')
    : '<tr><td colspan="2" style="padding:6px 0;color:#6b7280">No completed calls yet.</td></tr>';

  return `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f6f7f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#111827">
  <div style="max-width:640px;margin:0 auto;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e5e7eb">
    <div style="padding:22px 26px;background:#0b1020;color:#ffffff">
      <div style="font-size:12px;letter-spacing:.14em;text-transform:uppercase;color:#9aa4b2">Telno campaign report</div>
      <div style="font-size:22px;font-weight:650;margin-top:6px">${escapeHtml(totals.campaign)}</div>
      <div style="font-size:13px;color:#c7cdd6;margin-top:4px">${escapeHtml(totals.goal)}</div>
    </div>
    <div style="padding:24px 26px">
      <table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px">
        <tr>
          <td style="padding:10px;background:#f8fafc;border-radius:8px;text-align:center">
            <div style="font-size:22px;font-weight:650">${totals.dialed}</div>
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.08em">Dialed</div>
          </td>
          <td style="width:8px"></td>
          <td style="padding:10px;background:#f8fafc;border-radius:8px;text-align:center">
            <div style="font-size:22px;font-weight:650">${totals.completed}</div>
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.08em">Completed</div>
          </td>
          <td style="width:8px"></td>
          <td style="padding:10px;background:#f8fafc;border-radius:8px;text-align:center">
            <div style="font-size:22px;font-weight:650">${totals.leads}</div>
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.08em">Leads</div>
          </td>
          <td style="width:8px"></td>
          <td style="padding:10px;background:#f8fafc;border-radius:8px;text-align:center">
            <div style="font-size:22px;font-weight:650">${totals.averageGrade}</div>
            <div style="font-size:11px;color:#6b7280;text-transform:uppercase;letter-spacing:.08em">Avg grade</div>
          </td>
        </tr>
      </table>

      <h2 style="font-size:15px;margin:24px 0 8px">Summary</h2>
      <div style="font-size:14px;line-height:1.55;color:#1f2937;white-space:pre-line">${escapeHtml(narrative.text || '')}</div>

      <h2 style="font-size:15px;margin:24px 0 8px">Dispositions</h2>
      <table role="presentation" width="100%" style="border-collapse:collapse;font-size:14px">${outcomeRows}</table>

      <p style="font-size:12px;color:#6b7280;margin-top:24px">
        The full report is attached as a PDF. Talk time: ${duration(totals.totalTalkSeconds)}.
        Lead threshold: grade ${totals.threshold} or above.
      </p>
    </div>
    <div style="padding:16px 26px;background:#f8fafc;border-top:1px solid #e5e7eb;font-size:11px;color:#6b7280">
      Telno by Innotel Labs - outbound marketing report
    </div>
  </div>
</body></html>`;
}

/**
 * Build, store and (optionally) email the report. The stored row is the
 * receipt: bytes on the data volume so the same report can be downloaded later,
 * and the provider that carried it so a delivery problem is traceable.
 */
export async function generateReport(campaignId, { email = '', actor = 'system' } = {}) {
  const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [campaignId]);
  if (!campaign) return null;

  const totals = campaignTotals(campaignId);
  const narrative = await reportNarrative(totals);
  const generatedAt = new Date().toLocaleString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  const pdf = renderPdf(totals, narrative, generatedAt, actor);
  const html = renderHtml(totals, narrative);

  const id = newId('rpt_');
  const file = `${campaign.id}-${id}.pdf`;
  db_.run(
    `INSERT INTO campaign_reports (id, campaign_id, created_by, totals, file, bytes)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [id, campaignId, actor, JSON.stringify({ ...totals, narrative: narrative.text, gradedBy: narrative.ok ? 'ai' : 'rules' }), file, pdf.length]
  );

  let delivery = { delivered: false, channel: 'none', error: 'no_recipient' };
  if (email) {
    delivery = await deliverNotice({
      to: email,
      subject: `Campaign report: ${campaign.name} - ${totals.leads} leads from ${totals.dialed} calls`,
      text:
        `${totals.campaign}\n\n${narrative.text}\n\n` +
        `Dialed ${totals.dialed}, completed ${totals.completed}, ${totals.leads} leads, ` +
        `average grade ${totals.averageGrade}. The full report is attached.\n`,
      html,
      attachments: [
        {
          filename: `${String(campaign.name).replace(/[^\w.-]+/g, '-').slice(0, 60) || 'campaign'}-report.pdf`,
          contentType: 'application/pdf',
          content: pdf,
        },
      ],
    });
  }

  db_.run('UPDATE campaign_reports SET sent_to = ?, delivered = ?, provider = ?, error = ? WHERE id = ?', [
    email || '',
    delivery.delivered ? 1 : 0,
    delivery.channel || delivery.provider || '',
    delivery.error || '',
    id,
  ]);

  return {
    id,
    campaignId,
    file,
    bytes: pdf.length,
    totals,
    narrative,
    generatedAt,
    pdf,
    delivery,
  };
}

/**
 * Rebuild the PDF from a stored report row. The stored numbers are the record,
 * so a download months later shows what was emailed, not what the campaign looks
 * like now.
 */
export function rebuildPdf(storedTotals, campaignName = 'Campaign', by = 'telno') {
  let stored = {};
  try {
    stored = JSON.parse(storedTotals || '{}');
  } catch {
    stored = {};
  }
  const totals = {
    campaign: stored.campaign || campaignName,
    goal: stored.goal || '',
    threshold: stored.threshold ?? 60,
    contacts: stored.contacts ?? 0,
    dialed: stored.dialed ?? 0,
    completed: stored.completed ?? 0,
    leads: stored.leads ?? 0,
    averageGrade: stored.averageGrade ?? 0,
    totalTalkSeconds: stored.totalTalkSeconds ?? 0,
    byOutcome: Array.isArray(stored.byOutcome) ? stored.byOutcome : [],
    topReasons: Array.isArray(stored.topReasons) ? stored.topReasons : [],
    leaders: Array.isArray(stored.leaders) ? stored.leaders : [],
  };
  const narrative = { text: stored.narrative || '' };
  const generatedAt = new Date().toLocaleString('en-US', {
    month: '2-digit',
    day: '2-digit',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return renderPdf(totals, narrative, generatedAt, by);
}

/** The report a download route serves: bytes are rebuilt, never stored twice. */
export function reportRow(id) {
  return db_.get('SELECT * FROM campaign_reports WHERE id = ?', [id]) || null;
}

/* ------------------------------------------------------------- AI dialer -- */

/**
 * An AI campaign dials itself.
 *
 * The switch still places the call, because that is where the trunk and the
 * caller ID live; the agent then does the talking. For that, Dograh needs a run
 * before the channel exists, and the channel has to enter Stasis naming that
 * run — which is why the two steps below are one function and not two routes.
 *
 * The caller ID is the number on the customer's account, never the extension:
 * an extension is an internal short number and a carrier refuses it.
 */

// A contact is dialled at most this many times. A person who did not answer is
// worth another ring tomorrow; a number that refuses five times is not.
const RETRY_LIMIT = 3;
// Dograh caps a run at 20 minutes. A run still open past this is a call that
// ended without the run noticing, and holding the contact in `calling` would
// stop the campaign for good.
const RUN_TIMEOUT_MS = 25 * 60 * 1000;

const safeName = (name) =>
  String(name || 'x')
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .slice(0, 64) || 'x';

/**
 * Originates in flight, by the Dograh run id the switch echoes back.
 *
 * A call nobody answers is over in about half a minute, but Dograh keeps the
 * run `initialized` and the run API does not report that state, so the contact
 * stayed in `calling` until the long backstop. The switch itself does say: an
 * asynchronous Originate answers with an `OriginateResponse` event, and a
 * `Failure` there means the call never connected. That is the real signal.
 *
 * The event's ActionID is the AMI client's own counter, not the one passed to
 * Originate, so the run id in the event's `Data` is what names the call.
 */
const pendingDials = new Map();
let dialWatchInstalled = false;

/** How long an originate may stay unanswered before its entry is forgotten. */
const DIAL_TRACK_MS = 5 * 60 * 1000;

/** The run a failed originate was placed for, as the switch echoes it. */
const runIdFromEvent = (msg) => /workflow_run_id=(\d+)/.exec(String(msg.Data || ''))?.[1] || '';

/** Asterisk cause codes: 17 is user busy, 18 and 19 mean no answer. */
const originateOutcome = (msg) => (String(msg.Reason || msg.FailureReason || '') === '17' ? 'busy' : 'no-answer');

/**
 * Close a call the switch could not connect: another ring tomorrow while the
 * retries last, then a failed contact, so the campaign moves on either way.
 */
function settleFailedDial(runId, msg) {
  const dial = pendingDials.get(runId);
  if (!dial) return;
  pendingDials.delete(runId);

  const contact = db_.get('SELECT * FROM campaign_contacts WHERE id = ?', [dial.contactId]);
  // A settled call has no run id any more, and a re-queued one has moved on:
  // a late event must not touch either of them.
  if (!contact || contact.status !== 'calling' || Number(contact.dograh_run_id) !== Number(runId)) return;
  const outcome = originateOutcome(msg);

  if ((contact.attempts || 0) < RETRY_LIMIT) {
    db_.run("UPDATE campaign_contacts SET status = 'queued', dograh_run_id = NULL WHERE id = ?", [contact.id]);
    console.log(`[marketing] ${contact.e164} did not answer (${outcome}); queued for another attempt`);
    return;
  }

  void finishContact(contact.id, { status: 'failed', outcome, transcript: '', durationSec: 0 })
    .then(() => db_.run('UPDATE campaign_contacts SET dograh_run_id = NULL WHERE id = ?', [contact.id]))
    .catch((err) => console.error(`[marketing] closing ${contact.id} failed: ${err.message}`));
  console.log(`[marketing] ${contact.e164} did not answer (${outcome}); no attempts left`);
}

/** Follow the switch's answer for every call this campaign dials. */
function watchDialResults() {
  if (dialWatchInstalled) return;
  dialWatchInstalled = true;
  ami().on('event', (msg) => {
    if (msg.Event !== 'OriginateResponse') return;
    if (String(msg.Response || '').toLowerCase() === 'success') return;
    const runId = runIdFromEvent(msg);
    if (!runId) return;
    settleFailedDial(runId, msg);
  });
}

/**
 * Agents synced before the provider stamp existed produce silent calls: Dograh
 * refuses the run because the provider is missing, and the line connects to
 * nothing. Stamp the workflow that already exists rather than rebuilding the
 * agent, so a greeting edited in Dograh survives the repair.
 */
export async function stampAgentProviders() {
  if (!dograhConnection().configured) return { checked: 0, stamped: 0 };
  const agents = db_.all(
    `SELECT DISTINCT a.id, a.name, a.dograh_workflow_id FROM voice_agents a
       JOIN campaigns c ON c.agent_id = a.id
      WHERE COALESCE(a.dograh_workflow_id, 0) <> 0`
  );
  let stamped = 0;
  for (const agent of agents) {
    try {
      const result = await ensureWorkflowProvider(agent.dograh_workflow_id);
      if (result.changed) {
        stamped += 1;
        console.log(`[marketing] stamped provider=ari on ${agent.name} (workflow ${agent.dograh_workflow_id})`);
      }
    } catch (err) {
      console.error(`[marketing] could not stamp workflow ${agent.dograh_workflow_id}: ${err.message}`);
    }
  }
  return { checked: agents.length, stamped };
}

/** The agent behind a campaign, when it has one that runs in Dograh. */
export function campaignAgent(campaign) {
  if (!campaign?.agent_id) return null;
  return db_.get('SELECT * FROM voice_agents WHERE id = ?', [campaign.agent_id]) || null;
}

/**
 * The number the called party sees: one on the account, not the extension.
 *
 * The line's own number is a fallback for an account that owns none, and the
 * trunk's verified number is the last resort, because a carrier answers 503 to
 * a caller ID it cannot match.
 */
export function campaignCallerId(campaign) {
  const numberFor = (accountId) =>
    accountId
      ? db_.get(
          `SELECT e164 FROM numbers
            WHERE account_id = ? AND status = 'active'
            ORDER BY CASE fax_mode WHEN 'voice' THEN 0 ELSE 1 END, e164 LIMIT 1`,
          [accountId]
        )?.e164 || ''
      : '';
  const owner = db_.get('SELECT id FROM accounts WHERE email = ?', [campaign.created_by])?.id || '';
  const dialerOwner = campaign.dialer_extension
    ? db_.get('SELECT account_id FROM extensions WHERE extension = ?', [campaign.dialer_extension])?.account_id || ''
    : '';
  const trunk = db_.get('SELECT from_user FROM trunks WHERE enabled = 1 ORDER BY name LIMIT 1');
  return String(numberFor(owner) || numberFor(dialerOwner) || trunk?.from_user || '').replace(/\D/g, '');
}

/**
 * Place one AI call. Returns null when the campaign has no agent in Dograh, so
 * the caller keeps its handset-first path unchanged.
 */
export async function placeAiCall(contact, campaign) {
  const agent = campaignAgent(campaign);
  if (!agent?.dograh_workflow_id) return null;
  if (config.telephony.simulate) {
    return { ok: false, statusCode: 503, error: 'The switch is simulated, so an AI call cannot be placed' };
  }
  const connection = dograhConnection();
  if (!connection.configured) {
    return { ok: false, statusCode: 409, error: 'Dograh is not connected, so the agent cannot take the call' };
  }
  if (!connection.stasisApp) {
    return {
      ok: false,
      statusCode: 409,
      error: 'The Stasis application name is not set, so the switch has nowhere to hand the call',
    };
  }

  const digits = String(contact.e164 || '').replace(/\D/g, '');
  if (digits.length < 10) return { ok: false, statusCode: 400, error: 'This contact has no dialable number' };
  const callerId = campaignCallerId(campaign);
  if (!callerId) {
    return { ok: false, statusCode: 400, error: 'No number on the account can be shown as this campaign\'s caller ID' };
  }
  const trunk = db_.get('SELECT name FROM trunks WHERE enabled = 1 ORDER BY name LIMIT 1');
  if (!trunk) return { ok: false, statusCode: 400, error: 'No trunk is enabled, so there is no route to the carrier' };
  if (!ami().connected) {
    return { ok: false, statusCode: 503, error: 'The switch is not connected over AMI, so the call was not placed' };
  }

  let run;
  try {
    run = await createWorkflowRun(agent.dograh_workflow_id, {
      name: `Campaign ${campaign.name} — ${contact.e164}`.slice(0, 120),
      mode: 'ari',
    });
  } catch (err) {
    return { ok: false, statusCode: 502, error: `Dograh did not create the run: ${err.message}` };
  }

  const actionId = `campaign-${contact.id.slice(-8)}-${Date.now()}`;
  // Registered before the action goes out: a refusal can come back faster than
  // the reply to the action, and an event with no entry would be dropped.
  pendingDials.set(String(run.id), { contactId: contact.id, at: Date.now() });
  let response;
  try {
    response = await ami().send('Originate', {
      Channel: `PJSIP/${digits}@trunk-${safeName(trunk.name)}-endpoint`,
      Application: 'Stasis',
      Data: `${connection.stasisApp},workflow_id=${agent.dograh_workflow_id},workflow_run_id=${run.id}`,
      CallerID: `"${String(campaign.name).replace(/["<>]/g, '').slice(0, 40)}" <${callerId}>`,
      Async: 'true',
      ActionID: actionId,
    });
  } catch (err) {
    pendingDials.delete(String(run.id));
    return { ok: false, statusCode: 502, error: `The switch refused the call: ${err.message}` };
  }
  if (!response) {
    pendingDials.delete(String(run.id));
    return { ok: false, statusCode: 503, error: 'The switch did not answer the originate request' };
  }
  if (response.Response === 'Error') {
    pendingDials.delete(String(run.id));
    return { ok: false, statusCode: 502, error: response.Message || 'The switch refused the call' };
  }

  const stamp = now();
  db_.run(
    "UPDATE campaign_contacts SET status = 'calling', attempts = attempts + 1, called_at = ?, dograh_run_id = ? WHERE id = ?",
    [stamp, run.id, contact.id]
  );
  db_.run('UPDATE campaigns SET last_run_at = ?, updated_at = ? WHERE id = ?', [stamp, stamp, campaign.id]);
  return { ok: true, runId: run.id, callerId };
}

/**
 * A turn that is only a JSON object is the agent's own bookkeeping — the run's
 * tool result (`{"status": "done"}`) arrives in the conversation stream and is
 * not something the caller said. Left in, it reads as a contact turn and the
 * grader scores it.
 */
const isToolArtifact = (text) => {
  const trimmed = String(text || '').trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    return typeof JSON.parse(trimmed) === 'object';
  } catch {
    return false;
  }
};

/** The conversation Dograh keeps on the run, one line per turn. */
export function transcriptFromRun(detail) {
  const conversation = Array.isArray(detail?.logs?.conversation) ? detail.logs.conversation : [];
  return conversation
    .filter((turn) => turn && typeof turn.content === 'string' && turn.content.trim())
    .filter((turn) => !isToolArtifact(turn.content))
    .map((turn) => `${turn.role === 'assistant' ? 'Agent' : 'Contact'}: ${turn.content.trim()}`)
    .join('\n')
    .slice(0, 20000);
}

/**
 * What the call sounded like, as the disposition the grader reads.
 *
 * This is a first reading, not a verdict: the model grades the transcript and
 * can score a lukewarm "interested" low. It exists so a call that never needed
 * a model still lands in a bucket the report can count.
 */
export function outcomeFromTranscript(transcript) {
  const text = String(transcript || '');
  if (!text) return 'no-answer';
  // Only the customer's turns decide the disposition. The agent names days and
  // offers a review on every call, so its own words read as a callback always.
  const turns = text
    .split('\n')
    .filter((line) => /^Contact:/i.test(line))
    .map((line) => line.replace(/^Contact:\s*/i, '').trim())
    .filter(Boolean);
  const said = turns.length ? turns.join('\n') : text;
  if (/\b(stop calling|do not call|don'?t call|remove me|take me off)\b/i.test(said)) return 'do-not-call';
  if (/\b(wrong number|no one by that name|nobody by that name)\b/i.test(said)) return 'wrong-number';
  if (/\b(voicemail|voice mail|leave a message|after the (tone|beep))\b/i.test(said)) return 'voicemail';
  // A bare "No." as the customer's last word is a refusal of the offer, even
  // when they said "go ahead" earlier to the greeting.
  const bareNo = /^\s*(no|nope|nah)[.!]?\s*$/i.test(turns.at(-1) || '');
  if (bareNo) return 'not-interested';
  if (/\b(not interested|no thanks|no thank you|don'?t need|already have)\b/i.test(said)) {
    return 'not-interested';
  }
  if (/\b(call (me )?back|another time|later|next week|tomorrow|monday|tuesday|wednesday|thursday|friday)\b/i.test(said)) {
    return 'callback';
  }
  if (/\b(interested|sounds good|tell me more|go ahead|how much|what does it cost|send me)\b/i.test(said)) {
    return 'interested';
  }
  return 'not-interested';
}

/**
 * Settle one placed call: read the run, keep the transcript, grade it, or queue
 * another attempt when nobody answered.
 */
export async function settleAiCall(contact, campaign) {
  const agent = campaignAgent(campaign);
  if (!agent?.dograh_workflow_id || !contact.dograh_run_id) return null;

  let detail;
  try {
    detail = await workflowRun(agent.dograh_workflow_id, contact.dograh_run_id);
  } catch (err) {
    // A run Dograh no longer holds is a call whose outcome is lost, not a
    // reason to strand the contact. Age decides below.
    detail = null;
  }

  const started = Date.parse(contact.called_at || '') || 0;
  const aged = started ? Date.now() - started > RUN_TIMEOUT_MS : true;
  const finished = !!detail?.is_completed;
  // A run still `initialized` after two minutes never reached Stasis: the
  // carrier refused the call or the number did not ring, so the agent never
  // spoke. Waiting out the long timeout would stall the campaign for a call
  // that is already over.
  const state = String(detail?.state || '').toLowerCase();
  const neverStarted = state === 'initialized' && started > 0 && Date.now() - started > 2 * 60 * 1000;
  if (!finished && !aged && !neverStarted) return null;

  const transcript = transcriptFromRun(detail);
  const context = detail?.gathered_context || {};
  const status = String(context.call_status || context.call_disposition || '').toLowerCase();
  const answered = /^Contact: /m.test(transcript) || ['completed', 'answered'].includes(status);

  // Nobody spoke: another ring tomorrow, or a closed attempt once the retries
  // are used up.
  if (!answered) {
    if ((contact.attempts || 0) < RETRY_LIMIT) {
      db_.run("UPDATE campaign_contacts SET status = 'queued', dograh_run_id = NULL WHERE id = ?", [contact.id]);
      return { retry: true, contactId: contact.id, attempts: contact.attempts || 0 };
    }
    const outcome = /busy/.test(status) ? 'busy' : 'no-answer';
    await finishContact(contact.id, { status: 'failed', outcome, transcript, durationSec: 0 });
    db_.run('UPDATE campaign_contacts SET dograh_run_id = NULL WHERE id = ?', [contact.id]);
    return { failed: true, contactId: contact.id, outcome };
  }

  const seconds = Number(context.call_duration_seconds || context.duration_seconds || 0) || 0;
  const durationSec = Math.max(0, Math.min(86_400, Math.round(seconds) || (started ? Math.round((Date.now() - started) / 1000) : 0)));
  const outcome = outcomeFromTranscript(transcript);
  const graded = await finishContact(contact.id, { status: 'completed', outcome, transcript, durationSec });
  db_.run('UPDATE campaign_contacts SET dograh_run_id = NULL WHERE id = ?', [contact.id]);
  return { settled: true, contactId: contact.id, outcome, grade: graded?.grade ?? null };
}

/** Midnight in the switch's own zone: the daily cap follows the working day. */
const startOfToday = () => {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
};

/** Close a campaign whose list is worked out, and email its report once. */
async function finishCampaign(campaign) {
  const open = db_.get(
    "SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ? AND status IN ('queued', 'calling')",
    [campaign.id]
  ).n;
  const total = db_.get('SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ?', [campaign.id]).n;
  if (open || !total) return false;

  db_.run("UPDATE campaigns SET status = 'completed', updated_at = ? WHERE id = ?", [now(), campaign.id]);
  if (campaign.report_email && !campaign.report_sent_at) {
    try {
      const report = await generateReport(campaign.id, { email: campaign.report_email, actor: 'campaign sweep' });
      if (report) db_.run('UPDATE campaigns SET report_sent_at = ? WHERE id = ?', [now(), campaign.id]);
    } catch (err) {
      console.error(`[marketing] report for ${campaign.name} failed: ${err.message}`);
    }
  }
  return true;
}

/**
 * One sweep: settle the calls already placed, then dial the next contact of
 * every running campaign. One call per campaign at a time is the concurrency
 * limit — a campaign that dials over itself is how two agents talk to the same
 * person.
 */
export async function runCampaignSweep() {
  if (config.telephony.simulate || !dograhConnection().configured) {
    return { settled: 0, dialed: 0, completed: 0 };
  }

  // An originate the switch never answered leaves nothing to match, so its
  // tracking entry is dropped after the ring window instead of growing forever.
  for (const [runId, dial] of pendingDials) {
    if (Date.now() - dial.at > DIAL_TRACK_MS) pendingDials.delete(runId);
  }

  const result = { settled: 0, dialed: 0, completed: 0 };
  const inFlight = db_.all(
    "SELECT * FROM campaign_contacts WHERE status = 'calling' AND COALESCE(dograh_run_id, 0) <> 0"
  );
  for (const contact of inFlight) {
    const campaign = db_.get('SELECT * FROM campaigns WHERE id = ?', [contact.campaign_id]);
    if (!campaign) continue;
    try {
      const settled = await settleAiCall(contact, campaign);
      if (settled) result.settled += 1;
    } catch (err) {
      console.error(`[marketing] settling ${contact.id} failed: ${err.message}`);
    }
  }

  const campaigns = db_.all("SELECT * FROM campaigns WHERE status = 'running' AND COALESCE(agent_id, '') <> ''");
  for (const campaign of campaigns) {
    const busy = db_.get(
      "SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ? AND status = 'calling'",
      [campaign.id]
    ).n;
    if (busy) continue;

    const calledToday = db_.get(
      'SELECT COUNT(*) AS n FROM campaign_contacts WHERE campaign_id = ? AND attempts > 0 AND called_at >= ?',
      [campaign.id, startOfToday()]
    ).n;
    const next = db_.get(
      "SELECT * FROM campaign_contacts WHERE campaign_id = ? AND status = 'queued' ORDER BY created_at LIMIT 1",
      [campaign.id]
    );
    if (!next) {
      if (await finishCampaign(campaign)) result.completed += 1;
      continue;
    }
    if (calledToday >= Number(campaign.daily_limit || 0)) continue;

    const placed = await placeAiCall(next, campaign);
    if (placed?.ok) result.dialed += 1;
  }

  return result;
}

let sweepTimer = null;

/** Dial and grade on a schedule, so a running campaign needs no operator. */
export function startCampaignSweep(intervalMs = Number(process.env.CAMPAIGN_SWEEP_MS) || 30_000) {
  if (sweepTimer) return () => {};
  watchDialResults();
  // Repair agents that were synced before the provider stamp without touching
  // the workflow an operator may have edited since.
  const repair = setTimeout(() => {
    void stampAgentProviders().catch((error) =>
      console.error('[marketing] provider stamp failed:', error?.message || error)
    );
  }, 8_000);
  repair.unref?.();
  const tick = () => {
    void runCampaignSweep().catch((error) => {
      console.error('[marketing] campaign sweep failed:', error?.message || error);
    });
  };
  const boot = setTimeout(tick, 20_000);
  boot.unref?.();
  sweepTimer = setInterval(tick, Math.max(15_000, intervalMs));
  sweepTimer.unref?.();
  return () => {
    clearTimeout(boot);
    clearTimeout(repair);
    clearInterval(sweepTimer);
    sweepTimer = null;
  };
}

export const reportView = (row) => {
  let totals = {};
  try {
    totals = JSON.parse(row.totals || '{}');
  } catch {
    totals = {};
  }
  return {
    id: row.id,
    campaignId: row.campaign_id,
    createdAt: row.created_at,
    createdBy: row.created_by,
    file: row.file,
    bytes: row.bytes,
    sentTo: row.sent_to,
    delivered: !!row.delivered,
    provider: row.provider,
    error: row.error,
    totals,
  };
};
