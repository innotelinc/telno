import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { newDeviceToken } from '../lib/security.js';
import { PROFILE_KINDS, buildProfile } from '../lib/provisioning.js';
import {
  DEVICE_KINDS,
  DEVICE_STATES,
  isSilent,
  normalizeIp,
  normalizeMac,
} from '../lib/devices.js';
import { formatNumber, normalizeNumber } from '../lib/e164.js';
import { resolveNumber } from '../lib/registry.js';
import { isOptedOut } from '../lib/sms-optout.js';
import { deleteMessage } from '../lib/sms.js';
import { badRequest, conflict, HttpError, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { telephonyStatus } from '../telephony/index.js';
import { activeChannel, channelStatus, deliverNotice, sendEmail, sendSms } from '../lib/channels.js';
import { invoiceEmail } from '../lib/mail.js';
import {
  payUrlForInvoice,
  paymentStatus,
  repairWebhookEndpoint,
  testConnection,
  webhookEventStatus,
  webhookUrl,
} from '../lib/payments.js';
import { ladder, reminderHistory, runReminderSweep, sendReminderNow } from '../lib/reminders.js';
import { monthPeriod, nextPeriod, parseBillingDate, recordRentalCharge } from '../lib/rentals.js';
import * as voipms from '../lib/carriers/voipms.js';
import { lineForNewNumber } from '../lib/extensions.js';
import { syncMailboxNumbers } from '../lib/mail-accounts.js';
import { agentAnswersNumber } from '../lib/agent-numbers.js';
import { syncNumberToListing } from '../lib/profile.js';
import { applyAfterChange } from '../telephony/index.js';
import { maskPhone, maskText, maskedExtensions, maskedNumberIds } from '../lib/scif.js';
import { applyListened, removeSpoolMessage } from '../lib/voicemail-sync.js';
import { mediaPath, MEDIA_TYPES } from '../lib/media.js';
import { transcribe } from '../lib/ai.js';
import { speechStatus } from '../lib/tts.js';
import { FAX_PRESETS, faxStatus, normalizePreset, sendFax, tiffToPdf } from '../lib/fax.js';
import { presets } from '../lib/presets.js';
import { voiceChoices, voiceLabel } from '../lib/voice-choices.js';
import { archiveWorkflow, dograhConnection, listTools, listWorkflows, syncVoiceAgent } from '../lib/dograh.js';
import { voiceDraft, workflowDraft } from '../lib/generators.js';
import {
  addItem,
  billPlanOnto,
  billRentOnto,
  invoiceForMonth,
  itemsFor,
  recalcInvoice,
  monthBounds,
  monthLabel,
  nextInvoiceNumber,
  releaseRentFromInvoice,
  removeItem,
  runMonthlyInvoicing,
  uninvoicedRent,
  updateItem,
} from '../lib/invoicing.js';
import {
  billingAccount,
  ensureBillingAccount,
  escalationPolicy,
  listBillingAccounts,
  owed,
  reinstateAccount,
  suspendAccount,
} from '../lib/escalation.js';
import { identitySnapshot } from '../lib/authentik.js';
import * as v from '../lib/validate.js';

/* ------------------------------------------------------------------ utils -- */

const num = (value) => (value ? formatNumber(value) : '');

/** Attach a canonical registry row to whatever object is being created. */
function linkNumber(raw) {
  if (!raw) return null;
  return resolveNumber(raw, { source: 'platform' }).id;
}

/** Accepts an ISO date, a date, or a datetime-local value; returns ISO or ''. */
function isoDate(value, name, { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw badRequest(`${name} is required`);
    return '';
  }
  const text = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(text)) throw badRequest(`${name} must be a date`);
  const date = new Date(text.length === 10 ? `${text}T00:00:00Z` : text);
  if (Number.isNaN(date.getTime())) throw badRequest(`${name} is not a valid date`);
  return date.toISOString();
}

function parseSteps(raw) {
  try {
    const value = JSON.parse(raw || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function normalizeSteps(input) {
  const list = Array.isArray(input) ? input : [];
  return list.slice(0, 20).map((step) => ({
    type: String(step?.type ?? 'action').slice(0, 24),
    label: String(step?.label ?? '').slice(0, 80),
    target: String(step?.target ?? '').slice(0, 80),
  }));
}

/**
 * Writes a validated patch and returns the fresh row.
 * `columns` maps camelCase input to snake_case columns; `cast` runs per value.
 */
function patchRow(table, row, body, columns, { actor, action, subject, ip, cast = {}, touch = true }) {
  const patch = {};
  for (const [key, column] of Object.entries(columns)) {
    if (body[key] === undefined) continue;
    patch[column] = cast[key] ? cast[key](body[key]) : body[key];
  }
  if (!Object.keys(patch).length) throw badRequest('Nothing to update');
  const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
  const values = [...Object.values(patch)];
  if (touch) {
    db_.run(`UPDATE ${table} SET ${sets}, updated_at = ? WHERE id = ?`, [...values, now(), row.id]);
  } else {
    db_.run(`UPDATE ${table} SET ${sets} WHERE id = ?`, [...values, row.id]);
  }
  logEvent({ actor, action, subject: subject ?? row.id, ip });
  return db_.get(`SELECT * FROM ${table} WHERE id = ?`, [row.id]);
}

/* ------------------------------------------------------------------ views -- */

const voiceView = (row) => ({
  id: row.id,
  name: row.name,
  voice: row.voice,
  language: row.language,
  model: row.model,
  greeting: row.greeting,
  prompt: row.prompt,
  status: row.status,
  recordInbound: !!row.record_inbound,
  recordOutbound: !!row.record_outbound,
  // Whether this agent picks up what the line misses, once that line has rung.
  answerUnanswered: !!row.answer_unanswered,
  callsHandled: row.calls_handled,
  avgHandlingSec: row.avg_handling_sec,
  numberId: row.number_id,
  number: num(row.e164),
  // Whether this agent is what answers its number. The console says so out
  // loud, because an agent attached to a number that still has a line records
  // that line but does not take its calls — a rule, not an accident.
  answering: agentAnswersNumber(row),
  // The workflow a push created in the Voice Agent GUI, so the screen can say
  // "sent" rather than offering to send the same persona twice.
  dograhWorkflowId: row.dograh_workflow_id || null,
  dograhStatus: row.dograh_status || '',
  dograhError: row.dograh_error || '',
  syncedAt: row.synced_at || null,
  updatedAt: row.updated_at,
});

const workflowView = (row) => ({
  id: row.id,
  name: row.name,
  trigger: row.trigger,
  status: row.status,
  steps: parseSteps(row.steps),
  runs: row.runs,
  successCount: row.success_count,
  failureCount: row.failure_count,
  lastRunAt: row.last_run_at,
  lastStatus: row.last_status,
  updatedAt: row.updated_at,
});

const voicemailView = (row) => ({
  id: row.id,
  extension: row.extension,
  from: num(row.from_e164),
  fromE164: row.from_e164,
  duration: row.duration,
  transcript: row.transcript,
  recording: !!row.recording,
  audioUrl: row.recording ? `/api/voicemails/${row.id}/audio` : '',
  urgent: !!row.urgent,
  listened: !!row.listened,
  receivedAt: row.received_at,
});

const faxView = (row) => ({
  id: row.id,
  direction: row.direction,
  from: num(row.from_e164),
  to: num(row.to_e164),
  pages: row.pages,
  status: row.status,
  subject: row.subject,
  document: row.document,
  body: row.body,
  attachmentName: row.attachment_name,
  attachmentUrl: row.attachment ? `/api/faxes/${row.id}/attachment` : '',
  // Why a transmission failed, in the switch's own words.
  error: row.error || '',
  stationId: row.station_id || '',
  // How the page was rendered: letter (fine text), photo, mixed or superfine.
  preset: normalizePreset(row.preset),
  archived: !!row.archived_at,
  at: row.at,
});

/**
 * The DID a fax from this account goes out on.
 *
 * A fax carries the sender's number on its cover page and in the carrier's
 * caller ID, so it has to be a line the account actually holds: preferring a
 * fax-only or dual-mode DID, falling back to the first number it owns.
 */
function senderNumber(account) {
  if (!account?.id) return null;
  return (
    db_.get(
      `SELECT * FROM numbers
        WHERE account_id = ? AND COALESCE(released_at, '') = ''
        ORDER BY CASE fax_mode WHEN 'fax' THEN 0 WHEN 'auto' THEN 1 ELSE 2 END, e164
        LIMIT 1`,
      [account.id],
    ) || null
  );
}

const messageView = (row) => ({
  id: row.id,
  channel: row.channel,
  direction: row.direction,
  from: num(row.from_e164),
  to: num(row.to_e164),
  body: row.body,
  status: row.status,
  sentAt: row.sent_at,
});

const invoiceView = (row) => ({
  id: row.id,
  invoiceNo: row.invoice_no,
  accountName: row.account_name,
  email: row.email,
  periodStart: row.period_start,
  periodEnd: row.period_end,
  amountCents: row.amount_cents,
  currency: row.currency,
  status: row.status,
  issuedAt: row.issued_at,
  dueAt: row.due_at,
  paidAt: row.paid_at,
  lastSentAt: row.last_sent_at,
  // The provider that carried the last invoice email, and the failure if there
  // was one, so the console can answer "did it go, and through what?" per row.
  lastProvider: row.last_provider || '',
  lastSendError: row.last_send_error || '',
  remindersPaused: !!row.reminders_paused,
  lastRemindedAt: row.last_reminded_at || null,
  // Counted from the ledger, so an invoice cannot claim reminders it never had.
  reminderCount: row.reminder_count ?? 0,
  // The final notice is the rung that changes something: it names the day the
  // customer's service stops, so the row and the dialog show it.
  finalNoticeAt: row.final_notice_at || null,
  accountState: row.account_state || 'current',
  // Empty unless online payment is actually switched on, so the console never
  // offers a link that would fail.
  payUrl: payUrlForInvoice(row),
  paymentRef: row.payment_ref || '',
  // Which account and which month this bill is for. Both empty on a one-off
  // invoice that is only addressed to an email.
  accountId: row.account_id || null,
  // The numbers this bill is for, when the account holds any. Empty for a
  // one-off invoice addressed only to an email.
  numbers: row.account_numbers || '',
  rentPeriod: row.rent_period || '',
  // How many lines the total is made of. The list shows the count; the detail
  // shows the lines themselves.
  itemCount: row.item_count ?? 0,
  // Rent lines only, so a plan-only bill does not claim a month of rent.
  rentLines: row.rent_line_count ?? 0,
  // Whether a real account stands behind this invoice. A bill addressed only
  // to an email — or left over from a deleted demo account — cannot be
  // suspended, reminded through the ledger or paid into an account, and the
  // list has to say so instead of offering buttons that would fail.
  billable: !!row.billable,
  // The part of the bill a card subscription already collected. Shown so the
  // customer can see the plan on their bill without being charged for it twice.
  coveredCents: row.covered_cents ?? 0,
  notes: row.notes,
  createdAt: row.created_at,
});

/** One invoice with the lines that make up its total. */
const invoiceDetail = (row) => ({ ...invoiceView(row), items: itemsFor(row.id) });

/** Reminder counts come from the ledger, so they cannot be stale. */
const INVOICE_SELECT = `SELECT i.*,
    (SELECT COUNT(*) FROM invoice_items it WHERE it.invoice_id = i.id) AS item_count,
    (SELECT COUNT(*) FROM invoice_items it
      WHERE it.invoice_id = i.id AND it.kind = 'number_rent') AS rent_line_count,
    (SELECT 1 FROM accounts a
      WHERE a.id = i.account_id OR lower(a.email) = lower(i.email) LIMIT 1) AS billable,
    (SELECT COALESCE(SUM(it.amount_cents), 0) FROM invoice_items it
      WHERE it.invoice_id = i.id AND it.settled_by = 'subscription') AS covered_cents,
    (SELECT COUNT(*) FROM invoice_reminders r WHERE r.invoice_id = i.id AND r.status = 'sent') AS reminder_count,
    (SELECT MAX(r.sent_at) FROM invoice_reminders r
      WHERE r.invoice_id = i.id AND r.kind = 'final' AND r.status = 'sent') AS final_notice_at,
    (SELECT b.state FROM billing_accounts b WHERE b.email = lower(i.email)) AS account_state,
    -- The numbers this account holds, so the list can name the line a bill is
    -- for instead of making an operator open the customer record.
    (SELECT GROUP_CONCAT(n.e164, ', ') FROM numbers n WHERE n.account_id = i.account_id) AS account_numbers
  FROM invoices i`;

/** Device counts are always derived from the inventory, never stored. */
const SITE_SELECT = `SELECT s.*,
    (SELECT COUNT(*) FROM devices d WHERE d.site_id = s.id) AS device_count,
    (SELECT COUNT(*) FROM devices d WHERE d.site_id = s.id AND d.status = 'online') AS online_count,
    (SELECT COUNT(*) FROM devices d WHERE d.site_id = s.id AND d.status IN ('offline', 'faulty')) AS problem_count
  FROM sites s`;

const siteView = (row) => ({
  id: row.id,
  name: row.name,
  address: row.address,
  city: row.city,
  country: row.country,
  timezone: row.timezone,
  deviceCount: row.device_count ?? 0,
  onlineCount: row.online_count ?? 0,
  problemCount: row.problem_count ?? 0,
  status: row.status,
  latencyMs: row.latency_ms,
  lastSeenAt: row.last_seen_at,
  updatedAt: row.updated_at,
});

const siteById = (id) => siteView(db_.get(`${SITE_SELECT} WHERE s.id = ?`, [id]));

const deviceView = (row) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  model: row.model,
  mac: row.mac,
  ip: row.ip,
  firmware: row.firmware,
  status: row.status,
  // A live device that stopped checking in is surfaced, not silently trusted.
  silent: isSilent(row, config.devices.staleAfterSec),
  hasToken: !!row.token_hash,
  siteId: row.site_id,
  site: row.site_name || '',
  extensionId: row.extension_id,
  extension: row.extension || '',
  lastSeenAt: row.last_seen_at,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const DEVICE_SELECT = `SELECT d.*, s.name AS site_name, e.extension
  FROM devices d
  LEFT JOIN sites s ON s.id = d.site_id
  LEFT JOIN extensions e ON e.id = d.extension_id`;

const deviceById = (id) => deviceView(db_.get(`${DEVICE_SELECT} WHERE d.id = ?`, [id]));

/** Sites and extensions are accepted by id or by their human label. */
function linkSite(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const row = db_.get('SELECT id FROM sites WHERE id = ? OR name = ?', [String(raw), String(raw)]);
  if (!row) throw badRequest(`Unknown site: ${raw}`);
  return row.id;
}

function linkExtension(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const row = db_.get('SELECT id FROM extensions WHERE id = ? OR extension = ?', [String(raw), String(raw)]);
  if (!row) throw badRequest(`Unknown extension: ${raw}`);
  return row.id;
}

const taskView = (row) => ({
  id: row.id,
  title: row.title,
  kind: row.kind,
  priority: row.priority,
  status: row.status,
  assignee: row.assignee,
  siteId: row.site_id,
  site: row.site_name || '',
  dueAt: row.due_at,
  note: row.note,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const count = (sql, params = []) => db_.get(sql, params)?.n || 0;

/* ------------------------------------------------------------------ routes -- */

export default async function workspaceRoutes(app) {
  app.addHook('preHandler', async (request) => {
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'registry:read' : 'registry:write';
    await app.authenticateAny(request, scope);
  });
  const requireWrite = app.requireRole('owner', 'operator');

  /* --------------------------------------------------------------- voice -- */
  /** Push one voice-agent row and record the outcome on it. */
  const syncVoiceRow = async (row, number) => {
    try {
      const workflow = await syncVoiceAgent(row, number);
      db_.run(
        "UPDATE voice_agents SET dograh_workflow_id = ?, dograh_status = 'synced', dograh_error = '', synced_at = ?, updated_at = ? WHERE id = ?",
        [workflow.workflowId, now(), now(), row.id]
      );
      return workflow;
    } catch (err) {
      db_.run(
        "UPDATE voice_agents SET dograh_status = 'error', dograh_error = ?, updated_at = ? WHERE id = ?",
        [String(err.message || 'sync failed').slice(0, 600), now(), row.id]
      );
      throw err;
    }
  };

  const voiceAgentRow = (id) =>
    db_.get('SELECT a.*, n.e164 FROM voice_agents a LEFT JOIN numbers n ON n.id = a.number_id WHERE a.id = ?', [id]);

  const numberForAgent = (row) =>
    row.number_id ? db_.get('SELECT * FROM numbers WHERE id = ?', [row.number_id]) : null;

  app.get('/voice/agents', async (request) => {
    const voices = voiceChoices(request.account?.id);
    const items = db_
      .all(
        `SELECT a.*, n.e164 FROM voice_agents a
           LEFT JOIN numbers n ON n.id = a.number_id
          ORDER BY a.status = 'active' DESC, a.name`
      )
      .map(voiceView);
    // Which of those workflows the GUI still holds. A workflow deleted or
    // archived there leaves the agent pointing at nothing, and the card has to
    // say so rather than claim a sync that no longer exists. A GUI that cannot
    // be read is not evidence of a missing workflow, so the flag stays off.
    let workflows = [];
    if (dograhConnection().configured) {
      try {
        workflows = await listWorkflows();
      } catch {
        workflows = [];
      }
    }
    const live = new Set(workflows.map((workflow) => Number(workflow.id)));
    const withState = items.map((item) => {
      const workflowMissing = !!item.dograhWorkflowId && live.size > 0 && !live.has(Number(item.dograhWorkflowId));
      const dograhStatus =
        workflowMissing
          ? 'missing'
          : !item.dograhWorkflowId
            ? 'not_synced'
            : item.dograhStatus === 'error'
              ? 'error'
              : 'synced';
      return {
        ...item,
        workflowName:
          workflows.find((workflow) => Number(workflow.id) === Number(item.dograhWorkflowId))?.name || '',
        workflowMissing,
        dograhStatus,
        voiceLabel: voiceLabel(item.voice, voices),
      };
    });
    const interviewRows = db_.all('SELECT id, dograh_status, dograh_workflow_id FROM interview_agents');
    const interviewSynced = interviewRows.filter((row) => row.dograh_status === 'synced').length;
    const interviewErrors = interviewRows.filter((row) => row.dograh_status === 'error').length;
    return {
      items: withState,
      workflows,
      voices,
      summary: {
        active: count("SELECT COUNT(*) AS n FROM voice_agents WHERE status = 'active'"),
        total: count('SELECT COUNT(*) AS n FROM voice_agents'),
        callsHandled: count('SELECT COALESCE(SUM(calls_handled), 0) AS n FROM voice_agents'),
        avgHandlingSec: Math.round(db_.get("SELECT COALESCE(AVG(avg_handling_sec), 0) AS n FROM voice_agents WHERE avg_handling_sec > 0")?.n || 0),
        synced: withState.filter((item) => item.dograhStatus === 'synced').length,
        errors: withState.filter((item) => item.dograhStatus === 'error').length,
        missing: withState.filter((item) => item.dograhStatus === 'missing' || item.dograhStatus === 'not_synced').length,
        clonedVoices: voices.filter((voice) => voice.cloned).length,
        workflows: workflows.length,
        interviews: {
          total: interviewRows.length,
          synced: interviewSynced,
          errors: interviewErrors,
        },
        channels: channelStatus(),
      },
    };
  });

  /**
   * The workflows the Voice Agent GUI holds, for the other half of the page.
   *
   * A GUI that is down is not a failure of this screen: the local agents are
   * the point, so the read is reported beside them rather than thrown.
   */
  app.get('/voice/workflows', async () => {
    const connection = dograhConnection();
    if (!connection.configured) return { configured: false, items: [], error: '' };
    try {
      const items = await listWorkflows(connection);
      // Some of these workflows are built by this platform, not by hand: a
      // workflow synced from an interview agent is that agent's conversation.
      // Naming the owner is what stops the list reading as a set of mysterious
      // entries that belong to no page.
      const owners = new Map();
      for (const row of db_.all(
        "SELECT id, name, dograh_workflow_id FROM voice_agents WHERE COALESCE(dograh_workflow_id, '') <> ''"
      )) {
        owners.set(Number(row.dograh_workflow_id), { kind: 'voice', id: row.id, name: row.name });
      }
      for (const row of db_.all(
        "SELECT id, name, dograh_workflow_id FROM interview_agents WHERE COALESCE(dograh_workflow_id, '') <> ''"
      )) {
        owners.set(Number(row.dograh_workflow_id), { kind: 'interview', id: row.id, name: row.name });
      }
      // A campaign dials through its voice agent, so the workflow a campaign
      // owns is the one on that agent.
      for (const row of db_.all(
        `SELECT c.id, c.name, a.dograh_workflow_id
           FROM campaigns c JOIN voice_agents a ON a.id = c.agent_id
          WHERE COALESCE(a.dograh_workflow_id, 0) <> 0`
      )) {
        if (!owners.has(Number(row.dograh_workflow_id))) {
          owners.set(Number(row.dograh_workflow_id), { kind: 'campaign', id: row.id, name: row.name });
        }
      }
      return {
        configured: true,
        items: items.map((item) => ({ ...item, owner: owners.get(item.id) || null })),
        error: '',
      };
    } catch (err) {
      return { configured: true, items: [], error: err.message };
    }
  });

  /**
   * The tools an agent may call, as the GUI holds them.
   *
   * Read-only and best effort: the page that shows them also has to work when
   * Dograh is down, so an outage is reported in the payload instead of thrown.
   */
  app.get('/voice/tools', async () => {
    const connection = dograhConnection();
    if (!connection.configured) return { configured: false, items: [], error: '' };
    try {
      return { configured: true, items: await listTools(connection), error: '' };
    } catch (err) {
      return { configured: true, items: [], error: err.message };
    }
  });

  /**
   * Give a vanity deposit back on the invoice that billed it.
   *
   * Nothing was taken from a card: the deposit is a line the customer can read,
   * so answering the request is a second line — a discount on the same invoice
   * — rather than a refund through a processor. The timestamp is the guard:
   * a request answered twice, or declined after it was filled, must not credit
   * the account for money it only paid once.
   */
  function returnDeposit(row, reason) {
    const cents = Number(row.deposit_cents) || 0;
    if (!cents || row.deposit_returned_at) return null;
    const invoice = row.invoice_id ? db_.get('SELECT * FROM invoices WHERE id = ?', [row.invoice_id]) : null;
    if (!invoice || invoice.status === 'void') return null;
    addItem(invoice.id, {
      kind: 'discount',
      description: `${reason} — ${row.requested}`.slice(0, 200),
      amountCents: -cents,
      period: invoice.rent_period || monthPeriod(),
    });
    recalcInvoice(invoice.id);
    db_.run('UPDATE number_requests SET deposit_returned_at = ? WHERE id = ?', [now(), row.id]);
    return { invoice: invoice.invoice_no, cents: -cents };
  }

  /**
   * Tell the customer what became of their request.
   *
   * The queue is staff-facing, so without this the only trace of an answer is
   * a bill they have to go and read. Best effort on purpose: a mail provider
   * that is down must not undo a number that is already live, so a failure is
   * logged and the action stands.
   */
  async function tellCustomer(row, { subject, text }) {
    const account = db_.get('SELECT email FROM accounts WHERE id = ?', [row.account_id]);
    if (!account?.email) return null;
    try {
      return await deliverNotice({ to: account.email, subject, text });
    } catch (err) {
      logEvent({
        actor: 'system',
        action: 'number_request.notice_failed',
        subject: row.wanted,
        detail: err.message,
      });
      return null;
    }
  }

  const money = (cents) => `$${(Math.abs(Number(cents) || 0) / 100).toFixed(2)}`;

  /**
   * Vanity numbers customers asked for, newest first.
   *
   * The deposit is already on their invoice, so this list is a work queue:
   * search the carrier, then mark the row matched or declined. Nothing here buys
   * a number — the number is bought on the Carriers screen, where its price and
   * routing are chosen with the register open.
   */
  app.get('/number-requests', async (request) => {
    const status = v.str(request.query?.status, { name: 'status', max: 20, required: false });
    const rows = status
      ? db_.all('SELECT * FROM number_requests WHERE status = ? ORDER BY created_at DESC LIMIT 200', [status])
      : db_.all('SELECT * FROM number_requests ORDER BY created_at DESC LIMIT 200');
    return {
      items: rows.map((row) => ({
        id: row.id,
        accountId: row.account_id,
        accountEmail:
          db_.get('SELECT email FROM accounts WHERE id = ?', [row.account_id])?.email || '',
        requested: row.requested,
        wanted: row.wanted,
        note: row.note,
        depositCents: Number(row.deposit_cents) || 0,
        currency: row.currency || 'USD',
        status: row.status,
        invoiceId: row.invoice_id || '',
        handledBy: row.handled_by || '',
        createdAt: row.created_at,
      })),
    };
  });

  app.patch('/number-requests/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM number_requests WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Request not found');
    const status = v.oneOf(request.body?.status, ['requested', 'matched', 'declined', 'fulfilled', 'canceled'], 'status');
    db_.run('UPDATE number_requests SET status = ?, handled_by = ?, updated_at = ? WHERE id = ?', [
      status,
      request.account.email,
      now(),
      row.id,
    ]);
    // A request we could not fill is a deposit the customer does not owe: it
    // comes back off the invoice that billed it, and they are told so.
    const returned = status === 'declined' ? returnDeposit(row, 'Vanity deposit returned') : null;
    if (status === 'declined') {
      await tellCustomer(row, {
        subject: `Vanity number request: ${row.requested}`,
        text: returned
          ? `We could not find ${row.requested}, so the ${money(returned.cents)} deposit has been credited on invoice ${returned.invoice}.`
          : `We could not find ${row.requested}. Nothing further is owed for it.`,
      });
    }
    logEvent({
      actor: request.account.email,
      action: 'number_request.updated',
      subject: row.wanted,
      detail: `${row.status} -> ${status}${returned ? ' (deposit returned)' : ''}`,
      ip: request.ip,
    });
    return { ok: true, status, deposit: returned };
  });

  /**
   * Turn a vanity request into a line.
   *
   * The customer's deposit is already on their bill, so the number they asked
   * for is ordered here and the deposit becomes a discount on the same invoice:
   * one number, one rent line, and a deposit that reads as applied rather than
   * as money taken twice. The carrier is ordered before anything local is
   * written, so a refusal at VoIP.ms leaves the request open and nothing else
   * changed.
   */
  app.post('/number-requests/:id/fulfil', { preHandler: requireWrite }, async (request, reply) => {
    const vanity = db_.get('SELECT * FROM number_requests WHERE id = ?', [request.params.id]);
    if (!vanity) throw notFound('Request not found');
    if (!['requested', 'matched'].includes(vanity.status)) {
      throw conflict(`That request is already ${vanity.status}`);
    }
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [vanity.account_id]);
    if (!account) throw notFound('The account that asked no longer exists');

    const parsed = normalizeNumber(v.str(request.body?.e164, { name: 'e164', max: 40 }));
    if (!parsed.ok) throw badRequest(`That is not a usable number (${parsed.reason})`);
    if (db_.get('SELECT id FROM numbers WHERE e164 = ?', [parsed.e164])) {
      throw conflict(`${formatNumber(parsed.e164)} is already on this platform`);
    }

    voipms.assertConfigured();
    await voipms.orderNumber(parsed.e164, { note: account.email || '' });
    const resolved = resolveNumber(parsed.e164, {
      source: 'voipms',
      status: 'active',
      carrier: 'voip.ms',
      lineType: 'voip',
      visibility: 'unlisted',
    });

    let info = null;
    try {
      info = await voipms.numberInfo(resolved.e164);
    } catch {
      info = null;
    }

    const stamp = now();
    const cost = Number(config.voipms.monthlyCostCents) || 0;
    const nextBilling = parseBillingDate(info?.nextBillingAt) || `${nextPeriod()}-01T00:00:00.000Z`;
    db_.run(
      `UPDATE numbers
          SET provider = 'voipms', provider_ref = ?, status = 'active',
              monthly_cost_cents = ?, cost_currency = ?, rented_at = ?, next_billing_at = ?,
              account_id = ?, carrier = 'voip.ms', region = COALESCE(NULLIF(region, ''), ?), updated_at = ?
        WHERE id = ?`,
      [
        voipms.providerDid(resolved.e164),
        cost,
        config.voipms.currency,
        stamp,
        nextBilling,
        account.id,
        info?.description || '',
        stamp,
        resolved.id,
      ]
    );

    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [resolved.id]);
    recordRentalCharge(row, { period: monthPeriod() });
    syncNumberToListing(row.id);
    const line = lineForNewNumber({
      accountId: account.id,
      email: account.email || '',
      numberId: row.id,
    });
    await syncMailboxNumbers(account.id).catch(() => null);
    await applyAfterChange(request).catch(() => null);

    // The deposit was billed when the customer asked; getting them the number is
    // what it was for, so it comes back as a discount on that same invoice.
    const applied = returnDeposit(vanity, 'Vanity deposit applied');

    db_.run('UPDATE number_requests SET status = ?, handled_by = ?, updated_at = ? WHERE id = ?', [
      'fulfilled',
      request.account.email,
      now(),
      vanity.id,
    ]);
    await tellCustomer(vanity, {
      subject: `Your number ${formatNumber(row.e164)} is live`,
      text: applied
        ? `${formatNumber(row.e164)} is now on your account${line ? `, extension ${line.extension}` : ''}. The ${money(applied.cents)} deposit has been taken off invoice ${applied.invoice}.`
        : `${formatNumber(row.e164)} is now on your account${line ? `, extension ${line.extension}` : ''}.`,
    });
    logEvent({
      actor: request.account.email,
      action: 'number_request.fulfilled',
      subject: row.e164,
      detail: JSON.stringify({ requested: vanity.requested, deposit: applied?.cents ?? 0, line: line?.extension || '' }),
      ip: request.ip,
    });
    reply.status(201);
    return {
      number: { id: row.id, e164: row.e164, display: formatNumber(row.e164), monthlyCostCents: cost },
      line: line ? { id: line.id, extension: line.extension } : null,
      deposit: applied,
      message: line
        ? `${formatNumber(row.e164)} is live on ${account.email}'s extension ${line.extension}.`
        : `${formatNumber(row.e164)} is live on ${account.email}.`,
    };
  });

  app.post('/voice/agents', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 80 });
    if (db_.get('SELECT id FROM voice_agents WHERE name = ?', [name])) throw conflict(`An agent named ${name} already exists`);
    const id = newId('vag_');
    db_.run(
      `INSERT INTO voice_agents (id, name, voice, language, model, greeting, prompt, number_id, status, record_inbound, record_outbound, answer_unanswered)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        v.str(body.voice, { name: 'voice', max: 120, required: false, fallback: 'aria' }),
        v.str(body.language, { name: 'language', max: 16, required: false, fallback: 'en-US' }),
        v.str(body.model, { name: 'model', max: 60, required: false, fallback: 'telno-voice-1' }),
        v.str(body.greeting, { name: 'greeting', max: 400, required: false }),
        v.str(body.prompt, { name: 'prompt', max: 2000, required: false }),
        linkNumber(body.number),
        v.oneOf(body.status || 'draft', ['draft', 'active', 'paused'], 'status'),
        v.bool(body.recordInbound, false) ? 1 : 0,
        v.bool(body.recordOutbound, false) ? 1 : 0,
        v.bool(body.answerUnanswered, false) ? 1 : 0,
      ]
    );
    logEvent({ actor: request.account.email, action: 'voice.agent_created', subject: name, ip: request.ip });
    let workflow = null;
    let workflowError = '';
    if (dograhConnection().configured) {
      const created = db_.get('SELECT * FROM voice_agents WHERE id = ?', [id]);
      try {
        workflow = await syncVoiceRow(created, numberForAgent(created));
      } catch (err) {
        workflowError = err.message;
      }
    }
    reply.status(201);
    return {
      agent: voiceView(voiceAgentRow(id)),
      workflow,
      workflowError,
    };
  });

  /** A draft voice persona from a use case, with every field editable after. */
  app.post('/voice/agents/generate', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const draft = voiceDraft(body);
    let name = draft.name;
    for (let n = 2; db_.get('SELECT id FROM voice_agents WHERE name = ?', [name]); n += 1) {
      name = `${draft.name.slice(0, 76)} ${n}`;
    }
    const id = newId('vag_');
    db_.run(
      `INSERT INTO voice_agents (id, name, voice, language, model, greeting, prompt, number_id, status, record_inbound, record_outbound)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        draft.voice,
        draft.language,
        draft.model,
        draft.greeting,
        draft.prompt,
        null,
        draft.status,
        draft.recordInbound ? 1 : 0,
        draft.recordOutbound ? 1 : 0,
      ]
    );
    logEvent({ actor: request.account.email, action: 'voice.agent_generated', subject: name, ip: request.ip });
    // Generated here, runnable there: the draft is pushed to the Voice Agent GUI
    // as soon as it exists, with the Telno tools attached. A GUI that is down
    // leaves the draft intact and says so — generating a persona must not fail
    // because another service is having a bad afternoon.
    let workflow = null;
    let workflowError = '';
    if (dograhConnection().configured) {
      try {
        const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [id]);
        workflow = await syncVoiceRow(row, null);
      } catch (err) {
        workflowError = err.message;
      }
    }
    reply.status(201);
    return {
      agent: voiceView(
        db_.get('SELECT a.*, n.e164 FROM voice_agents a LEFT JOIN numbers n ON n.id = a.number_id WHERE a.id = ?', [id])
      ),
      workflow,
      workflowError,
    };
  });

  /**
   * Send one persona to the Voice Agent GUI.
   *
   * Re-pushing updates the same workflow, so an agent that already has a UUID
   * keeps it — a campaign or a report pointing at that run keeps working. The
   * DID is attached as the workflow's inbound number when the persona has one.
   */
  app.post('/voice/agents/:id/push', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voice agent not found');
    const workflow = await syncVoiceRow(row, numberForAgent(row));
    logEvent({
      actor: request.account.email,
      action: 'voice.agent_pushed',
      subject: row.name,
      detail: `workflow ${workflow.workflowId}${workflow.address ? ` on ${workflow.address}` : ''}`,
      ip: request.ip,
    });
    return {
      agent: voiceView(voiceAgentRow(row.id)),
      workflow,
    };
  });

  app.patch('/voice/agents/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voice agent not found');
    const body = request.body || {};
    const cast = {
      name: (value) => v.str(value, { name: 'name', max: 80 }),
      voice: (value) => v.str(value, { name: 'voice', max: 120 }),
      language: (value) => v.str(value, { name: 'language', max: 16 }),
      greeting: (value) => v.str(value, { name: 'greeting', max: 400, required: false }),
      prompt: (value) => v.str(value, { name: 'prompt', max: 2000, required: false }),
      model: (value) => v.str(value, { name: 'model', max: 60 }),
      status: (value) => v.oneOf(value, ['draft', 'active', 'paused'], 'status'),
      recordInbound: (value) => (v.bool(value) ? 1 : 0),
      recordOutbound: (value) => (v.bool(value) ? 1 : 0),
      answerUnanswered: (value) => (v.bool(value) ? 1 : 0),
      number: (value) => linkNumber(value),
    };
    let fresh = patchRow(
      'voice_agents',
      row,
      body,
      {
        name: 'name',
        voice: 'voice',
        language: 'language',
        model: 'model',
        greeting: 'greeting',
        prompt: 'prompt',
        status: 'status',
        recordInbound: 'record_inbound',
        recordOutbound: 'record_outbound',
        answerUnanswered: 'answer_unanswered',
        number: 'number_id',
      },
      { actor: request.account.email, action: 'voice.agent_updated', subject: row.name, ip: request.ip, cast }
    );
    // Keep the workflow in step after every edit: a changed voice, script or
    // recording policy takes effect on the next call without a second action.
    // A Dograh outage never discards the local save; it is recorded on the row.
    let syncError = '';
    if (dograhConnection().configured) {
      try {
        await syncVoiceRow(fresh, numberForAgent(fresh));
      } catch (err) {
        syncError = err.message;
      }
      fresh = db_.get('SELECT * FROM voice_agents WHERE id = ?', [row.id]);
    }
    return {
      agent: voiceView(voiceAgentRow(row.id)),
      syncError,
    };
  });

  app.delete('/voice/agents/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voice agent not found');
    // A campaign dials through this agent. Deleting it would leave the campaign
    // with no script and no workflow, so the campaign goes first and says why.
    const campaigns = db_.all('SELECT name FROM campaigns WHERE agent_id = ? ORDER BY name', [row.id]);
    if (campaigns.length) {
      throw conflict(
        `${row.name} is the agent for ${campaigns.map((campaign) => campaign.name).join(', ')}. Delete or repoint that campaign first.`
      );
    }
    // The workflow this agent became is retired with it: Dograh has no delete,
    // so its archive is the close match, and an orphan that nothing here
    // describes is exactly what this page must not leave behind.
    const archive = row.dograh_workflow_id
      ? await archiveWorkflow(row.dograh_workflow_id)
      : { archived: false, error: '' };
    db_.run('DELETE FROM voice_agents WHERE id = ?', [row.id]);
    logEvent({
      actor: request.account.email,
      action: 'voice.agent_deleted',
      subject: row.name,
      detail: archive.archived ? `workflow ${row.dograh_workflow_id} archived` : archive.error || '',
      ip: request.ip,
    });
    return { ok: true, workflowArchived: archive.archived, workflowError: archive.error || '' };
  });

  /**
   * Send every persona that has no workflow yet.
   *
   * A voice agent is a row here and a workflow in the GUI; the two are only in
   * step once the push has run. Doing them one at a time leaves the GUI with a
   * partial list, which is what makes a workflow look like it belongs to no
   * page. One failure does not stop the rest: the reply names what was sent and
   * what was not.
   */
  app.post('/voice/agents/sync-all', { preHandler: requireWrite }, async (request) => {
    if (!dograhConnection().configured) {
      throw conflict('Dograh is not connected. Add its URL and API key in Interview agents → Dograh setup.');
    }
    const rows = db_.all('SELECT * FROM voice_agents ORDER BY name');
    const pushed = [];
    const errors = [];
    for (const row of rows) {
      try {
        const workflow = await syncVoiceRow(row, numberForAgent(row));
        pushed.push({
          id: row.id,
          name: row.name,
          workflowId: workflow.workflowId,
          voiceSynced: workflow.voice?.synced !== false,
        });
      } catch (err) {
        errors.push(`${row.name}: ${err.message}`);
      }
    }
    logEvent({
      actor: request.account.email,
      action: 'voice.agents_synced',
      subject: `${pushed.length} agent(s)`,
      detail: errors.length ? errors.slice(0, 3).join(' · ') : '',
      ip: request.ip,
    });
    return { ok: true, pushed, errors };
  });

  /**
   * Retire a workflow that no page owns.
   *
   * The GUI's builder can draw a workflow by hand, and one drawn there has no
   * agent behind it. It is listed on the Voice page so it is not invisible, and
   * this is the button that retires it: archived in Dograh, gone from the list.
   * A workflow an agent owns is refused here — that agent's own delete is the
   * one action that retires it, so the two screens cannot disagree.
   */
  app.delete('/voice/workflows/:id', { preHandler: requireWrite }, async (request) => {
    const id = Number(request.params.id);
    if (!Number.isInteger(id) || id <= 0) throw badRequest('A workflow id is a number');
    const owner =
      db_.get('SELECT name FROM interview_agents WHERE dograh_workflow_id = ?', [id]) ||
      db_.get('SELECT name FROM voice_agents WHERE dograh_workflow_id = ?', [id]);
    if (owner) throw conflict(`${owner.name} owns this workflow. Delete that agent to retire it.`);
    const result = await archiveWorkflow(id);
    if (!result.archived) {
      throw new HttpError(502, 'archive_failed', result.error || 'The GUI did not archive the workflow');
    }
    logEvent({
      actor: request.account.email,
      action: 'voice.workflow_retired',
      subject: String(id),
      ip: request.ip,
    });
    return { ok: true, archived: true };
  });

  /* ----------------------------------------------------------- workflows -- */
  /** The recipes both the workflow and voice screens offer instead of a blank form. */
  app.get('/presets', async (request) => presets(voiceChoices(request.account?.id)));

  app.get('/workflows', async () => {
    const items = db_.all('SELECT * FROM workflows ORDER BY name').map(workflowView);
    return {
      items,
      summary: {
        active: items.filter((item) => item.status === 'active').length,
        runs: items.reduce((total, item) => total + item.runs, 0),
        failing: items.filter((item) => item.lastStatus === 'failed').length,
      },
    };
  });

  app.post('/workflows', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 80 });
    if (db_.get('SELECT id FROM workflows WHERE name = ?', [name])) throw conflict(`A workflow named ${name} already exists`);
    const steps = normalizeSteps(body.steps);
    if (!steps.length) throw badRequest('A workflow needs at least one step');
    const id = newId('wfl_');
    db_.run(
      `INSERT INTO workflows (id, name, trigger, status, steps) VALUES (?, ?, ?, ?, ?)`,
      [
        id,
        name,
        v.oneOf(body.trigger || 'inbound', ['inbound', 'outbound', 'schedule', 'webhook', 'manual'], 'trigger'),
        v.oneOf(body.status || 'draft', ['draft', 'active', 'paused'], 'status'),
        JSON.stringify(steps),
      ]
    );
    logEvent({ actor: request.account.email, action: 'workflow.created', subject: name, ip: request.ip });
    reply.status(201);
    return { workflow: workflowView(db_.get('SELECT * FROM workflows WHERE id = ?', [id])) };
  });

  /** Turn a plain-language instruction into an editable draft workflow. */
  app.post('/workflows/generate', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const draft = workflowDraft(body);
    let name = draft.name;
    for (let n = 2; db_.get('SELECT id FROM workflows WHERE name = ?', [name]); n += 1) {
      name = `${draft.name.slice(0, 76)} ${n}`;
    }
    const steps = normalizeSteps(draft.steps);
    if (!steps.length) throw badRequest('A workflow needs at least one step');
    // The console asks for a preview first, so the generated steps land in the
    // ordinary editor where they can be changed before anything is saved.
    if (body.preview) {
      return { draft: { name, trigger: draft.trigger || 'inbound', steps, instructions: draft.instructions } };
    }
    const id = newId('wfl_');
    db_.run(`INSERT INTO workflows (id, name, trigger, status, steps) VALUES (?, ?, ?, 'draft', ?)`, [
      id,
      name,
      v.oneOf(draft.trigger || 'inbound', ['inbound', 'outbound', 'schedule', 'webhook', 'manual'], 'trigger'),
      JSON.stringify(steps),
    ]);
    logEvent({
      actor: request.account.email,
      action: 'workflow.generated',
      subject: name,
      detail: `${steps.length} step(s) from instructions`,
      ip: request.ip,
    });
    reply.status(201);
    return {
      workflow: workflowView(db_.get('SELECT * FROM workflows WHERE id = ?', [id])),
      instructions: draft.instructions,
    };
  });

  app.patch('/workflows/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM workflows WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Workflow not found');
    const body = request.body || {};
    const cast = {
      name: (value) => v.str(value, { name: 'name', max: 80 }),
      trigger: (value) => v.oneOf(value, ['inbound', 'outbound', 'schedule', 'webhook', 'manual'], 'trigger'),
      status: (value) => v.oneOf(value, ['draft', 'active', 'paused'], 'status'),
      steps: (value) => {
        const steps = normalizeSteps(value);
        if (!steps.length) throw badRequest('A workflow needs at least one step');
        return JSON.stringify(steps);
      },
    };
    const fresh = patchRow(
      'workflows',
      row,
      body,
      { name: 'name', trigger: 'trigger', status: 'status', steps: 'steps' },
      { actor: request.account.email, action: 'workflow.updated', subject: row.name, ip: request.ip, cast }
    );
    return { workflow: workflowView(fresh) };
  });

  app.post('/workflows/:id/run', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM workflows WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Workflow not found');
    if (row.status !== 'active') throw conflict('Activate the workflow before running it');
    const steps = parseSteps(row.steps);
    if (!steps.length) throw conflict('This workflow has no steps to run');
    // Every step is validated against a known action vocabulary; unknown types
    // are a configuration error rather than a silent success.
    const known = new Set(['dial', 'transfer', 'voicemail', 'sms', 'email', 'webhook', 'tag', 'wait']);
    const unknown = steps.filter((step) => !known.has(step.type));
    const ok = unknown.length === 0;
    db_.run(
      `UPDATE workflows
          SET runs = runs + 1,
              success_count = success_count + ?,
              failure_count = failure_count + ?,
              last_run_at = ?,
              last_status = ?
        WHERE id = ?`,
      [ok ? 1 : 0, ok ? 0 : 1, now(), ok ? 'success' : 'failed', row.id]
    );
    logEvent({
      actor: request.account.email,
      action: 'workflow.run',
      subject: row.name,
      detail: ok ? `${steps.length} steps` : `unknown step: ${unknown.map((s) => s.type).join(', ')}`,
      ip: request.ip,
    });
    return { workflow: workflowView(db_.get('SELECT * FROM workflows WHERE id = ?', [row.id])), ok };
  });

  app.delete('/workflows/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM workflows WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Workflow not found');
    db_.run('DELETE FROM workflows WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'workflow.deleted', subject: row.name, ip: request.ip });
    return { ok: true };
  });

  /* ---------------------------------------------------------- voicemails -- */
  app.get('/voicemails', async (request) => {
    const where = [];
    const params = [];
    if (v.bool(request.query?.unread, false)) where.push('listened = 0');
    if (request.query?.extension) {
      where.push('extension = ?');
      params.push(v.str(request.query.extension, { name: 'extension', max: 6 }));
    }
    // A voicemail on a SCIF line is masked where the line asked for it: the
    // caller's number and any identifiers in the transcript are redacted before
    // the response leaves the platform.
    const maskedLines = maskedExtensions(db_);
    const items = db_
      .all(
        `SELECT * FROM voicemails ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY received_at DESC LIMIT 100`,
        params
      )
      .map((row) => {
        const view = voicemailView(row);
        if (!maskedLines.has(String(row.extension))) return view;
        return {
          ...view,
          from: maskPhone(view.from),
          fromE164: view.fromE164 ? maskPhone(view.fromE164) : '',
          transcript: maskText(view.transcript),
          masked: true,
        };
      });
    return {
      items,
      summary: {
        total: count('SELECT COUNT(*) AS n FROM voicemails'),
        unread: count('SELECT COUNT(*) AS n FROM voicemails WHERE listened = 0'),
        urgent: count('SELECT COUNT(*) AS n FROM voicemails WHERE urgent = 1 AND listened = 0'),
        minutes: Math.round((db_.get('SELECT COALESCE(SUM(duration), 0) AS n FROM voicemails')?.n || 0) / 60),
      },
    };
  });

  app.patch('/voicemails/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voicemail not found');
    const body = request.body || {};
    const cast = { listened: (value) => (v.bool(value) ? 1 : 0), urgent: (value) => (v.bool(value) ? 1 : 0) };
    const fresh = patchRow(
      'voicemails',
      row,
      body,
      { listened: 'listened', urgent: 'urgent' },
      { actor: request.account.email, action: 'voicemail.updated', subject: row.extension || row.id, ip: request.ip, cast, touch: false }
    );
    // The handset's message light is the switch's mailbox, not this row: moving
    // the message to Old (or back to INBOX) is what clears (or raises) it.
    if (row.listened !== fresh.listened) applyListened(fresh.id, fresh.listened === 1);
    return { voicemail: voicemailView(fresh) };
  });

  /**
   * Turn a stored recording into text, through the same gateway as the model.
   *
   * A voicemail nobody can read is a voicemail nobody checks, so the transcript
   * is written back onto the row and the console shows it under the player. The
   * failure is returned with the gateway's own words: "no credentials for
   * provider: openai" names the thing to fix, and a generic message would not.
   */
  app.post('/voicemails/:id/transcribe', { preHandler: requireWrite }, async (request, reply) => {
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voicemail not found');
    if (!row.recording) throw badRequest('This message has no audio to transcribe');

    let buffer;
    try {
      buffer = readFileSync(mediaPath(row.recording));
    } catch {
      throw notFound('The recording is no longer on disk');
    }

    const result = await transcribe({
      buffer,
      filename: row.recording,
      mime: MEDIA_TYPES[extname(row.recording).toLowerCase()] || 'audio/wav',
    });
    if (!result.ok) {
      // A recording of room tone is not a failure of the speech server: it
      // heard the audio and found no words. Saying so is the difference between
      // an operator retrying and an operator calling the customer back.
      if (result.error === 'ai_empty_response') {
        reply.status(422);
        return {
          ok: false,
          error: { code: 'no_speech', message: 'Nobody spoke on this recording, so there is nothing to transcribe.' },
        };
      }
      reply.status(result.error === 'ai_not_configured' ? 503 : 502);
      return { ok: false, error: { code: 'transcription_failed', message: result.error } };
    }

    db_.run('UPDATE voicemails SET transcript = ? WHERE id = ?', [result.text, row.id]);
    logEvent({
      actor: request.account.email,
      action: 'voicemail.transcribed',
      subject: row.extension || row.id,
      detail: result.model,
      ip: request.ip,
    });
    return { ok: true, voicemail: voicemailView(db_.get('SELECT * FROM voicemails WHERE id = ?', [row.id])) };
  });

  app.delete('/voicemails/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Voicemail not found');
    // The switch's copy goes first: a row deleted while the file stayed would be
    // found by the next sweep and put straight back.
    removeSpoolMessage(row.id);
    db_.run('DELETE FROM voicemails WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'voicemail.deleted', subject: row.extension || row.id, ip: request.ip });
    return { ok: true };
  });

  /* ---------------------------------------------------------------- faxes -- */
  app.get('/faxes', async (request) => {
    const where = [];
    const params = [];
    const direction = v.str(request.query?.direction, { name: 'direction', max: 10, required: false });
    if (direction) {
      where.push('direction = ?');
      params.push(v.oneOf(direction, ['inbound', 'outbound'], 'direction'));
    }
    // Archived documents are a separate view, not part of the history the
    // screen opens on — but they are a view, so the file stays reachable.
    const archived = String(request.query?.archived || '') === '1';
    where.push(archived ? "archived_at <> ''" : "archived_at = ''");
    const items = db_
      .all(
        `SELECT * FROM faxes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY at DESC LIMIT 100`,
        params
      )
      .map(faxView);
    return {
      items,
      summary: {
        inbound: count("SELECT COUNT(*) AS n FROM faxes WHERE direction = 'inbound' AND archived_at = ''"),
        outbound: count("SELECT COUNT(*) AS n FROM faxes WHERE direction = 'outbound' AND archived_at = ''"),
        queued: count("SELECT COUNT(*) AS n FROM faxes WHERE status IN ('queued','sending') AND archived_at = ''"),
        failed: count("SELECT COUNT(*) AS n FROM faxes WHERE status = 'failed' AND archived_at = ''"),
        archived: count("SELECT COUNT(*) AS n FROM faxes WHERE archived_at <> ''"),
      },
    };
  });

  app.post('/faxes', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const to = resolveNumber(v.str(body.to, { name: 'to', max: 40 }), { source: 'platform' });
    // The sender is the signed-in account's own Did, never a typed caller ID:
    // the carrier answers 503 to a number it cannot verify, and a history row
    // with no sender is a fax nobody can call back.
    const sender = senderNumber(request.account);
    const id = newId('fax_');
    db_.run(
      `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, document, preset)
       VALUES (?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      [
        id,
        sender ? sender.id : to.id,
        sender ? sender.e164 : '',
        to.e164,
        v.integer(body.pages, { name: 'pages', min: 1, max: 500, required: false, fallback: 1 }),
        v.str(body.subject, { name: 'subject', max: 120, required: false }),
        v.str(body.body, { name: 'body', max: 4000, required: false }),
        v.str(body.document, { name: 'document', max: 120, required: false }),
        // Text, photo or mixed: the preset decides the raster the switch sends.
        v.oneOf(String(body.preset || 'letter'), Object.keys(FAX_PRESETS), 'preset'),
      ]
    );
    logEvent({ actor: request.account.email, action: 'fax.queued', subject: to.e164, ip: request.ip });

    // An attached document is uploaded to its own row after the insert, so that
    // flow queues and the console sends once the file is there. Anything else
    // is transmitted now: a fax that waits for a second button press is a fax
    // the operator believes was sent.
    if (body.queue) {
      reply.status(201);
      return { fax: faxView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])) };
    }
    const result = await sendFax(id, request.account.email);
    if (!result.ok) {
      reply.status(result.statusCode || 400);
      return { error: { code: 'fax_not_sent', message: result.error }, fax: faxView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])) };
    }
    reply.status(201);
    return { fax: faxView(result.fax) };
  });

  app.patch('/faxes/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM faxes WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Fax not found');
    const body = request.body || {};

    // A queued fax is still a draft: the compose form stays editable until the
    // switch picks it up, so a wrong digit costs a correction rather than a
    // whole document. Anything already on the wire is history and is not.
    const edits = ['to', 'subject', 'body', 'pages', 'preset'].filter((field) => body[field] !== undefined);
    if (edits.length) {
      if (row.direction !== 'outbound' || row.status !== 'queued') {
        throw conflict('Only a queued outbound fax can be edited');
      }
      const patch = {};
      if (body.to !== undefined) {
        patch.to_e164 = resolveNumber(v.str(body.to, { name: 'to', max: 40 }), { source: 'platform' }).e164;
      }
      if (body.subject !== undefined) {
        patch.subject = v.str(body.subject, { name: 'subject', max: 120, required: false });
      }
      if (body.body !== undefined) {
        patch.body = v.str(body.body, { name: 'body', max: 4000, required: false });
      }
      if (body.pages !== undefined) {
        patch.pages = v.integer(body.pages, { name: 'pages', min: 1, max: 500, required: false, fallback: 1 });
      }
      if (body.preset !== undefined) {
        patch.preset = v.oneOf(String(body.preset), Object.keys(FAX_PRESETS), 'preset');
      }
      // Older queued rows were written with no sender at all; saving one now
      // gives it the number this account sends from.
      const sender = senderNumber(request.account);
      if (sender) {
        patch.number_id = sender.id;
        patch.from_e164 = sender.e164;
      }
      const columns = Object.keys(patch);
      db_.run(
        `UPDATE faxes SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`,
        [...columns.map((column) => patch[column]), row.id]
      );
      logEvent({ actor: request.account.email, action: 'fax.edited', subject: row.id, ip: request.ip });
      return { fax: faxView(db_.get('SELECT * FROM faxes WHERE id = ?', [row.id])) };
    }

    const cast = { status: (value) => v.oneOf(value, ['queued', 'sending', 'sent', 'received', 'failed'], 'status') };
    const fresh = patchRow(
      'faxes',
      row,
      body,
      { status: 'status' },
      { actor: request.account.email, action: 'fax.status', subject: row.id, ip: request.ip, cast, touch: false }
    );
    return { fax: faxView(fresh) };
  });

  /** File a document away, or bring it back. The page record stays put. */
  app.post('/faxes/:id/archive', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM faxes WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Fax not found');
    const archived = request.body?.archived !== false;
    const at = archived ? now() : '';
    db_.run('UPDATE faxes SET archived_at = ? WHERE id = ?', [at, row.id]);
    logEvent({
      actor: request.account.email,
      action: archived ? 'fax.archived' : 'fax.unarchived',
      subject: row.id,
      ip: request.ip,
    });
    return { fax: faxView(db_.get('SELECT * FROM faxes WHERE id = ?', [row.id])) };
  });

  /**
   * Delete a document for good. A fax the switch is still dialling stays where
   * it is: removing the row under a live transmission would leave res_fax
   * writing a receipt for a fax that no longer exists.
   */
  app.delete('/faxes/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM faxes WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Fax not found');
    if (row.status === 'sending' || row.status === 'queued') {
      throw conflict('A fax that is queued or sending cannot be deleted');
    }
    db_.run('DELETE FROM faxes WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'fax.deleted', subject: row.id, ip: request.ip });
    return { ok: true, at: now() };
  });

  /**
   * Transmit a queued fax. The switch is the fax machine: this hands the
   * document to res_fax over the SIP trunk, so there is no carrier fax API and
   * no per-page charge. A failure comes back with the reason attached.
   */
  app.post('/faxes/:id/send', { preHandler: requireWrite }, async (request, reply) => {
    const result = await sendFax(request.params.id, request.account.email);
    if (!result.ok) {
      reply.status(result.statusCode || 400);
      return { error: { code: 'fax_not_sent', message: result.error } };
    }
    return { fax: faxView(result.fax) };
  });

  /**
   * Print a fax somewhere else.
   *
   * A received page is usually wanted on paper, and the console is not next to a
   * printer. Forwarding sends the stored page on — to another fax machine as a
   * new outbound transmission, or to an inbox as the same page in PDF — without
   * downloading and re-uploading it, and without touching the original row.
   */
  app.post('/faxes/:id/forward', { preHandler: requireWrite }, async (request, reply) => {
    const row = db_.get('SELECT * FROM faxes WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Fax not found');
    const body = request.body || {};
    const email = body.email ? v.email(body.email, { name: 'email' }) : '';
    const to = body.to
      ? resolveNumber(v.str(body.to, { name: 'to', max: 40 }), { source: 'platform' })
      : null;
    if (!email && !to) throw badRequest('Forward the fax to a fax number or an email address');
    const source = row.attachment ? join(config.recordingsDir, row.attachment) : '';
    if (!source || !existsSync(source)) {
      throw badRequest('This fax has no stored page to forward — it was typed text with no document');
    }
    const origin =
      row.direction === 'inbound'
        ? `fax from ${num(row.from_e164) || 'an unknown number'}`
        : `fax to ${num(row.to_e164) || 'an unknown number'}`;
    const preset = normalizePreset(body.preset || row.preset);

    if (to) {
      // The same bytes as a new outbound row: sending is sendFax's job, so a
      // forwarded page retries, fails and reports exactly like a composed one.
      const ext = (extname(source) || '.tif').replace('.', '').toLowerCase() || 'tif';
      const copy = `${newId('fax_fwd_')}.${ext}`;
      writeFileSync(join(config.recordingsDir, copy), readFileSync(source));
      const id = newId('fax_');
      const sender = senderNumber(request.account);
      db_.run(
        `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, attachment, attachment_name, preset)
         VALUES (?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?, ?, ?)`,
        [
          id,
          sender ? sender.id : to.id,
          sender ? sender.e164 : '',
          to.e164,
          row.pages || 1,
          v.str(body.subject, { name: 'subject', max: 120, required: false }) || `FW: ${origin}`,
          `Forwarded ${origin} received ${row.at}`,
          copy,
          row.attachment_name || `${row.id}.tif`,
          preset,
        ]
      );
      const result = await sendFax(id, request.account.email);
      logEvent({
        actor: request.account.email,
        action: 'fax.forwarded',
        subject: to.e164,
        detail: `to fax · ${origin}${result.ok ? '' : ` · ${result.error}`}`,
        ip: request.ip,
      });
      if (!result.ok) {
        reply.status(result.statusCode || 400);
        return { error: { code: 'fax_not_sent', message: result.error }, fax: faxView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])) };
      }
      reply.status(201);
      return { fax: faxView(result.fax), sentTo: to.e164 };
    }

    // Email goes out as a PDF: tiff2pdf copies the received page's compressed
    // image data instead of re-rendering it, so what arrives is the fax.
    let pdf = source;
    if (/\.tiff?$/i.test(source)) {
      pdf = join(config.recordingsDir, `${row.id}-forward.pdf`);
      const converted = tiffToPdf(source, pdf);
      if (!converted.ok) {
        throw badRequest(`The received page could not be turned into a PDF: ${converted.error}`);
      }
    }
    const delivery = await sendEmail({
      to: email,
      subject: v.str(body.subject, { name: 'subject', max: 120, required: false }) || `FW: ${origin}`,
      text:
        v.str(body.note, { name: 'note', max: 2000, required: false }) ||
        `Attached is the ${origin}, ${row.pages || 1} page(s), received ${row.at}.`,
      attachments: [
        {
          filename: `${row.id}.pdf`,
          contentType: 'application/pdf',
          content: readFileSync(pdf),
        },
      ],
    });
    logEvent({
      actor: request.account.email,
      action: 'fax.emailed',
      subject: email,
      detail: `${origin}${delivery.delivered ? ` · sent via ${delivery.provider}` : ` · failed: ${delivery.error}`}`,
      ip: request.ip,
    });
    if (!delivery.delivered) {
      reply.status(502);
      return {
        error: {
          code: 'email_not_sent',
          message: delivery.error === 'email_not_configured' ? 'No mail provider is configured for this deployment' : delivery.error,
        },
      };
    }
    return { ok: true, emailed: email, provider: delivery.provider };
  });

  /** What the fax engine can actually do on this install. */
  app.get('/fax/engine', async () => ({ engine: await faxStatus() }));

  /* ------------------------------------------------------------- messages -- */
  app.get('/messages', async (request) => {
    const where = [];
    const params = [];
    const channel = v.str(request.query?.channel, { name: 'channel', max: 10, required: false });
    if (channel) {
      where.push('channel = ?');
      params.push(v.oneOf(channel, ['sms', 'mms', 'web'], 'channel'));
    }
    // Messages on a SCIF line: the addresses and any numbers or emails in the
    // body are redacted for as long as the line asks for masking.
    const maskedNumbers = maskedNumberIds(db_);
    const items = db_
      .all(
        `SELECT * FROM messages ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY sent_at DESC LIMIT 100`,
        params
      )
      .map((row) => {
        const view = messageView(row);
        if (!row.number_id || !maskedNumbers.has(row.number_id)) return view;
        return {
          ...view,
          from: maskPhone(view.from),
          to: maskPhone(view.to),
          body: maskText(view.body),
          masked: true,
        };
      });
    return {
      items,
      summary: {
        sent: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'outbound'"),
        received: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound'"),
        failed: count("SELECT COUNT(*) AS n FROM messages WHERE status = 'failed'"),
        provider: activeChannel('sms').name,
        // What actually arrived, split by carrier channel: a reply that never
        // came is the one failure this list cannot show on its own.
        inboundSms: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND channel = 'sms'"),
        inboundMms: count("SELECT COUNT(*) AS n FROM messages WHERE direction = 'inbound' AND channel = 'mms'"),
        lastReceived:
          db_.get("SELECT sent_at FROM messages WHERE direction = 'inbound' ORDER BY sent_at DESC LIMIT 1")?.sent_at || '',
      },
    };
  });

  app.post('/messages', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const channel = v.oneOf(body.channel || 'sms', ['sms', 'mms', 'web'], 'channel');
    const to = resolveNumber(v.str(body.to, { name: 'to', max: 40 }), { source: 'platform' });
    // Someone who answered STOP is not texted again by this platform. The check
    // runs before the row is written, because a queued message the carrier will
    // deliver cannot be taken back — refusing here is what makes STOP real.
    // A web message is internal and never reaches a handset, so it is exempt.
    if (channel !== 'web' && isOptedOut(to.e164)) {
      throw conflict(
        `${to.e164} asked to stop receiving texts; clear the opt-out from Messages before sending again`
      );
    }
    // Text messages are an SMS-shaped channel, so they report the SMS provider;
    // the mail provider is not what would carry them.
    const provider = activeChannel(channel === 'sms' || channel === 'mms' ? 'sms' : 'email');
    const text = v.str(body.body, { name: 'body', min: 1, max: 1600 });
    // Which of our lines the text leaves from. A customer with one number gets
    // it for free; an operator can name another by id or in E.164.
    const fromNumber = (() => {
      if (!body.from) return null;
      const parsed = normalizeNumber(String(body.from));
      if (!parsed.ok) throw badRequest('from is not a usable number');
      const row = db_.get('SELECT * FROM numbers WHERE e164 = ?', [parsed.e164]);
      if (!row) throw badRequest(`${parsed.e164} is not a number on this platform`);
      return row;
    })();
    const id = newId('msg_');
    db_.run(
      `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status)
       VALUES (?, ?, 'outbound', ?, ?, ?, ?, ?)`,
      [
        id,
        channel,
        fromNumber?.id || to.id,
        fromNumber?.e164 || '',
        to.e164,
        text,
        // A text is queued only while nothing can carry it; when a provider is
        // configured the send happens below and the status is the truth.
        channel === 'web' ? 'sent' : 'queued',
      ]
    );
    let sent = null;
    if (channel !== 'web' && provider.name !== 'console') {
      sent = await sendSms({ to: to.e164, body: text, from: fromNumber?.e164 || '' });
      db_.run('UPDATE messages SET status = ?, provider_id = ? WHERE id = ?', [
        sent.delivered ? 'sent' : 'failed',
        sent.id || null,
        id,
      ]);
    }
    logEvent({
      actor: request.account.email,
      action: sent?.delivered ? 'message.sent' : sent ? 'message.failed' : 'message.queued',
      subject: to.e164,
      detail: `${channel} via ${provider.name}${sent?.from ? ` from ${sent.from}` : ''}${sent && !sent.delivered ? `: ${sent.error}` : ''}`,
      ip: request.ip,
    });
    if (sent && !sent.delivered) {
      // The row is kept as failed on purpose: a text that never left is a fact
      // the operator has to see, not an error that disappears with the toast.
      throw new HttpError(502, 'sms_not_sent', sent.error || 'The carrier did not accept the text', { id });
    }
    reply.status(201);
    return { message: messageView(db_.get('SELECT * FROM messages WHERE id = ?', [id])), provider: provider.name, from: sent?.from || fromNumber?.e164 || '' };
  });

  app.patch('/messages/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Message not found');
    const body = request.body || {};
    const cast = { status: (value) => v.oneOf(value, ['queued', 'sent', 'delivered', 'failed', 'received'], 'status') };
    const fresh = patchRow(
      'messages',
      row,
      body,
      { status: 'status' },
      { actor: request.account.email, action: 'message.status', subject: row.id, ip: request.ip, cast, touch: false }
    );
    return { message: messageView(fresh) };
  });

  /**
   * Delete a text everywhere the platform can reach it: this database and the
   * carrier's history. A text the carrier still holds goes first, so a refusal
   * keeps the row and the operator can try again. The handset's own inbox is
   * named in the answer rather than silently claimed — see lib/sms.js.
   */
  app.delete('/messages/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Message not found');
    return deleteMessage(row, { actor: request.account.email, ip: request.ip });
  });

  /* -------------------------------------------------------------- billing -- */
  app.get('/billing/invoices', async (request) => {
    const where = [];
    const params = [];
    const status = v.str(request.query?.status, { name: 'status', max: 10, required: false });
    if (status) {
      where.push('status = ?');
      params.push(v.oneOf(status, ['draft', 'open', 'paid', 'overdue', 'void'], 'status'));
    }
    const items = db_
      .all(
        `${INVOICE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY COALESCE(i.due_at, i.created_at) DESC LIMIT 200`,
        params
      )
      .map(invoiceView);
    // Totals are grouped by currency: adding GBP to USD would be a false number.
    const byCurrency = db_
      .all(
        `SELECT currency,
                COALESCE(SUM(CASE WHEN status IN ('open','overdue') THEN amount_cents ELSE 0 END), 0) AS open_cents,
                COALESCE(SUM(CASE WHEN status = 'overdue' THEN amount_cents ELSE 0 END), 0) AS overdue_cents,
                COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_cents ELSE 0 END), 0) AS paid_cents,
                SUM(CASE WHEN status IN ('open','overdue') THEN 1 ELSE 0 END) AS open_count
           FROM invoices GROUP BY currency ORDER BY open_cents DESC`
      )
      .map((row) => ({
        currency: row.currency,
        openCents: row.open_cents,
        overdueCents: row.overdue_cents,
        paidCents: row.paid_cents,
        openCount: row.open_count,
      }));
    return {
      items,
      summary: {
        byCurrency,
        currencies: byCurrency.length,
        openCount: db_.get("SELECT COUNT(*) AS n FROM invoices WHERE status IN ('open','overdue')")?.n || 0,
        overdueCount: db_.get("SELECT COUNT(*) AS n FROM invoices WHERE status = 'overdue'")?.n || 0,
        paidCount: db_.get("SELECT COUNT(*) AS n FROM invoices WHERE status = 'paid'")?.n || 0,
        // What the automation is doing, so the screen can say it without guessing.
        reminders: {
          enabled: config.billing.reminders,
          scheduleDays: ladder(),
          gapHours: config.billing.reminderGapHours,
          sweepMinutes: config.billing.reminderSweepMinutes,
          sent: db_.get("SELECT COUNT(*) AS n FROM invoice_reminders WHERE status = 'sent'")?.n || 0,
          failed: db_.get("SELECT COUNT(*) AS n FROM invoice_reminders WHERE status = 'failed'")?.n || 0,
          paused: db_.get("SELECT COUNT(*) AS n FROM invoices WHERE reminders_paused = 1 AND status IN ('open','overdue')")?.n || 0,
          lastSentAt: db_.get("SELECT MAX(sent_at) AS at FROM invoice_reminders WHERE status = 'sent'")?.at || null,
          finalNotices: count("SELECT COUNT(*) AS n FROM invoice_reminders WHERE kind = 'final' AND status = 'sent'"),
        },
        // Whether the pay button in those emails can work at all.
        payments: paymentStatus(),
        // What happens after the ladder, in the same words the emails use.
        escalation: {
          ...escalationPolicy(),
          scheduled: count("SELECT COUNT(*) AS n FROM billing_accounts WHERE state = 'final-notice'"),
          suspended: count("SELECT COUNT(*) AS n FROM billing_accounts WHERE state = 'suspended'"),
          nextSuspension: db_.get(
            "SELECT MIN(suspend_on) AS at FROM billing_accounts WHERE state = 'final-notice' AND suspend_on IS NOT NULL AND suspend_on <> ''"
          )?.at || null,
          suspendedAccounts: listBillingAccounts({ state: 'suspended' }),
        },
      },
    };
  });

  /**
   * Create a bill.
   *
   * Three shapes, in order of preference: line items (the total is their sum),
   * the month's rent pulled from the ledger, or one amount typed by an operator.
   * Naming the account links the invoice to a customer, which is what lets its
   * own portal find the bill and its rent attach to the right person.
   */
  app.post('/billing/invoices', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const accountEmail = v.str(body.account, { name: 'account', max: 160, required: false });
    const account = accountEmail
      ? db_.get('SELECT * FROM accounts WHERE lower(email) = ?', [String(accountEmail).toLowerCase()])
      : null;
    if (accountEmail && !account) throw badRequest('No account has that email');
    const accountName = v.str(body.accountName || account?.company || account?.name, {
      name: 'accountName',
      max: 120,
    });
    const periodStart = isoDate(body.periodStart, 'periodStart', { required: true });
    const periodEnd = isoDate(body.periodEnd, 'periodEnd', { required: true });
    if (new Date(periodEnd) < new Date(periodStart)) throw badRequest('periodEnd cannot precede periodStart');
    const status = v.oneOf(body.status || 'open', ['draft', 'open', 'paid', 'overdue', 'void'], 'status');
    const dueAt = isoDate(body.dueAt, 'dueAt') || new Date(Date.now() + 14 * 86400_000).toISOString();
    const incoming = Array.isArray(body.items) ? body.items.slice(0, 100) : [];
    const wantsRent = body.includeRent === undefined ? !!body.rentPeriod : v.bool(body.includeRent, false);
    const rentPeriod = wantsRent ? String(body.rentPeriod || monthPeriod()).slice(0, 7) : '';
    if (rentPeriod && !monthBounds(rentPeriod)) throw badRequest('rentPeriod must be a YYYY-MM month');
    const amountCents =
      body.amountCents === undefined && (incoming.length || rentPeriod)
        ? 0
        : v.integer(body.amountCents, { name: 'amountCents', min: 0, max: 100_000_000_00, required: true });

    // The number(s) the bill is for go in the notes as well as on the row: the
    // note survives export to an email or a PDF, where the account join does not.
    const accountNumbers = account
      ? db_
          .all('SELECT e164 FROM numbers WHERE account_id = ? ORDER BY e164', [account.id])
          .map((number) => number.e164)
          .join(', ')
      : '';
    let notes = v.str(body.notes, { name: 'notes', max: 500, required: false });
    if (accountNumbers && !notes.includes(accountNumbers)) {
      notes = `${notes ? `${notes}\n` : ''}Numbers: ${accountNumbers}`.slice(0, 500);
    }

    const id = newId('inv_');
    const invoiceNo = nextInvoiceNumber();
    try {
      db_.run(
        `INSERT INTO invoices (id, invoice_no, account_name, email, account_id, rent_period, period_start, period_end,
                               amount_cents, currency, status, issued_at, due_at, paid_at, notes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          invoiceNo,
          accountName,
          v.str(body.email ?? account?.email, { name: 'email', max: 160, required: false }),
          account?.id || null,
          rentPeriod,
          periodStart,
          periodEnd,
          amountCents,
          v.str(body.currency, { name: 'currency', max: 3, required: false, fallback: 'USD' }).toUpperCase(),
          status,
          status === 'draft' ? null : now(),
          dueAt,
          status === 'paid' ? now() : null,
          notes,
        ]
      );
    } catch (err) {
      // One invoice per account per month is the invariant; a second attempt is
      // a corrected bill for the same month, so say so instead of a 500.
      if (/UNIQUE/i.test(String(err.message))) {
        throw conflict(`That account already has an invoice for ${monthLabel(rentPeriod)}`);
      }
      throw err;
    }

    for (const item of incoming) addItem(id, item);
    let rent = null;
    let plan = null;
    if (rentPeriod) {
      // A monthly bill carries the plan as well as the rent, so the invoice
      // created here says the same thing the automatic run would.
      const invoice = db_.get('SELECT * FROM invoices WHERE id = ?', [id]);
      plan = billPlanOnto(invoice, rentPeriod);
      rent = billRentOnto(db_.get('SELECT * FROM invoices WHERE id = ?', [id]), rentPeriod);
    }

    logEvent({ actor: request.account.email, action: 'billing.invoice_created', subject: invoiceNo, ip: request.ip });
    reply.status(201);
    return { invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [id])), rent, plan };
  });

  /** One invoice with everything that makes up its total. */
  app.get('/billing/invoices/:id', async (request) => {
    const row = db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    return { invoice: invoiceDetail(row) };
  });

  /**
   * Put the month's number rent on an invoice that already exists.
   *
   * The charges move from pending to invoiced in the same pass, so pressing this
   * twice bills a month once: the second press has nothing left to pull.
   */
  app.post('/billing/invoices/:id/rent', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    if (row.status === 'void') throw conflict('A void invoice cannot take new charges');
    if (row.status === 'paid') throw conflict('This invoice is already settled');
    if (!row.account_id) {
      throw badRequest('This invoice is not linked to an account, so it holds no number rent');
    }
    const period = String(request.body?.period || row.rent_period || monthPeriod()).slice(0, 7);
    if (!monthBounds(period)) throw badRequest('period must be a YYYY-MM month');
    const billed = billRentOnto(row, period);
    logEvent({
      actor: request.account.email,
      action: 'billing.rent_billed',
      subject: row.invoice_no,
      detail: `${period}: ${billed.added} line(s)`,
      ip: request.ip,
    });
    return { invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])), billed };
  });

  app.post('/billing/invoices/:id/items', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    if (row.status === 'void') throw conflict('A void invoice cannot take new lines');
    const item = addItem(row.id, request.body || {});
    logEvent({
      actor: request.account.email,
      action: 'billing.item_added',
      subject: row.invoice_no,
      detail: item.description,
      ip: request.ip,
    });
    return { item, invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])) };
  });

  app.patch('/billing/invoice-items/:id', { preHandler: requireWrite }, async (request) => {
    const item = updateItem(request.params.id, request.body || {});
    logEvent({
      actor: request.account.email,
      action: 'billing.item_updated',
      subject: item.id,
      detail: item.description,
      ip: request.ip,
    });
    return { item, invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [item.invoiceId])) };
  });

  app.delete('/billing/invoice-items/:id', { preHandler: requireWrite }, async (request) => {
    const result = removeItem(request.params.id);
    logEvent({
      actor: request.account.email,
      action: 'billing.item_removed',
      subject: result.id,
      ip: request.ip,
    });
    return { ok: true, invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [result.invoiceId])) };
  });

  /** Rent recorded for a month but not yet on any bill. */
  app.get('/billing/rent', async (request) => {
    const period = String(request.query?.period || monthPeriod()).slice(0, 7);
    if (!monthBounds(period)) throw badRequest('period must be a YYYY-MM month');
    return {
      period,
      label: monthLabel(period),
      enabled: config.billing.rentInvoicing,
      uninvoiced: uninvoicedRent({ period }),
      invoices: db_
        .all('SELECT * FROM invoices WHERE rent_period = ? ORDER BY created_at DESC', [period])
        .map(invoiceView),
    };
  });

  /** Bill every subscriber and every account that owes rent for a month, now. */
  app.post('/billing/rent/run', { preHandler: requireWrite }, async (request) => {
    const period = String(request.body?.period || monthPeriod()).slice(0, 7);
    if (!monthBounds(period)) throw badRequest('period must be a YYYY-MM month');
    const accountEmail = v.str(request.body?.account, { name: 'account', max: 160, required: false });
    const account = accountEmail
      ? db_.get('SELECT * FROM accounts WHERE lower(email) = ?', [String(accountEmail).toLowerCase()])
      : null;
    if (accountEmail && !account) throw badRequest('No account has that email');
    const result = runMonthlyInvoicing({ period, accountId: account?.id || null });
    logEvent({
      actor: request.account.email,
      action: 'billing.rent_run',
      subject: period,
      detail: `${result.planLines} plan + ${result.billedLines} rent line(s) across ${result.invoices.length} invoice(s)`,
      ip: request.ip,
    });
    return { ...result, label: monthLabel(period), uninvoiced: uninvoicedRent({ period }) };
  });

  app.patch('/billing/invoices/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    const body = request.body || {};
    const patch = {};
    if (body.status !== undefined) {
      patch.status = v.oneOf(body.status, ['draft', 'open', 'paid', 'overdue', 'void'], 'status');
      // Payment is a timestamp fact, not just a label: transitioning sets it,
      // reopening clears it so an invoice cannot claim it was paid twice.
      patch.paid_at = patch.status === 'paid' ? row.paid_at || now() : null;
    }
    // A bill built from lines owns its total: typing one by hand would make the
    // invoice disagree with the items printed underneath it.
    if (body.amountCents !== undefined) {
      if (itemsFor(row.id).length) {
        throw badRequest('This invoice is built from line items — edit the items instead of the total');
      }
      patch.amount_cents = v.integer(body.amountCents, { name: 'amountCents', min: 0, max: 100_000_000_00 });
    }
    if (body.dueAt !== undefined) patch.due_at = isoDate(body.dueAt, 'dueAt', { required: true });
    if (body.notes !== undefined) patch.notes = v.str(body.notes, { name: 'notes', max: 500, required: false });
    if (body.email !== undefined) patch.email = v.str(body.email, { name: 'email', max: 160, required: false });
    if (body.accountName !== undefined) patch.account_name = v.str(body.accountName, { name: 'accountName', max: 120 });
    if (body.currency !== undefined) patch.currency = v.str(body.currency, { name: 'currency', max: 3 }).toUpperCase();
    if (body.remindersPaused !== undefined) patch.reminders_paused = v.bool(body.remindersPaused, false) ? 1 : 0;
    if (body.periodStart !== undefined) patch.period_start = isoDate(body.periodStart, 'periodStart', { required: true });
    if (body.periodEnd !== undefined) patch.period_end = isoDate(body.periodEnd, 'periodEnd', { required: true });
    if (patch.period_start && patch.period_end && new Date(patch.period_end) < new Date(patch.period_start)) {
      throw badRequest('periodEnd cannot precede periodStart');
    }
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
    db_.run(`UPDATE invoices SET ${sets} WHERE id = ?`, [...Object.values(patch), row.id]);
    // A void bill hands its month back to the ledger, so a corrected invoice can
    // carry it rather than the customer paying for a month twice.
    if (patch.status === 'void') releaseRentFromInvoice(row.id);
    logEvent({ actor: request.account.email, action: 'billing.invoice_updated', subject: row.invoice_no, ip: request.ip });
    return { invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])) };
  });

  /**
   * Apply a promotion as a negative line.
   *
   * The discount is stored like any other line, so the total is still the sum of
   * what the invoice shows and a customer can see exactly what was taken off.
   * It is refused once the bill is settled or void: neither can change now.
   */
  app.post('/billing/invoices/:id/promo', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    if (row.status === 'void') throw conflict('A void invoice cannot take a promotion');
    if (row.status === 'paid') throw conflict('This invoice is already settled');
    const body = request.body || {};
    const percent =
      body.percent === undefined
        ? null
        : v.integer(body.percent, { name: 'percent', min: 1, max: 100, required: true });
    const requested =
      body.amountCents === undefined
        ? null
        : v.integer(body.amountCents, { name: 'amountCents', min: 1, max: 100_000_000_00, required: true });
    if (!percent && !requested) throw badRequest('Give a discount percentage or an amount');
    const before = Number(row.amount_cents || 0);
    if (before <= 0) throw badRequest('This invoice has nothing left to discount');
    const discount = Math.min(requested ?? Math.round((before * percent) / 100), before);
    if (discount <= 0) throw badRequest('That promotion is worth nothing');
    // An invoice with no lines is one typed amount. Represent it as a line first,
    // otherwise the discount would become the whole total when the invoice is
    // recalculated from its items.
    if (!itemsFor(row.id).length) {
      addItem(row.id, {
        kind: 'charge',
        description: 'Invoice amount',
        quantity: 1,
        amountCents: before,
      });
    }
    const label = v.str(body.label, { name: 'label', max: 120, required: false });
    const item = addItem(row.id, {
      kind: 'discount',
      description: label || (percent ? `Promotion — ${percent}% off` : 'Promotion'),
      amountCents: -discount,
    });
    logEvent({
      actor: request.account.email,
      action: 'billing.promo_applied',
      subject: row.invoice_no,
      detail: `$${(discount / 100).toFixed(2)} off: ${item.description}`,
      ip: request.ip,
    });
    return {
      invoice: invoiceDetail(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])),
      discountCents: discount,
      item,
    };
  });

  /** Delete a bill outright. Its lines and reminders cascade with it. */
  app.delete('/billing/invoices/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    // A deleted bill cannot keep a month of rent marked invoiced: the charge goes
    // back to the ledger so the month can be billed again if it still is owed.
    releaseRentFromInvoice(row.id);
    db_.run('DELETE FROM invoices WHERE id = ?', [row.id]);
    logEvent({
      actor: request.account.email,
      action: 'billing.invoice_deleted',
      subject: row.invoice_no,
      detail: row.account_name,
      ip: request.ip,
    });
    return { ok: true, deleted: row.invoice_no };
  });

  app.post('/billing/invoices/:id/resend', { preHandler: requireWrite }, async (request) => {
    const row = db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    if (!row.email) throw badRequest('Add a billing email to this invoice before resending it');
    if (row.status === 'void') throw conflict('A void invoice cannot be resent');
    // One template, both parts: the HTML a customer reads and the text a
    // provider or a log falls back to describe the same invoice.
    const message = invoiceEmail({ ...row, items: itemsFor(row.id) });
    const result = await deliverNotice({ to: row.email, ...message });
    // The provider is recorded whether or not it worked: a failed attempt names
    // who was asked, which is the part that makes an outage traceable.
    db_.run(
      `UPDATE invoices
          SET last_provider = ?, last_send_error = ?,
              last_sent_at = CASE WHEN ? = 1 THEN ? ELSE last_sent_at END
        WHERE id = ?`,
      [
        result.channel || '',
        result.delivered ? '' : String(result.error || 'unknown').slice(0, 300),
        result.delivered ? 1 : 0,
        now(),
        row.id,
      ]
    );
    logEvent({
      actor: request.account.email,
      action: 'billing.invoice_resent',
      subject: row.invoice_no,
      detail: `${row.email} via ${result.channel}: ${result.delivered ? 'sent' : result.error}`,
      ip: request.ip,
    });
    return {
      sent: result.delivered,
      channel: result.channel,
      simulated: !!result.simulated,
      error: result.error || null,
      invoice: invoiceView(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])),
    };
  });

  /* ------------------------------------------------------------ reminders -- */

  app.get('/billing/invoices/:id/reminders', async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    return {
      invoiceId: row.id,
      invoiceNo: row.invoice_no,
      paused: !!row.reminders_paused,
      items: reminderHistory(row.id),
      schedule: {
        enabled: config.billing.reminders,
        days: ladder(),
        gapHours: config.billing.reminderGapHours,
      },
    };
  });

  app.post('/billing/invoices/:id/reminder', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM invoices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Invoice not found');
    if (!row.email) throw badRequest('Add a billing email to this invoice before sending a reminder');
    if (row.status === 'paid') throw conflict('This invoice is paid — there is nothing to remind about');
    if (row.status === 'void') throw conflict('A void invoice cannot be reminded');
    if (!row.due_at) throw badRequest('Set a due date before sending a reminder');

    const result = await sendReminderNow(row.id, { actor: request.account.email });
    logEvent({
      actor: request.account.email,
      action: 'billing.reminder_manual',
      subject: row.invoice_no,
      detail: `${row.email}: ${result.action}${result.error ? ` (${result.error})` : ''}`,
      ip: request.ip,
    });
    return {
      ...result,
      invoice: invoiceView(db_.get(`${INVOICE_SELECT} WHERE i.id = ?`, [row.id])),
      items: reminderHistory(row.id),
    };
  });

  // The sweep is normally a timer; this is the operator's "run it now", for a
  // batch that arrived late or a provider that was down overnight.
  app.post('/billing/reminders/run', { preHandler: requireWrite }, async (request) => {
    const result = await runReminderSweep({ actor: request.account.email });
    logEvent({
      actor: request.account.email,
      action: 'billing.reminder_sweep',
      detail: `${result.checked} checked, ${result.sent} sent, ${result.failed} failed, ${result.markedOverdue} newly overdue`,
      ip: request.ip,
    });
    return result;
  });

  // Proves the stored Stripe credentials against Stripe itself. The screen
  // shows the same checks the notice button depends on, so a dead key or a
  // webhook pointing at an old host is found here instead of by a customer who
  // paid an invoice that never cleared.
  app.post('/billing/payments/test', { preHandler: requireWrite }, async (request) => {
    const result = await testConnection();
    logEvent({
      actor: request.account.email,
      action: 'billing.payments_tested',
      detail: result.ok
        ? `ok · ${result.mode} mode`
        : result.checks
            .filter((entry) => entry.state === 'fail')
            .map((entry) => entry.id)
            .join(', '),
      ip: request.ip,
    });
    return result;
  });

  // The endpoint's event list without the price of the full test. The Billing
  // screen reads this on load so a missing event is visible on the page, not
  // only behind a button that also probes Checkout. One Stripe read, no
  // session created, nothing charged.
  app.get('/billing/payments/webhook', async () => ({ webhook: await webhookEventStatus() }));

  // The gap the test reports, closed: an endpoint in Stripe that is missing an
  // event this platform needs gets it, and keeps every event it had. Safe to
  // press twice — the second press finds nothing missing.
  app.post('/billing/payments/webhook/repair', { preHandler: requireWrite }, async (request) => {
    const result = await repairWebhookEndpoint({ actor: request.account.email });
    if (!result.ok) {
      const reasons = {
        stripe_not_configured: 'Add the Stripe secret key in Settings → Vault first.',
        not_registered: `No endpoint points at ${webhookUrl()}. Add it in Stripe → Developers → Webhooks, then run this again.`,
      };
      throw badRequest(reasons[result.error] || `Stripe could not be updated: ${result.error}`);
    }
    logEvent({
      actor: request.account.email,
      action: 'billing.webhook_repair',
      detail: result.changed
        ? `added ${result.added.join(', ')} · ${result.endpointId}`
        : `nothing to do (${result.reason})`,
      ip: request.ip,
    });
    return result;
  });

  /* ---------------------------------------------------------- escalation -- */

  // Dunning state per billing account, with the balance recomputed on read so a
  // paid invoice cannot leave a stale number on the screen.
  app.get('/billing/accounts', async (request) => {
    const state = v.str(request.query?.state, { name: 'state', max: 20, required: false });
    const items = listBillingAccounts({
      state: state ? v.oneOf(state, ['current', 'final-notice', 'suspended'], 'state') : '',
    });
    const scheduled = items.filter((row) => row.state === 'final-notice');
    return {
      items,
      summary: {
        ...escalationPolicy(),
        watched: items.length,
        scheduled: scheduled.length,
        suspended: items.filter((row) => row.state === 'suspended').length,
        nextSuspension: scheduled.map((row) => row.suspendOn).filter(Boolean).sort()[0] || null,
        owedCents: items.reduce((total, row) => (row.currency === 'USD' ? total + row.overdueCents : total), 0),
      },
    };
  });

  /**
   * The accounts a person can suspend, with the identity behind each one.
   *
   * Billing and Authentik are two records of the same customer, and a
   * suspension only works when both agree: switching off an extension while the
   * Authentik user can still sign in leaves the customer half in service. This
   * is the list the admin panel toggles, so it includes accounts that have never
   * been invoiced — an operator may need to switch off a line before any bill
   * exists.
   */
  app.get('/billing/customers', async () => {
    const rows = db_.all(
      `SELECT a.id, a.email, a.name, a.company, a.role, a.account_kind, a.suspended_at,
              b.id AS billing_id, b.state AS billing_state, b.suspend_on, b.suspend_reason,
              (SELECT COUNT(*) FROM extensions e WHERE e.account_id = a.id) AS extensions,
              (SELECT COUNT(*) FROM numbers n WHERE n.account_id = a.id) AS numbers
         FROM accounts a
         LEFT JOIN billing_accounts b ON b.email = lower(a.email)
        ORDER BY a.name COLLATE NOCASE, a.email`
    );
    const identities = await identitySnapshot(rows.map((row) => row.email)).catch(() => ({}));
    const configured = Object.keys(identities || {}).length > 0;
    const items = rows.map((row) => {
      const balance = owed(row.email);
      const identity = identities[String(row.email || '').toLowerCase()];
      return {
        id: row.id,
        billingId: row.billing_id || null,
        email: row.email,
        name: row.name || row.company || row.email,
        company: row.company || '',
        role: row.role,
        kind: row.account_kind || 'staff',
        state: row.billing_state || (row.suspended_at ? 'suspended' : 'current'),
        suspendOn: row.suspend_on || null,
        suspendReason: row.suspend_reason || '',
        loginBlocked: !!row.suspended_at,
        extensions: row.extensions,
        numbers: row.numbers,
        overdueCents: balance.cents,
        currency: balance.currency,
        // 'unknown' is the honest answer when the identity provider cannot be
        // read at all: it is not the same as a missing user.
        identity: configured ? (identity?.exists ? (identity.active ? 'active' : 'disabled') : 'missing') : 'unknown',
        canSuspend: row.role !== 'owner',
      };
    });
    return {
      items,
      summary: {
        accounts: items.length,
        suspended: items.filter((row) => row.state === 'suspended').length,
        active: items.filter((row) => row.identity === 'active').length,
        disabled: items.filter((row) => row.identity === 'disabled').length,
        missing: items.filter((row) => row.identity === 'missing').length,
        identityConfigured: configured,
      },
    };
  });

  /**
   * Switch one customer off by hand.
   *
   * The sweep suspends on its own schedule; this is the operator's toggle, so it
   * does not require a final notice first. It does the same work — extensions
   * off, logins blocked, Authentik identity deactivated, switch reloaded — and
   * is audited with the reason that was typed.
   */
  app.post('/billing/customers/:id/suspend', { preHandler: requireWrite }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.id]);
    if (!account) throw notFound('Account not found');
    if (account.role === 'owner') throw conflict('The owner account is never suspended');
    ensureBillingAccount(account.email, { name: account.company || account.name });
    const reason = v.str(request.body?.reason, { name: 'reason', max: 120, required: false }) || 'operator suspension';
    const result = await suspendAccount(account.email, {
      actor: request.account.email,
      reason,
      force: true,
    });
    if (result.action !== 'suspended') {
      throw conflict(
        result.reason === 'already-suspended'
          ? 'This account is already suspended'
          : 'This account could not be suspended'
      );
    }
    logEvent({
      actor: request.account.email,
      action: 'billing.account_suspended_manual',
      subject: account.email,
      detail: `${reason}: ${result.extensionsOff} extension(s) off, authentik ${
        result.identity?.ok ? 'disabled' : result.identity?.reason || 'unknown'
      }`,
      ip: request.ip,
    });
    return result;
  });

  /** The toggle's other half: bring a manually suspended account back on. */
  app.post('/billing/customers/:id/reinstate', { preHandler: requireWrite }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.id]);
    if (!account) throw notFound('Account not found');
    ensureBillingAccount(account.email, { name: account.company || account.name });
    const result = await reinstateAccount(account.email, {
      actor: request.account.email,
      reason: 'operator override',
    });
    if (result.action !== 'reinstated') {
      throw conflict('This account is not suspended');
    }
    logEvent({
      actor: request.account.email,
      action: 'billing.account_reinstated_manual',
      subject: account.email,
      detail: `${result.extensionsRestored} extension(s) back on, authentik ${
        result.identity?.ok ? 'active' : result.identity?.reason || 'unknown'
      }`,
      ip: request.ip,
    });
    return result;
  });

  app.get('/billing/accounts/:id', async (request) => {
    const row = db_.get('SELECT email FROM billing_accounts WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Billing account not found');
    const account = billingAccount(row.email);
    return {
      account,
      invoices: db_
        .all(
          `${INVOICE_SELECT} WHERE lower(i.email) = ? ORDER BY date(i.due_at) ASC LIMIT 50`,
          [row.email]
        )
        .map(invoiceView),
    };
  });

  // The operator's escape hatch. Paying reinstates automatically; this is for
  // the case a person decides the suspension was wrong, and it is audited.
  app.post('/billing/accounts/:id/reinstate', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT email FROM billing_accounts WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Billing account not found');
    const force = v.bool(request.body?.force, false);
    const result = await reinstateAccount(row.email, {
      actor: request.account.email,
      reason: force ? 'operator override' : 'paid',
    });
    if (result.action !== 'reinstated') {
      throw conflict(
        'This account still owes money. Settle or void the open invoices, or reinstate it as an override.',
        { overdueCents: result.overdueCents ?? 0, currency: result.currency || 'USD' }
      );
    }
    logEvent({
      actor: request.account.email,
      action: 'billing.account_reinstated_manual',
      subject: row.email,
      detail: `${result.extensionsRestored} extension(s) back on${force ? ', override' : ''}`,
      ip: request.ip,
    });
    return result;
  });

  /* --------------------------------------------------------------- estate -- */
  app.get('/estate/sites', async () => {
    const items = db_.all(`${SITE_SELECT} ORDER BY s.name`).map(siteView);
    return {
      items,
      summary: {
        sites: items.length,
        // Counted from the inventory, not by summing the sites: a handset that
        // exists but has not been put on a site yet is still equipment on a
        // desk, and summing per-site counts made a three-device estate read as
        // empty while the rows sat right below the tiles.
        devices: count('SELECT COUNT(*) AS n FROM devices'),
        online: count("SELECT COUNT(*) AS n FROM devices WHERE status = 'online'"),
        unassigned: count('SELECT COUNT(*) AS n FROM devices WHERE site_id IS NULL'),
        // Estate-wide, so a filtered device list cannot change the tiles above it.
        problemDevices: count("SELECT COUNT(*) AS n FROM devices WHERE status IN ('offline', 'faulty')"),
        silentDevices: db_
          .all("SELECT status, last_seen_at FROM devices WHERE status = 'online'")
          .filter((device) => isSilent(device, config.devices.staleAfterSec)).length,
        degraded: items.filter((site) => site.status === 'degraded').length,
        offline: items.filter((site) => site.status === 'offline').length,
      },
    };
  });

  app.post('/estate/sites', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 80 });
    if (db_.get('SELECT id FROM sites WHERE name = ?', [name])) throw conflict(`A site named ${name} already exists`);
    const id = newId('ste_');
    db_.run(
      `INSERT INTO sites (id, name, address, city, country, timezone, status, latency_ms, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        v.str(body.address, { name: 'address', max: 160, required: false }),
        v.str(body.city, { name: 'city', max: 80, required: false }),
        v.str(body.country, { name: 'country', max: 2, required: false }).toUpperCase(),
        v.str(body.timezone, { name: 'timezone', max: 40, required: false }),
        v.oneOf(body.status || 'active', ['active', 'degraded', 'offline', 'planned'], 'status'),
        v.integer(body.latencyMs, { name: 'latencyMs', min: 0, max: 60000, required: false, fallback: 0 }),
        now(),
      ]
    );
    logEvent({ actor: request.account.email, action: 'estate.site_created', subject: name, ip: request.ip });
    reply.status(201);
    return { site: siteById(id) };
  });

  app.patch('/estate/sites/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM sites WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Site not found');
    const body = request.body || {};
    const cast = {
      name: (value) => v.str(value, { name: 'name', max: 80 }),
      address: (value) => v.str(value, { name: 'address', max: 160, required: false }),
      city: (value) => v.str(value, { name: 'city', max: 80, required: false }),
      country: (value) => v.str(value, { name: 'country', max: 2, required: false }).toUpperCase(),
      timezone: (value) => v.str(value, { name: 'timezone', max: 40, required: false }),
      status: (value) => v.oneOf(value, ['active', 'degraded', 'offline', 'planned'], 'status'),
      latencyMs: (value) => v.integer(value, { name: 'latencyMs', min: 0, max: 60000 }),
    };
    patchRow(
      'sites',
      row,
      body,
      { name: 'name', address: 'address', city: 'city', country: 'country', timezone: 'timezone', status: 'status', latencyMs: 'latency_ms' },
      { actor: request.account.email, action: 'estate.site_updated', subject: row.name, ip: request.ip, cast }
    );
    return { site: siteById(row.id) };
  });

  app.delete('/estate/sites/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM sites WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Site not found');
    // Devices belong to the site: deleting it retires its equipment with it.
    db_.run('DELETE FROM sites WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'estate.site_deleted', subject: row.name, ip: request.ip });
    return { ok: true };
  });

  /* -------------------------------------------------------------- devices -- */
  app.get('/estate/devices', async (request) => {
    const where = [];
    const params = [];
    if (request.query?.site) {
      where.push('d.site_id = ?');
      params.push(linkSite(request.query.site));
    }
    if (request.query?.kind) {
      where.push('d.kind = ?');
      params.push(v.oneOf(request.query.kind, DEVICE_KINDS, 'kind'));
    }
    if (request.query?.status) {
      where.push('d.status = ?');
      params.push(v.oneOf(request.query.status, DEVICE_STATES, 'status'));
    }
    const items = db_
      .all(
        `${DEVICE_SELECT} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY s.name, d.name`,
        params
      )
      .map(deviceView);
    return {
      items,
      summary: {
        total: items.length,
        online: items.filter((device) => device.status === 'online').length,
        offline: items.filter((device) => device.status === 'offline').length,
        provisioning: items.filter((device) => device.status === 'provisioning').length,
        faulty: items.filter((device) => device.status === 'faulty').length,
        silent: items.filter((device) => device.silent).length,
        kinds: DEVICE_KINDS.map((kind) => ({ kind, count: items.filter((device) => device.kind === kind).length })),
        checkInSec: config.devices.checkInSec,
        staleAfterSec: config.devices.staleAfterSec,
      },
    };
  });

  app.post('/estate/devices', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const mac = normalizeMac(body.mac);
    if (mac && db_.get('SELECT id FROM devices WHERE mac = ?', [mac])) {
      throw conflict(`A device with MAC ${mac} is already provisioned`);
    }
    const id = newId('dev_');
    // The check-in credential is minted with the row: it is the device's own
    // identity, so it is returned exactly once and only its hash is kept.
    const token = newDeviceToken();
    db_.run(
      `INSERT INTO devices (id, site_id, extension_id, name, kind, model, mac, ip, firmware, status, token_hash, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        linkSite(body.siteId ?? body.site),
        linkExtension(body.extension ?? body.extensionId),
        v.str(body.name, { name: 'name', max: 80 }),
        v.oneOf(body.kind || 'handset', DEVICE_KINDS, 'kind'),
        v.str(body.model, { name: 'model', max: 80, required: false }),
        mac,
        normalizeIp(body.ip),
        v.str(body.firmware, { name: 'firmware', max: 40, required: false }),
        v.oneOf(body.status || 'provisioning', DEVICE_STATES, 'status'),
        token.hash,
        body.lastSeenAt || now(),
      ]
    );
    logEvent({
      actor: request.account.email,
      action: 'estate.device_created',
      subject: String(body.name).slice(0, 80),
      detail: `${body.kind || 'handset'}${mac ? ` ${mac}` : ''}`,
      ip: request.ip,
    });
    reply.status(201);
    return { device: deviceById(id), token: token.secret, checkInSec: config.devices.checkInSec };
  });

  app.post('/estate/devices/:id/token', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM devices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Device not found');
    const token = newDeviceToken();
    db_.run('UPDATE devices SET token_hash = ?, updated_at = ? WHERE id = ?', [token.hash, now(), row.id]);
    logEvent({
      actor: request.account.email,
      action: 'estate.device_token_rotated',
      subject: row.name,
      detail: 'previous token can no longer check in',
      ip: request.ip,
    });
    return { device: deviceById(row.id), token: token.secret, checkInSec: config.devices.checkInSec };
  });

  app.patch('/estate/devices/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM devices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Device not found');
    const body = request.body || {};
    const cast = {
      name: (value) => v.str(value, { name: 'name', max: 80 }),
      kind: (value) => v.oneOf(value, DEVICE_KINDS, 'kind'),
      model: (value) => v.str(value, { name: 'model', max: 80, required: false }),
      mac: normalizeMac,
      ip: normalizeIp,
      firmware: (value) => v.str(value, { name: 'firmware', max: 40, required: false }),
      status: (value) => v.oneOf(value, DEVICE_STATES, 'status'),
      siteId: linkSite,
      extension: linkExtension,
    };
    if (body.mac !== undefined) {
      const mac = normalizeMac(body.mac);
      const owner = mac && db_.get('SELECT id FROM devices WHERE mac = ? AND id != ?', [mac, row.id]);
      if (owner) throw conflict(`A device with MAC ${mac} is already provisioned`);
    }
    patchRow(
      'devices',
      row,
      body,
      { name: 'name', kind: 'kind', model: 'model', mac: 'mac', ip: 'ip', firmware: 'firmware', status: 'status', siteId: 'site_id', extension: 'extension_id' },
      { actor: request.account.email, action: 'estate.device_updated', subject: row.name, ip: request.ip, cast }
    );
    // A device that reports itself online has, by definition, just been seen.
    if (body.status === 'online') db_.run('UPDATE devices SET last_seen_at = ? WHERE id = ?', [now(), row.id]);
    return { device: deviceById(row.id) };
  });

  /**
   * Returns a config file the handset can boot from. Generating it rotates the
   * check-in token: the config is the only copy of the new one.
   */
  app.get('/estate/devices/:id/provisioning', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM devices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Device not found');
    const kind = v.oneOf(request.query?.format || 'telno', PROFILE_KINDS, 'format');
    const extension = row.extension_id
      ? db_.get('SELECT * FROM extensions WHERE id = ?', [row.extension_id])
      : null;
    const token = newDeviceToken();
    db_.run('UPDATE devices SET token_hash = ?, updated_at = ? WHERE id = ?', [token.hash, now(), row.id]);
    const built = buildProfile(kind, {
      device: { name: row.name, mac: row.mac, kind: row.kind, label: extension?.extension || row.name },
      extension,
      token: token.secret,
    });
    logEvent({
      actor: request.account.email,
      action: 'estate.device_provisioned',
      subject: row.name,
      detail: `${kind} profile issued, token rotated`,
      ip: request.ip,
    });
    return {
      deviceId: row.id,
      format: kind,
      fileName: built.fileName,
      contentType: built.contentType,
      config: built.body,
    };
  });

  app.delete('/estate/devices/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM devices WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Device not found');
    db_.run('DELETE FROM devices WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'estate.device_deleted', subject: row.name, ip: request.ip });
    return { ok: true };
  });

  /* --------------------------------------------------------------- health -- */
  const latestChecks = () =>
    db_.all(
      `SELECT h.* FROM health_checks h
         JOIN (SELECT target, MAX(id) AS id FROM health_checks GROUP BY target) last ON last.id = h.id
        ORDER BY h.status != 'up' DESC, h.target`
    );

  const healthSummary = async () => {
    const checks = latestChecks();
    const telephony = await telephonyStatus();
    const channels = channelStatus();
    const dbStart = performance.now();
    db_.get('SELECT 1 AS n');
    const dbLatency = Math.max(1, Math.round(performance.now() - dbStart));
    return {
      status: checks.some((check) => check.status === 'down')
        ? 'down'
        : checks.some((check) => check.status === 'degraded')
          ? 'degraded'
          : 'up',
      counts: {
        up: checks.filter((check) => check.status === 'up').length,
        degraded: checks.filter((check) => check.status === 'degraded').length,
        down: checks.filter((check) => check.status === 'down').length,
      },
      runtime: {
        uptime: Math.round(process.uptime()),
        memoryMb: Math.round(process.memoryUsage().rss / 1024 / 1024),
        node: process.version,
        dbLatencyMs: dbLatency,
      },
      telephony,
      channels,
      checks: checks.map((row) => ({
        id: row.id,
        target: row.target,
        kind: row.kind,
        status: row.status,
        latencyMs: row.latency_ms,
        detail: row.detail,
        checkedAt: row.checked_at,
      })),
    };
  };

  app.get('/health/summary', async () => healthSummary());

  app.get('/health/checks', async (request) => ({
    items: db_
      .all('SELECT * FROM health_checks ORDER BY id DESC LIMIT ?', [
        v.integer(request.query?.limit, { name: 'limit', min: 1, max: 500, required: false, fallback: 60 }),
      ])
      .map((row) => ({
        id: row.id,
        target: row.target,
        kind: row.kind,
        status: row.status,
        latencyMs: row.latency_ms,
        detail: row.detail,
        checkedAt: row.checked_at,
      })),
  }));

  /** Runs the probes that this container can actually observe. */
  app.post('/health/checks/run', { preHandler: requireWrite }, async (request) => {
    const started = performance.now();
    db_.get('SELECT 1 AS n');
    const dbLatency = Math.max(1, Math.round(performance.now() - started));

    const switchStart = performance.now();
    const telephony = await telephonyStatus();
    const switchLatency = Math.max(1, Math.round(performance.now() - switchStart));
    const channels = channelStatus();
    const domains = db_.get('SELECT COUNT(*) AS total, COALESCE(SUM(enabled), 0) AS enabled FROM domains') || { total: 0, enabled: 0 };
    const speech = await speechStatus();

    const probes = [
      {
        target: 'database',
        kind: 'database',
        status: 'up',
        latencyMs: dbLatency,
        detail: 'SQLite read/write, WAL mode',
      },
      {
        target: 'api',
        kind: 'api',
        status: 'up',
        latencyMs: Math.round(performance.now() - started),
        detail: `${Math.round(process.memoryUsage().rss / 1024 / 1024)} MB rss, up ${Math.round(process.uptime())}s`,
      },
      {
        target: 'switch',
        kind: 'switch',
        status: telephony.connected ? 'up' : telephony.simulated ? 'degraded' : 'down',
        latencyMs: telephony.connected ? switchLatency : 0,
        detail: telephony.simulated
          ? 'Simulated switch — AMI not connected'
          : telephony.connected
            ? `AMI connected to ${telephony.host || 'switch'}`
            : telephony.error || 'AMI not connected',
      },
      {
        target: 'delivery',
        kind: 'delivery',
        status: channels.active && channels.active !== 'console' ? 'up' : 'degraded',
        latencyMs: 0,
        detail: `Verification channel: ${channels.active || 'none'} (available: ${channels.available?.join(', ') || 'none'})`,
      },
      {
        target: 'speech',
        // The table's kind is a closed list; a speech server is an HTTP API.
        kind: 'api',
        status: speech.status,
        latencyMs: speech.latencyMs || 0,
        detail: speech.detail,
      },
      {
        target: 'directory hosts',
        kind: 'dns',
        status: domains.total > 0 && domains.enabled === domains.total ? 'up' : domains.total > 0 ? 'degraded' : 'down',
        latencyMs: 0,
        detail: `${domains.enabled}/${domains.total} hosts enabled`,
      },
    ];

    const stamp = now();
    for (const probe of probes) {
      db_.run(
        'INSERT INTO health_checks (target, kind, status, latency_ms, detail, checked_at) VALUES (?, ?, ?, ?, ?, ?)',
        [probe.target, probe.kind, probe.status, probe.latencyMs, probe.detail, stamp]
      );
    }
    logEvent({
      actor: request.account.email,
      action: 'health.checks_run',
      subject: `${probes.length} targets`,
      detail: probes.map((probe) => `${probe.target}:${probe.status}`).join(' '),
      ip: request.ip,
    });
    return { ...(await healthSummary()), ranAt: stamp };
  });

  /* ----------------------------------------------------------- operations -- */
  app.get('/operations/tasks', async (request) => {
    const where = [];
    const params = [];
    const status = v.str(request.query?.status, { name: 'status', max: 12, required: false });
    if (status) {
      where.push('t.status = ?');
      params.push(v.oneOf(status, ['open', 'in_progress', 'blocked', 'done'], 'status'));
    }
    const items = db_
      .all(
        `SELECT t.*, s.name AS site_name FROM tasks t
           LEFT JOIN sites s ON s.id = t.site_id
          ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
          ORDER BY CASE t.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END,
                   COALESCE(t.due_at, '9999')`
        ,
        params
      )
      .map(taskView);
    const overdue = db_.get(
      "SELECT COUNT(*) AS n FROM tasks WHERE status != 'done' AND due_at IS NOT NULL AND due_at < ?",
      [now()]
    )?.n || 0;
    return {
      items,
      summary: {
        open: items.filter((task) => task.status === 'open').length,
        inProgress: items.filter((task) => task.status === 'in_progress').length,
        blocked: items.filter((task) => task.status === 'blocked').length,
        done: items.filter((task) => task.status === 'done').length,
        overdue,
      },
    };
  });

  app.post('/operations/tasks', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const id = newId('tsk_');
    const siteId = body.siteId
      ? db_.get('SELECT id FROM sites WHERE id = ? OR name = ?', [String(body.siteId), String(body.siteId)])?.id || null
      : null;
    db_.run(
      `INSERT INTO tasks (id, title, kind, priority, status, assignee, site_id, due_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        v.str(body.title, { name: 'title', min: 3, max: 140 }),
        v.oneOf(body.kind || 'maintenance', ['maintenance', 'incident', 'change', 'provisioning', 'audit'], 'kind'),
        v.oneOf(body.priority || 'normal', ['low', 'normal', 'high', 'critical'], 'priority'),
        v.oneOf(body.status || 'open', ['open', 'in_progress', 'blocked', 'done'], 'status'),
        v.str(body.assignee, { name: 'assignee', max: 80, required: false }),
        siteId,
        isoDate(body.dueAt, 'dueAt') || null,
        v.str(body.note, { name: 'note', max: 500, required: false }),
      ]
    );
    logEvent({ actor: request.account.email, action: 'operations.task_created', subject: String(body.title).slice(0, 80), ip: request.ip });
    reply.status(201);
    return {
      task: taskView(
        db_.get('SELECT t.*, s.name AS site_name FROM tasks t LEFT JOIN sites s ON s.id = t.site_id WHERE t.id = ?', [id])
      ),
    };
  });

  app.patch('/operations/tasks/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM tasks WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Task not found');
    const body = request.body || {};
    const cast = {
      status: (value) => v.oneOf(value, ['open', 'in_progress', 'blocked', 'done'], 'status'),
      priority: (value) => v.oneOf(value, ['low', 'normal', 'high', 'critical'], 'priority'),
      assignee: (value) => v.str(value, { name: 'assignee', max: 80, required: false }),
      dueAt: (value) => isoDate(value, 'dueAt', { required: true }),
      note: (value) => v.str(value, { name: 'note', max: 500, required: false }),
      title: (value) => v.str(value, { name: 'title', min: 3, max: 140 }),
    };
    const fresh = patchRow(
      'tasks',
      row,
      body,
      { status: 'status', priority: 'priority', assignee: 'assignee', dueAt: 'due_at', note: 'note', title: 'title' },
      { actor: request.account.email, action: 'operations.task_updated', subject: row.title.slice(0, 80), ip: request.ip, cast }
    );
    return {
      task: taskView(
        db_.get('SELECT t.*, s.name AS site_name FROM tasks t LEFT JOIN sites s ON s.id = t.site_id WHERE t.id = ?', [row.id])
      ),
    };
  });

  app.delete('/operations/tasks/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM tasks WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Task not found');
    db_.run('DELETE FROM tasks WHERE id = ?', [row.id]);
    logEvent({ actor: request.account.email, action: 'operations.task_deleted', subject: row.title.slice(0, 80), ip: request.ip });
    return { ok: true };
  });
}
