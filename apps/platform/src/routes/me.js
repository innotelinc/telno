import { extname } from 'node:path';
import { db_, newId, now } from '../db/index.js';
import { formatNumber, normalizeNumber } from '../lib/e164.js';
import {
  addonOffersFor,
  entitlementFor,
  planView,
  startSubscription,
  subscriptionForAccount,
  subscriptionView,
} from '../lib/subscriptions.js';
import { payUrlForInvoice, stripeConfigured } from '../lib/payments.js';
import { publicBrand } from '../lib/brand.js';
import { addItem, invoiceForMonth, itemsFor, recalcInvoice } from '../lib/invoicing.js';
import { profileView, saveProfile } from '../lib/profile.js';
import { config } from '../config.js';
import { conflict, notFound, badRequest, forbidden } from '../lib/errors.js';
import * as v from '../lib/validate.js';
import { logEvent } from '../lib/audit.js';
import { sendFax } from '../lib/fax.js';
import { EXT_FOR_TYPE, describeMedia, mediaName, readStream, saveMedia } from '../lib/media.js';
import { resolveNumber } from '../lib/registry.js';
import { lineForNewNumber, normalizeForwardTarget, secondaryNumbers } from '../lib/extensions.js';
import * as voipms from '../lib/carriers/voipms.js';
import { monthPeriod, nextPeriod, parseBillingDate, recordRentalCharge } from '../lib/rentals.js';
import { syncNumberToListing } from '../lib/profile.js';
import { syncMailboxNumbers } from '../lib/mail-accounts.js';
import { dograhConnection, listTools, syncVoiceAgent } from '../lib/dograh.js';
import { templateCatalogFor, templateOwned, templatePlanSlug } from '../lib/voice-templates.js';
import {
  agentAnswersNumber,
  agentByDigits,
  agentCoversUnanswered,
  answeringAgentsByNumber,
  dialledKeys,
} from '../lib/agent-numbers.js';
import { ensureAccountGreetings, generateLineGreetings, greetingView, readGreeting, saveLineGreeting } from '../lib/greetings.js';
import { assignMailbox, mailboxRow, mailboxViewFor, optOut, useTelnoAddress } from '../lib/mail-accounts.js';
import * as stalwart from '../lib/stalwart.js';
import { applyAfterChange } from '../telephony/index.js';
import { applyListened, removeSpoolMessage } from '../lib/voicemail-sync.js';
import { deleteMessage } from '../lib/sms.js';
import { mintAgentKey } from '../lib/agent-keys.js';
import { includedMessages, messageUsageByNumber, usageHistory, usageView } from '../lib/ai-number-usage.js';
import {
  allowanceForNumber,
  purchaseTopup,
  textTopup,
  topupMessagesByNumber,
  topupOffer,
  topupsForAccount,
} from '../lib/text-topups.js';
import { usageBanner } from '../lib/usage-alerts.js';

/**
 * A customer's own corner of the platform.
 *
 * Everything here answers for the signed-in account and nothing else: the lines
 * that carry its `account_id`, the numbers it holds, its subscription, and the
 * invoices addressed to its email. Staff routes are not reachable from a
 * customer session at all — the boundary is in plugins/auth.js, not here — so
 * this file only has to be correct about ownership, not about hiding things.
 */

// A stable customer-facing reference. The account id is the record's identity;
// this short form is what a person can read over the phone.
const accountNumberFor = (account) =>
  `ACCT-${String(account?.id || '')
    .replace(/^acc_/, '')
    .slice(0, 8)
    .toUpperCase()}`;

/** The line settings a customer may see described in their own activity. */
const LINE_CHANGE_FIELDS = { forward_to: true, voicemail: true, dnd: true, record_calls: true };

/**
 * Turn one audit row's detail into the sentence a customer reads.
 *
 * Only the line settings this view is about are ever described. An operator's
 * patch can carry a SIP secret, a number or an account, and none of those
 * belongs in a customer's activity list — or in their browser at all.
 */
function describeLineChange(detail) {
  let patch = null;
  try {
    patch = detail ? JSON.parse(detail) : null;
  } catch {
    patch = null;
  }
  if (!patch || typeof patch !== 'object') return [];
  const changes = [];
  for (const [field, value] of Object.entries(patch)) {
    if (!LINE_CHANGE_FIELDS[field]) continue;
    if (field === 'forward_to') {
      changes.push({ field, text: value ? `Forwarding set to ${value}` : 'Forwarding cleared' });
    } else {
      const label =
        field === 'dnd' ? 'Do not disturb' : field === 'record_calls' ? 'Recording' : 'Voicemail';
      changes.push({ field, text: `${label} ${Number(value) ? 'turned on' : 'turned off'}` });
    }
  }
  return changes;
}

/**
 * Every number behind a line: the primary first, then the extra DIDs it answers.
 * A line can be left without a primary and still own secondary numbers, so the
 * portal reads the same list the switch rings.
 */
const lineNumbers = (row) => [
  ...(row.e164
    ? [{ id: row.number_id, e164: row.e164, display: formatNumber(row.e164), primary: true }]
    : []),
  ...(row.extra_numbers || []).map((entry) => ({
    id: entry.id,
    e164: entry.e164,
    display: formatNumber(entry.e164),
    primary: false,
  })),
];

const lineView = (row) => {
  const numbers = lineNumbers(row);
  return {
    id: row.id,
    extension: row.extension,
    displayName: row.display_name,
    email: row.email,
    voicemail: !!row.voicemail,
    dnd: !!row.dnd,
    recordCalls: !!row.record_calls,
    scif: !!row.scif,
    forwardTo: row.forward_to,
    enabled: !!row.enabled,
    // A line billing switched off is not the same as one the customer turned off.
    suspendedByBilling: !!row.suspended_by_billing,
    number: numbers[0]?.display || '',
    e164: numbers[0]?.e164 || '',
    numbers,
    secretSet: !!row.secret,
    updatedAt: row.updated_at,
  };
};

const invoiceView = (row) => ({
  id: row.id,
  number: row.invoice_no,
  periodStart: row.period_start,
  periodEnd: row.period_end,
  amountCents: row.amount_cents,
  currency: row.currency,
  status: row.status,
  issuedAt: row.issued_at,
  dueAt: row.due_at,
  paidAt: row.paid_at,
  // The lines the amount is made of: "number rent, October" rather than one
  // unexplained total. A customer asking what they paid for gets an answer here.
  items: itemsFor(row.id),
  // Empty unless card payment is switched on and the invoice is payable.
  payUrl: payUrlForInvoice(row),
});

const formatMoney = (cents, currency = 'USD') =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format((Number(cents) || 0) / 100);

/** A vanity-number request, as the portal and the console both read it. */
const requestView = (row) => ({
  id: row.id,
  requested: row.requested,
  wanted: row.wanted,
  note: row.note,
  depositCents: Number(row.deposit_cents) || 0,
  currency: row.currency || 'USD',
  status: row.status,
  invoiceId: row.invoice_id || '',
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

export default async function meRoutes(app) {
  // The paid gate applies: an unpaid customer reaches /api/portal/status for the
  // reason and the plans, but not the customer area itself.
  app.addHook('preHandler', async (request) => {
    if (request.method === 'OPTIONS') return;
    await app.authenticate(request);
  });

  /**
   * The add-on gate, on the server.
   *
   * The portal hides the agent tools without the add-on, but a hidden tab is
   * not access control: these routes answer for the entitlement, so an unpaid
   * add-on cannot be used by calling the API directly.
   */
  const voiceAgentsEntitled = (account) =>
    (account.account_kind || 'staff') !== 'customer' ||
    (entitlementFor(account).features || []).includes('voice-agents');

  /**
   * Whether this account may add a number of its own.
   *
   * A number is a recurring charge, so it needs an account in good standing and
   * a live plan — the same line that decides whether the portal opens at all. A
   * suspended account is refused in its own words rather than in a code.
   */
  const requirePurchasable = (account) => {
    if (account.suspended_at) {
      throw forbidden('This account is suspended. Settle the balance, or contact support, before adding a number.');
    }
    if ((account.account_kind || 'staff') === 'customer' && !entitlementFor(account).active) {
      throw forbidden('A live plan is needed before adding a number.');
    }
  };
  // A person who buys numbers by mistake, or a script that found the endpoint,
  // should not be able to run up a carrier bill. Five is a small business.
  const MAX_NUMBERS_PER_ACCOUNT = 5;
  const retailPriceCents = () => Number(config.voipms.monthlyCostCents) || 0;

  const ownLines = (accountId) =>
    db_
      .all(
        `SELECT e.*, n.e164 FROM extensions e
           LEFT JOIN numbers n ON n.id = e.number_id
          WHERE e.account_id = ?
          ORDER BY CAST(e.extension AS INTEGER), e.extension`,
        [accountId]
      )
      .map((row) => ({ ...row, extra_numbers: secondaryNumbers(row.id) }));

  /** Everything the customer portal renders, in one request. */
  app.get('/me', async (request) => {
    const account = request.account;
    const entitlement = request.entitlement || entitlementFor(account);
    const subscription = subscriptionForAccount(account.id);
    // Addressed by email or, when the bill was written against the account,
    // by the account itself — an invoice with both still appears once.
    const invoices = db_.all(
      `SELECT * FROM invoices
        WHERE lower(email) = ? OR account_id = ?
        ORDER BY COALESCE(paid_at, issued_at, due_at, period_end) DESC
        LIMIT 24`,
      [String(account.email || '').toLowerCase(), account.id]
    );
    // A number belongs to the account that holds it, and to the account whose
    // line answers it. Reading both is what keeps the header and the registry
    // from disagreeing when a number was linked before ownership was synced.
    const numbers = db_.all(
      `SELECT DISTINCT n.* FROM numbers n
         LEFT JOIN extensions e ON e.number_id = n.id
         LEFT JOIN extension_numbers en ON en.number_id = n.id
         LEFT JOIN extensions e2 ON e2.id = en.extension_id
        WHERE n.account_id = ? OR e.account_id = ? OR e2.account_id = ?
        ORDER BY n.e164`,
      [account.id, account.id, account.id]
    );
    const lines = ownLines(account.id).map(lineView);
    const registeredE164 = lines.find((line) => line.e164)?.e164 || numbers.find((row) => row.e164)?.e164 || '';

    return {
      user: {
        id: account.id,
        email: account.email,
        name: account.name,
        // The account holder's reference and the line the registry knows,
        // shown in the portal header beside the email address.
        accountNumber: accountNumberFor(account),
        kind: account.account_kind || 'staff',
        suspended: !!account.suspended_at,
      },
      registeredNumber: registeredE164 ? formatNumber(registeredE164) : '',
      brand: publicBrand(),
      // Whether the customer has confirmed their details and answered the
      // directory question. The portal shows the step until this says it is done.
      profile: profileView(account),
      entitlement,
      plan: entitlement.plan || null,
      // The base subscription, not an add-on row: an add-on changes what the
      // line can do, not which plan the customer is on.
      subscription: entitlement.subscription || (subscription ? subscriptionView(subscription) : null),
      // Only the add-ons this plan does not already include: an offer for
      // capability the customer already pays for is not an offer.
      addonPlans: addonOffersFor(entitlement.features || []),
      // Pre-built voice agent templates: each is sold as its own add-on, and
      // owned says whether this account may turn it into an agent now.
      templates: templateCatalogFor(account, entitlement),
      subscribeUrl: config.subscribeUrl || '/subscribe',
      lines,
      // The customer's own mailbox: one address for every number they hold,
      // unless they opted out and named their personal address instead.
      mailbox: mailboxViewFor(account),
      numbers: numbers.map((row) => ({
        id: row.id,
        e164: row.e164,
        display: formatNumber(row.e164),
        carrier: row.carrier,
        lineType: row.line_type,
        status: row.status,
        // The line's rent is part of the invoice total rather than a price of
        // its own, so the portal shows when the bill covers it and never the
        // per-number figure.
        nextBillingAt: row.next_billing_at || null,
      })),
      invoices: invoices.map(invoiceView),
      // Extra texts bought this and previous months, with the invoice that
      // carries the charge: the customer's Billing tab can name what they paid
      // for instead of leaving them to scan a description.
      topups: topupsForAccount(account.id),
      payments: {
        // A boolean, never a key: the portal can say honestly whether an unpaid
        // invoice can be settled online right now.
        configured: stripeConfigured() && config.payments.enabled,
        currency: invoices[0]?.currency || 'USD',
      },
    };
  });

  /** The confirmation step, for a portal that wants to show it again. */
  app.get('/me/profile', async (request) => ({ profile: profileView(request.account) }));

  /**
   * The customer's own telephony summary: the lines, the carriers carrying
   * them, and where each number lands. Read-only on purpose — an operator owns
   * the switch, while the person paying for the line owns the answer to "what
   * have I got and where does it ring".
   */
  app.get('/me/telephony', async (request) => {
    const scope = ownedScope(request.account.id);
    const extensions = scope.lines.map((line) => {
      const numbers = lineNumbers(line);
      return {
        id: line.id,
        extension: line.extension,
        displayName: line.display_name,
        number: numbers[0]?.display || '',
        numbers,
        enabled: !!line.enabled,
        voicemail: !!line.voicemail,
        dnd: !!line.dnd,
        recordCalls: !!line.record_calls,
        forwardTo: line.forward_to || '',
      };
    });

    // One row per carrier, not per DID: this is connectivity, not a bill.
    // The customer sees the trunk's editable name, never the wholesale carrier
    // it registers with. Prefer an enabled trunk when a provider has several.
    const trunkNames = new Map();
    for (const trunk of db_.all('SELECT name, provider FROM trunks ORDER BY enabled DESC, name')) {
      const key = String(trunk.provider || '').trim().toLowerCase();
      if (key && !trunkNames.has(key)) trunkNames.set(key, trunk.name);
    }
    const carriers = new Map();
    for (const number of scope.numbers) {
      const key = String(number.provider || number.carrier || '').trim().toLowerCase();
      const name = trunkNames.get(key) || 'Telno';
      const entry = carriers.get(name) || { name, numbers: 0, regions: new Set(), status: number.status };
      entry.numbers += 1;
      if (number.region) entry.regions.add(number.region);
      carriers.set(name, entry);
    }

    const routing = scope.numbers.map((number) => {
      const line = scope.lines.find(
        (row) =>
          row.number_id === number.id ||
          (row.e164 && row.e164 === number.e164) ||
          (row.extra_numbers || []).some((entry) => entry.id === number.id)
      );
      let destination = number.fax_mode === 'fax' ? 'Fax machine' : 'Voicemail';
      if (line) {
        destination = line.dnd
          ? 'Do not disturb'
          : line.forward_to
            ? `Forward to ${line.forward_to}`
            : `Extension ${line.extension}`;
      } else if (number.fax_mode === 'auto') {
        destination = 'Voice, fax on T.38';
      }
      return {
        id: number.id,
        number: formatNumber(number.e164),
        extension: line?.extension || '',
        destination,
        faxMode: number.fax_mode,
        status: number.status,
      };
    });

    return {
      items: {
        extensions,
        trunks: [...carriers.values()].map((entry) => ({
          name: entry.name,
          numbers: entry.numbers,
          regions: [...entry.regions].join(', '),
          status: entry.status,
        })),
        routing,
      },
    };
  });

  /* ------------------------------------------------------------- activity -- */

  /**
   * The calls on this account's own numbers and lines.
   *
   * A customer sees the calls that touched their line: a call to their number,
   * from it, or handled at one of their extensions. The filter is built from
   * what ownership says, not from a query string, so no customer can widen it.
   */
  app.get('/me/calls', async (request) => {
    const scope = ownedScope(request.account.id);
    // Calls carry the extension and the two numbers, but no number_id: scoping
    // them by a row id would be a column that does not exist. The switch reports
    // the same number as E.164, national 10-digit, or a short channel form, so
    // both sides are compared by their digits.
    const filter = callScopeFilter(scope);
    if (!filter) return { items: [] };
    // `recorded=1` feeds My Telno's Recordings panel: the same rows, limited to
    // the ones that have audio to play.
    const recordedOnly = ['1', 'true', 'yes'].includes(String(request.query?.recorded || '').toLowerCase());
    const rows = db_.all(
      `SELECT * FROM calls WHERE (${filter.sql})${recordedOnly ? " AND COALESCE(recording, '') <> ''" : ''} ORDER BY started_at DESC LIMIT 100`,
      filter.params
    );
    // The same rule the dialplan is built from, so a call a voice agent took
    // says so here as well as in the console.
    const answering = answeringAgentsByNumber();
    return {
      items: rows.map((row) => ({
        agent: agentByDigits(answering, row.to_number),
        id: row.id,
        direction: row.direction,
        from: formatNumber(row.from_number),
        to: formatNumber(row.to_number),
        extension: row.extension,
        startedAt: row.started_at,
        duration: row.duration,
        billsec: row.billsec,
        disposition: row.disposition,
        hasRecording: !!row.recording,
        audioUrl: row.recording ? `/api/me/calls/${row.id}/audio` : '',
      })),
    };
  });

  /** Text messages on this account's numbers, incoming and outgoing. */
  app.get('/me/messages', async (request) => {
    const scope = ownedScope(request.account.id);
    const filter = scopeFilter(scope, { from: 'from_e164', to: 'to_e164' });
    if (!filter) return { items: [] };
    const rows = db_.all(
      `SELECT * FROM messages WHERE ${filter.sql} ORDER BY sent_at DESC LIMIT 100`,
      filter.params
    );
    return {
      items: rows.map((row) => ({
        id: row.id,
        channel: row.channel,
        direction: row.direction,
        from: formatNumber(row.from_e164),
        to: formatNumber(row.to_e164),
        body: row.body,
        status: row.status,
        sentAt: row.sent_at,
      })),
    };
  });

  /** Delete one of your own texts. A message belongs to the number on it. */
  app.delete('/me/messages/:id', async (request) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    const owns = row && messageBelongsTo(ownedScope(request.account.id), row);
    if (!owns) throw notFound('That message is not on your account');
    // The customer's delete goes through the same path as staff's: the carrier
    // copy is removed too, or the row stays so the deletion can be retried.
    return deleteMessage(row, { actor: request.account.email, ip: request.ip });
  });

  /** Voicemail left on this account's extensions and numbers. */
  app.get('/me/voicemail', async (request) => {
    const scope = ownedScope(request.account.id);
    const filter = scopeFilter(scope, { extension: true });
    if (!filter) return { items: [] };
    const rows = db_.all(
      `SELECT * FROM voicemails WHERE ${filter.sql} ORDER BY received_at DESC LIMIT 100`,
      filter.params
    );
    return { items: rows.map(myVoicemailView) };
  });

  /**
   * Mark one of your own voicemails heard, or new again.
   *
   * The portal could play a message but had no way to say it had been heard, so
   * the handset kept its waiting light until somebody dialled in. The flag and
   * the switch's mailbox move together: hearing it here is hearing it there.
   */
  app.patch('/me/voicemail/:id', async (request) => {
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row || !voicemailBelongsTo(ownedScope(request.account.id), row)) {
      throw notFound('That voicemail is not on your account');
    }
    const listened = request.body?.listened === undefined || v.bool(request.body.listened) ? 1 : 0;
    if (listened !== row.listened) {
      applyListened(row.id, listened === 1);
      logEvent({
        actor: request.account.email,
        action: 'voicemail.updated',
        subject: row.extension || row.id,
        detail: listened ? 'listened' : 'new',
        ip: request.ip,
      });
    }
    return { voicemail: myVoicemailView(db_.get('SELECT * FROM voicemails WHERE id = ?', [row.id])) };
  });

  /**
   * Delete one of your own voicemails.
   *
   * The switch's spool copy goes first, the way the operator's screen does it: a
   * row deleted while the file stayed would be found by the next sweep and put
   * straight back, so the message the customer deleted would return.
   */
  app.delete('/me/voicemail/:id', async (request) => {
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row || !voicemailBelongsTo(ownedScope(request.account.id), row)) {
      throw notFound('That voicemail is not on your account');
    }
    removeSpoolMessage(row.id);
    db_.run('DELETE FROM voicemails WHERE id = ?', [row.id]);
    logEvent({
      actor: request.account.email,
      action: 'voicemail.deleted',
      subject: row.extension || row.id,
      ip: request.ip,
    });
    return { ok: true };
  });

  /** Faxes sent to or from this account's numbers. */
  app.get('/me/fax', async (request) => {
    const scope = ownedScope(request.account.id);
    const filter = scopeFilter(scope, { from: 'from_e164', to: 'to_e164' });
    if (!filter) return { items: [] };
    const rows = db_.all(
      `SELECT * FROM faxes WHERE ${filter.sql} ORDER BY at DESC LIMIT 100`,
      filter.params
    );
    return { items: rows.map(customerFaxView) };
  });

  /**
   * Send a fax from the customer's own number.
   *
   * The document is either typed (a body becomes the page) or attached first
   * with PUT /me/fax/:id/attachment. It goes over the same switch trunk voice
   * uses — res_fax on Asterisk — so there is no per-page carrier charge.
   */
  app.post('/me/fax', async (request, reply) => {
    const account = request.account;
    const body = request.body || {};
    const scope = ownedScope(account.id);
    const to = resolveNumber(v.str(body.to, { name: 'to', max: 40 }), { source: 'platform' });
    // The sender is one of the account's own numbers. A fax that claims somebody
    // else's caller ID is not a thing this platform will transmit.
    const from = scope.e164.includes(to.e164) ? to.e164 : scope.e164[0] || '';
    if (!from) throw badRequest('No number on your account can send a fax yet');
    const id = newId('fax_');
    db_.run(
      `INSERT INTO faxes (id, direction, number_id, from_e164, to_e164, pages, status, subject, body, document)
       VALUES (?, 'outbound', ?, ?, ?, ?, 'queued', ?, ?, ?)`,
      [
        id,
        to.id,
        from,
        to.e164,
        v.integer(body.pages, { name: 'pages', min: 1, max: 500, required: false, fallback: 1 }),
        v.str(body.subject, { name: 'subject', max: 120, required: false }),
        v.str(body.body, { name: 'body', max: 4000, required: false }),
        v.str(body.document, { name: 'document', max: 120, required: false }),
      ]
    );
    logEvent({ actor: account.email, action: 'me.fax_queued', subject: to.e164, ip: request.ip });
    // A page that still has an attachment to upload queues the row first; the
    // send happens after the file is there, or nothing but text goes on the wire.
    if (body.queue) {
      reply.status(201);
      return { fax: customerFaxView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])) };
    }
    const sent = await sendFax(id, account.email);
    if (!sent.ok) {
      reply.status(sent.statusCode || 400);
      return { error: { code: 'fax_not_sent', message: sent.error }, fax: customerFaxView(db_.get('SELECT * FROM faxes WHERE id = ?', [id])) };
    }
    reply.status(201);
    return { fax: customerFaxView(sent.fax) };
  });

  /** Transmit a fax that was queued while its attachment was uploaded. */
  app.post('/me/fax/:id/send', async (request, reply) => {
    const row = ownedFax(request.account, request.params.id, 'outbound');
    const result = await sendFax(row.id, request.account.email);
    if (!result.ok) {
      reply.status(result.statusCode || 400);
      return { error: { code: 'fax_not_sent', message: result.error } };
    }
    return { fax: customerFaxView(result.fax) };
  });

  /** Attach the page(s) to a queued fax of your own. PDF and scans only. */
  app.put('/me/fax/:id/attachment', async (request) => {
    const row = ownedFax(request.account, request.params.id, 'outbound');
    if (row.status !== 'queued') throw badRequest('This fax has already been handed to the switch');
    const buffer = request.body;
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw badRequest('Send the file as the request body');
    const extension = EXT_FOR_TYPE[String(request.headers['content-type'] || '').split(';')[0].trim()];
    if (!['pdf', 'png', 'jpg', 'tif'].includes(extension)) throw badRequest('Attach a PDF or a scanned image');
    const name = mediaName('fax', extension);
    saveMedia(name, buffer);
    db_.run('UPDATE faxes SET attachment = ?, attachment_name = ? WHERE id = ?', [name, `fax.${extension}`, row.id]);
    logEvent({ actor: request.account.email, action: 'me.fax_attachment', subject: row.id, ip: request.ip });
    return { fax: customerFaxView(db_.get('SELECT * FROM faxes WHERE id = ?', [row.id])) };
  });

  app.get('/me/fax/:id/attachment', async (request, reply) => {
    const row = ownedFax(request.account, request.params.id);
    return streamMedia(reply, row.attachment);
  });

  /** Audio for one of your own calls, and for one of your own voicemails. */
  app.get('/me/calls/:id/audio', async (request, reply) => {
    const scope = ownedScope(request.account.id);
    const row = db_.get('SELECT * FROM calls WHERE id = ?', [request.params.id]);
    if (!row || !callBelongsTo(scope, row)) throw notFound('That call is not on your account');
    return streamMedia(reply, row.recording);
  });

  app.get('/me/voicemail/:id/audio', async (request, reply) => {
    const scope = ownedScope(request.account.id);
    const row = db_.get('SELECT * FROM voicemails WHERE id = ?', [request.params.id]);
    if (!row || !voicemailBelongsTo(scope, row)) throw notFound('That voicemail is not on your account');
    return streamMedia(reply, row.recording);
  });

  /** The pre-built templates this account can buy or already owns. */
  app.get('/me/templates', async (request) => {
    const entitlement = request.entitlement || entitlementFor(request.account);
    return { items: templateCatalogFor(request.account, entitlement) };
  });

  /**
   * Buy one template from My Telno as a monthly add-on.
   *
   * The checkout starts against the signed-in account — no second login, no
   * public signup form. The webhook still grants the feature; this route only
   * opens the page.
   */
  app.post('/me/templates/:id/purchase', async (request) => {
    const account = request.account;
    const row = db_.get('SELECT * FROM voice_templates WHERE id = ? OR slug = ?', [
      request.params.id,
      request.params.id,
    ]);
    if (!row || !row.active) throw notFound('That voice agent template is not on sale');
    const plan = db_.get('SELECT * FROM plans WHERE slug = ?', [templatePlanSlug(row.slug)]);
    if (!plan || !plan.active) throw notFound('That voice agent template is not on sale');
    const entitlement = request.entitlement || entitlementFor(account);
    if (templateOwned(account, entitlement, row)) {
      return { owned: true, alreadyOwned: true, checkoutUrl: '' };
    }
    const live = db_.get(
      "SELECT id FROM subscriptions WHERE account_id = ? AND plan_id = ? AND status IN ('active', 'trialing')",
      [account.id, plan.id]
    );
    if (live) return { owned: true, alreadyOwned: true, checkoutUrl: '' };
    if (!stripeConfigured() || !config.payments.enabled) {
      throw badRequest(
        'Card payment is not switched on for this deployment yet. Ask the operator to add the Stripe key in Settings, then try again.'
      );
    }
    const origin = String(request.body?.origin || request.headers.origin || config.subscribeUrl || config.publicUrl).replace(
      /\/+$/,
      ''
    );
    const started = await startSubscription({ account, plan, origin });
    if (!started.ok) throw badRequest(`Stripe would not open a checkout page: ${started.error}`);
    logEvent({
      actor: account.email,
      action: 'me.template_checkout_started',
      subject: row.name,
      detail: `${plan.name} · ${plan.price_cents}c/${plan.interval}`,
      ip: request.ip,
    });
    return { checkoutUrl: started.url, subscriptionId: started.subscriptionId, owned: false };
  });

  /**
   * Turn a purchased template into an ordinary draft voice agent on this
   * account, and push it to Dograh when Dograh is connected.
   */
  app.post('/me/templates/:id/use', async (request, reply) => {
    const account = request.account;
    const row = db_.get('SELECT * FROM voice_templates WHERE id = ? OR slug = ?', [
      request.params.id,
      request.params.id,
    ]);
    if (!row || !row.active) throw notFound('That voice agent template is not on sale');
    const entitlement = request.entitlement || entitlementFor(account);
    if (!templateOwned(account, entitlement, row)) {
      throw forbidden('Buy this template first. It is an add-on to your plan.');
    }
    const scope = ownedScope(account.id);
    const body = request.body || {};
    let numberId = null;
    if (body.numberId) {
      numberId = String(body.numberId);
      if (!scope.numberIds.includes(numberId)) throw badRequest('Choose one of your own numbers');
    }
    const baseName = String(body.name || row.name).trim().slice(0, 70) || row.name;
    let name = baseName;
    for (let n = 2; db_.get('SELECT id FROM voice_agents WHERE name = ?', [name]); n += 1) {
      name = `${baseName.slice(0, 72)} ${n}`;
    }
    const id = newId('vag_');
    db_.run(
      `INSERT INTO voice_agents
         (id, name, voice, language, model, greeting, prompt, number_id, account_id, template_id, status,
          record_inbound, record_outbound, answer_unanswered)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?)`,
      [
        id,
        name,
        row.voice || 'aria',
        row.language || 'en-US',
        row.model || 'telno-voice-1',
        row.greeting || '',
        row.prompt || '',
        numberId,
        account.id,
        row.id,
        row.record_inbound ? 1 : 0,
        row.record_outbound ? 1 : 0,
        row.answer_unanswered ? 1 : 0,
      ]
    );
    let workflow = null;
    let workflowError = '';
    if (dograhConnection().configured) {
      try {
        const created = db_.get('SELECT * FROM voice_agents WHERE id = ?', [id]);
        const number = numberId ? db_.get('SELECT * FROM numbers WHERE id = ?', [numberId]) : null;
        workflow = await syncVoiceAgent(created, number);
        db_.run(
          "UPDATE voice_agents SET dograh_workflow_id = ?, dograh_status = 'synced', dograh_error = '', synced_at = ?, updated_at = ? WHERE id = ?",
          [workflow.workflowId, now(), now(), id]
        );
      } catch (err) {
        workflowError = err.message;
        db_.run(
          "UPDATE voice_agents SET dograh_status = 'error', dograh_error = ?, updated_at = ? WHERE id = ?",
          [String(err.message || 'sync failed').slice(0, 600), now(), id]
        );
      }
    }
    logEvent({
      actor: account.email,
      action: 'me.template_agent_created',
      subject: name,
      detail: `template ${row.slug}${numberId ? ` on number ${numberId}` : ''}`,
      ip: request.ip,
    });
    reply.status(201);
    return {
      agent: agentView(db_.get('SELECT * FROM voice_agents WHERE id = ?', [id]), scope),
      workflow,
      workflowError,
      templates: templateCatalogFor(account, entitlement),
    };
  });

  /** The voice agents answering this account's numbers or bought via template. */
  app.get('/me/agents', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      throw forbidden('Voice agents are an add-on. Add it to your plan to manage an agent.');
    }
    const scope = ownedScope(request.account.id);
    const clauses = ['account_id = ?'];
    const params = [request.account.id];
    if (scope.numberIds.length) {
      clauses.push(inList('number_id', scope.numberIds));
      params.push(...scope.numberIds);
    }
    const rows = db_.all(`SELECT * FROM voice_agents WHERE ${clauses.join(' OR ')} ORDER BY name`, params);
    return { items: rows.map((row) => agentView(row, scope)) };
  });

  /**
   * Self-service on an agent of your own: what it says when it picks up, and
   * whether it picks up at all. The prompt, the model and the number stay with
   * an operator — those are what the agent *is*, not how the customer runs it.
   */
  app.patch('/me/agents/:id', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      throw forbidden('Voice agents are an add-on. Add it to your plan to manage an agent.');
    }
    const scope = ownedScope(request.account.id);
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.id]);
    const ownsRow =
      row && (row.account_id === request.account.id || (row.number_id && scope.numberIds.includes(row.number_id)));
    if (!ownsRow) throw notFound('That agent is not on your account');
    const body = request.body || {};
    const patch = {};
    if (body.greeting !== undefined) patch.greeting = v.str(body.greeting, { name: 'greeting', max: 600, required: false });
    if (body.status !== undefined) patch.status = v.oneOf(body.status, ['active', 'paused'], 'status');
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
    db_.run(`UPDATE voice_agents SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor: request.account.email, action: 'me.agent_updated', subject: row.name, detail: JSON.stringify(patch), ip: request.ip });
    return { agent: agentView(db_.get('SELECT * FROM voice_agents WHERE id = ?', [row.id]), scope) };
  });

  /**
   * The AI Numbers on this account: the lines an agent answers, and the key its
   * client uses.
   *
   * The line and the texts are the customer's. The key is issued here, because
   * connecting an agent is what the subscription is for — an operator should
   * not have to relay a secret over the phone. Only the hint comes back on a
   * read; the key itself is in the answer that issued it and nowhere else.
   */
  app.get('/me/ai-numbers', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      return { enabled: false, items: [], mcp: null };
    }
    const mcp = {
      command: 'node',
      args: ['/app/mcp/ai-numbers.js'],
      baseUrl: String(config.publicUrl || '').replace(/\/+$/, ''),
    };
    const allowance = includedMessages(db_.get("SELECT * FROM plans WHERE slug = 'ai-numbers'"));
    const scope = ownedScope(request.account.id);
    if (!scope.numberIds.length) {
      return { enabled: true, items: [], mcp, allowance, history: usageHistory([]), topup: topupOffer() };
    }
    const rows = db_.all(
      `SELECT a.id, a.name, a.status, a.agent_key_hint,
              n.id AS number_id, n.e164, n.region,
              (SELECT COUNT(*) FROM messages m WHERE m.number_id = n.id) AS texts,
              (SELECT MAX(m.sent_at) FROM messages m WHERE m.number_id = n.id) AS last_text_at
         FROM voice_agents a
         JOIN numbers n ON n.id = a.number_id
        WHERE ${inList('a.number_id', scope.numberIds)}
        ORDER BY n.e164`,
      scope.numberIds
    );
    // The customer sees the same meter the console does, on the lines they
    // hold: a text allowance that only an operator can read is not an allowance.
    const numberIds = rows.map((row) => row.number_id);
    const usage = messageUsageByNumber(numberIds);
    // Texts bought for this month are part of the allowance on that line, so
    // the meter and the banners below read what the customer actually holds.
    const topups = topupMessagesByNumber(numberIds);
    // The months behind the meter, for the same lines — the customer's own
    // history, read from the same rows as their current count.
    const history = usageHistory(numberIds);
    return {
      enabled: true,
      mcp,
      allowance,
      history,
      topup: topupOffer(),
      items: rows.map((row) => {
        const lineAllowance = allowance + (topups.get(row.number_id) || 0);
        const view = usageView(usage.get(row.number_id), lineAllowance);
        return {
          agentId: row.id,
          agent: row.name,
          status: row.status,
          e164: row.e164,
          number: formatNumber(row.e164),
          region: row.region || '',
          texts: row.texts || 0,
          lastTextAt: row.last_text_at || null,
          keyHint: row.agent_key_hint || '',
          usage: view,
          banner: usageBanner(view),
        };
      }),
    };
  });

  /** A new key for one of this account's AI Numbers; the old one stops working. */
  app.post('/me/ai-numbers/:agentId/key', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      throw forbidden('Voice agents are an add-on. Add it to your plan to manage an agent.');
    }
    const scope = ownedScope(request.account.id);
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.agentId]);
    if (!row || !scope.numberIds.includes(row.number_id)) throw notFound('That AI Number is not on your account');
    const minted = mintAgentKey();
    db_.run('UPDATE voice_agents SET agent_key_hash = ?, agent_key_hint = ?, updated_at = ? WHERE id = ?', [
      minted.hash,
      minted.hint,
      now(),
      row.id,
    ]);
    logEvent({
      actor: request.account.email,
      action: 'me.ai_number_key_issued',
      subject: row.name,
      detail: `new key ending ${minted.hint}`,
      ip: request.ip,
    });
    return { agentId: row.id, key: minted.key, hint: minted.hint };
  });

  /**
   * Buy extra texts for one AI Number, for the rest of the month.
   *
   * The bundle is a month's worth of texts at a monthly price, so the charge is
   * the rest of this month's share and the allowance resets on the 1st like the
   * plan's own. The line is billed on the account's normal invoice: one bill is
   * the point, and the customer can see what the extra texts cost.
   */
  app.post('/me/ai-numbers/:agentId/allowance', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      throw forbidden('Voice agents are an add-on. Add it to your plan to manage an agent.');
    }
    const scope = ownedScope(request.account.id);
    const row = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.agentId]);
    if (!row || !scope.numberIds.includes(row.number_id)) throw notFound('That AI Number is not on your account');
    const number = db_.get('SELECT * FROM numbers WHERE id = ?', [row.number_id]);
    if (!number) throw notFound('That line has no number on file');

    const result = purchaseTopup({
      account: request.account,
      number,
      actor: request.account.email,
    });
    const bundle = textTopup();
    logEvent({
      actor: request.account.email,
      action: 'me.ai_number_allowance_bought',
      subject: number.e164,
      detail: `+${bundle.messages} texts for ${result.period} at ${result.priceCents}c (invoice ${result.invoiceNo}, ${result.invoicePeriod})`,
      ip: request.ip,
    });

    const base = includedMessages(db_.get("SELECT * FROM plans WHERE slug = 'ai-numbers'"));
    return {
      ...result,
      allowance: allowanceForNumber(number.id, base),
    };
  });

  /**
   * The tools the agent answering this account may call.
   *
   * Gated on the voice-agents entitlement, in the same way — and by the same
   * function — as the agent routes: an add-on that is not paid for gets no tool
   * list, and the portal renders the shop window instead. A truly empty answer
   * (not subscribed) is a 200 with `enabled: false`, because it is a state the
   * page has to draw, not an error it has to report.
   */
  app.get('/me/voice-tools', async (request) => {
    if (!voiceAgentsEntitled(request.account)) {
      return { enabled: false, reason: 'voice_agents_not_in_plan', items: [] };
    }
    const connection = dograhConnection();
    if (!connection.configured) return { enabled: true, configured: false, items: [], error: '' };
    try {
      return { enabled: true, configured: true, items: await listTools(connection), error: '' };
    } catch (err) {
      return { enabled: true, configured: true, items: [], error: err.message };
    }
  });

  /**
   * Numbers available to buy, for the customer's own account.
   *
   * Only a candidate list: nothing is reserved by searching, and a number can be
   * taken between the search and the order. The carrier's refusal is reported as
   * it comes, because "that number went while you were deciding" is a real
   * answer and better than a generic failure.
   */
  app.get('/me/numbers/available', async (request) => {
    requirePurchasable(request.account);
    const areaCode = String(v.str(request.query?.areaCode, { name: 'areaCode', max: 3, required: false }) || '')
      .replace(/\D/g, '')
      .slice(0, 3);
    const prefix = String(v.str(request.query?.prefix, { name: 'prefix', max: 3, required: false }) || '')
      .replace(/\D/g, '')
      .slice(0, 3);
    if (!areaCode) throw badRequest('Choose an area code first — three digits, such as 413.');
    if (!/^\d{3}$/.test(areaCode)) throw badRequest('An area code is three digits, such as 413.');
    if (prefix && !/^\d{3}$/.test(prefix)) throw badRequest('A prefix is three digits, such as 555.');

    // The prefix is a preference, not a promise. A customer who asks for
    // 413-555 is shown five numbers in that prefix; if the carrier has none, the
    // closest match is five numbers in the same area code, said plainly rather
    // than an empty table.
    const wanted = `${areaCode}${prefix}`;
    let result = await voipms.searchNumbers({
      country: 'US',
      query: wanted,
      searchType: 'starts',
      limit: config.voipms.numberChoices,
    });
    let matched = 'prefix';
    if (!result.items.length && prefix) {
      result = await voipms.searchNumbers({
        country: 'US',
        query: areaCode,
        searchType: 'starts',
        limit: config.voipms.numberChoices,
      });
      matched = 'areaCode';
    }
    if (!result.items.length) matched = 'none';
    return {
      ...result,
      areaCode,
      prefix,
      matched,
    };
  });

  /**
   * A vanity number, asked for rather than bought.
   *
   * A word or a pattern cannot be searched for by a form: the carrier has to
   * look, and may come back with nothing. So the request is recorded, a deposit
   * is billed on this month's invoice, and the number is bought by an operator
   * when the carrier finds it. The deposit is a line on the bill rather than a
   * card charge, so it follows the same rule as rent — nothing is taken from a
   * card without an invoice to show for it.
   */
  app.post('/me/numbers/vanity', async (request, reply) => {
    const account = request.account;
    requirePurchasable(account);
    const body = request.body || {};
    const requested = v.str(body.requested, { name: 'requested', min: 3, max: 30 });
    const note = v.str(body.note, { name: 'note', max: 500, required: false }) || '';
    // What the carrier searches for: the letters and digits somebody typed,
    // without the punctuation a telephone number is written with.
    const wanted = requested.replace(/[^0-9A-Za-z]/g, '').toUpperCase().slice(0, 15);
    if (wanted.length < 3) throw badRequest('A vanity number needs at least three letters or digits');
    if (!/[A-Z]/.test(wanted) && !/^\d{7,15}$/.test(wanted)) {
      throw badRequest('Write a word (such as COOL) or a full number (such as 4135550199)');
    }

    const open = db_.get(
      "SELECT id FROM number_requests WHERE account_id = ? AND wanted = ? AND status IN ('requested', 'matched')",
      [account.id, wanted]
    );
    if (open) throw conflict(`A request for ${requested} is already open — support has it.`);

    const deposit = Number(config.voipms.vanityDepositCents) || 0;
    const { invoice } = invoiceForMonth(account.id);
    if (deposit) {
      addItem(invoice.id, {
        kind: 'charge',
        description: `Vanity number deposit — ${requested}`.slice(0, 200),
        amountCents: deposit,
        period: monthPeriod(),
      });
      recalcInvoice(invoice.id);
    }

    const id = newId('nvr_');
    db_.run(
      `INSERT INTO number_requests (id, account_id, requested, wanted, note, deposit_cents, currency, invoice_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, account.id, requested.slice(0, 60), wanted, note, deposit, config.voipms.currency, invoice.id]
    );
    logEvent({
      actor: account.email,
      action: 'me.vanity_requested',
      subject: wanted,
      detail: JSON.stringify({ deposit, invoice: invoice.invoice_no }),
      ip: request.ip,
    });
    reply.status(201);
    return {
      request: requestView(db_.get('SELECT * FROM number_requests WHERE id = ?', [id])),
      deposit: { cents: deposit, currency: config.voipms.currency, invoice: invoice.invoice_no },
      message: deposit
        ? `Requested. A ${formatMoney(deposit, config.voipms.currency)} deposit is on invoice ${invoice.invoice_no}.`
        : 'Requested. Support will look for it.',
    };
  });

  /** The vanity requests this account has made, newest first. */
  app.get('/me/numbers/vanity', async (request) => ({
    items: db_
      .all('SELECT * FROM number_requests WHERE account_id = ? ORDER BY created_at DESC LIMIT 20', [request.account.id])
      .map(requestView),
    depositCents: Number(config.voipms.vanityDepositCents) || 0,
    currency: config.voipms.currency,
  }));

  /**
   * Buy one number for this account.
   *
   * The same three records the operator's purchase writes: the number row (with
   * its rent and the account that holds it), the month's rent charge, and the
   * line the number answers — which is what gives a customer a second extension
   * rather than a second DID ringing the first one. The carrier is ordered
   * before any of that, so a refusal leaves nothing half-written here.
   */
  app.post('/me/numbers', async (request, reply) => {
    const account = request.account;
    requirePurchasable(account);

    const held = db_.get('SELECT COUNT(*) AS n FROM numbers WHERE account_id = ?', [account.id])?.n || 0;
    if (held >= MAX_NUMBERS_PER_ACCOUNT) {
      throw forbidden(
        `This account already holds ${held} numbers. Contact support if you need more than ${MAX_NUMBERS_PER_ACCOUNT}.`
      );
    }

    const raw = v.str(request.body?.e164, { name: 'e164', max: 40 });
    const parsed = normalizeNumber(raw);
    if (!parsed.ok) throw badRequest(`That is not a usable number (${parsed.reason})`);
    if (db_.get('SELECT id FROM numbers WHERE e164 = ?', [parsed.e164])) {
      throw conflict(`${formatNumber(parsed.e164)} is already on this platform`);
    }

    // The carrier is the authority on whether the number is free, so it is
    // ordered before a registry row exists. A refusal then leaves nothing to
    // clean up here — a half-bought number is worse than a failed one.
    voipms.assertConfigured();
    await voipms.orderNumber(parsed.e164, { note: account.email || '' });
    const number = resolveNumber(parsed.e164, {
      source: 'voipms',
      status: 'active',
      carrier: 'voip.ms',
      lineType: 'voip',
      visibility: 'unlisted',
    });

    let info = null;
    try {
      info = await voipms.numberInfo(number.e164);
    } catch {
      info = null;
    }

    const stamp = now();
    const cost = retailPriceCents();
    const nextBilling =
      parseBillingDate(info?.nextBillingAt) || `${nextPeriod()}-01T00:00:00.000Z`;
    db_.run(
      `UPDATE numbers
          SET provider = 'voipms', provider_ref = ?, status = 'active',
              monthly_cost_cents = ?, cost_currency = ?, rented_at = ?, next_billing_at = ?,
              account_id = ?, carrier = 'voip.ms', region = COALESCE(NULLIF(region, ''), ?), updated_at = ?
        WHERE id = ?`,
      [
        voipms.providerDid(number.e164),
        cost,
        config.voipms.currency,
        stamp,
        nextBilling,
        account.id,
        info?.description || '',
        stamp,
        number.id,
      ]
    );

    const row = db_.get('SELECT * FROM numbers WHERE id = ?', [number.id]);
    recordRentalCharge(row, { period: monthPeriod() });
    syncNumberToListing(row.id);
    const line = lineForNewNumber({
      accountId: account.id,
      email: account.email || '',
      numberId: row.id,
    });
    // The mailbox is named after the first number and aliased for the rest, so
    // a second number has to reach it too.
    await syncMailboxNumbers(account.id).catch(() => null);
    const applied = await applyAfterChange(request).catch(() => null);

    logEvent({
      actor: account.email,
      action: 'me.number_bought',
      subject: row.e164,
      detail: JSON.stringify({ cost, extension: line?.extension || '' }),
      ip: request.ip,
    });
    reply.status(201);
    return {
      number: {
        id: row.id,
        e164: row.e164,
        display: formatNumber(row.e164),
        nextBillingAt: row.next_billing_at,
      },
      line: line ? { id: line.id, extension: line.extension } : null,
      applied: applied || null,
      message: line
        ? `${formatNumber(row.e164)} is live on extension ${line.extension}. Rent is on the next bill.`
        : `${formatNumber(row.e164)} is live. Rent is on the next bill.`,
    };
  });

  /**
   * Confirm who you are and answer the directory question.
   *
   * Required on the first visit: a paying customer's number should not appear in
   * a worldwide phonebook because a form defaulted to yes, and it should not be
   * missing because nobody asked. The answer is also what later numbers inherit.
   */
  app.post('/me/profile', async (request) => {
    const body = request.body || {};
    if (body.directoryOptIn === undefined) {
      throw badRequest('Say whether your number may be listed in the public directory');
    }
    const before = profileView(request.account);
    const result = saveProfile(request.account, body);
    // The default greeting names the person or business on the line, so a new
    // name has to be spoken. Custom text and uploaded recordings stay as they
    // are; only the platform's own sentence is re-recorded.
    if (body.name !== undefined || body.company !== undefined) {
      await ensureAccountGreetings(request.account.id, { refreshDefaults: true }).catch(() => []);
    }
    logEvent({
      actor: request.account.email,
      action: 'me.profile_confirmed',
      subject: request.account.id,
      detail: `directory ${result.profile.directoryOptIn ? 'opt-in' : 'opt-out'}; ${result.applied.listed} listed, ${result.applied.hidden} hidden`,
      ip: request.ip,
    });
    return {
      ...result,
      // What changed, in the customer's words rather than a row count.
      changed: {
        firstConfirmation: !before.confirmed,
        optedIn: result.profile.directoryOptIn,
      },
    };
  });

  /**
   * Self-service on your own line: what to call it, where it rings, whether it
   * takes voicemail. Anything that changes the switch — the extension number,
   * the SIP secret, the endpoint — stays with an operator.
   */
  app.patch('/me/line/:id', async (request) => {
    const account = request.account;
    const row = db_.get('SELECT * FROM extensions WHERE id = ?', [request.params.id]);
    if (!row || row.account_id !== account.id) throw notFound('That line is not on your account');

    const body = request.body || {};
    const patch = {};
    if (body.displayName !== undefined) patch.display_name = v.str(body.displayName, { name: 'displayName', max: 80 });
    if (body.voicemail !== undefined) patch.voicemail = v.bool(body.voicemail) ? 1 : 0;
    if (body.dnd !== undefined) patch.dnd = v.bool(body.dnd) ? 1 : 0;
    if (body.recordCalls !== undefined) {
      const on = v.bool(body.recordCalls);
      patch.record_calls = on ? 1 : 0;
      // A SCIF line never records at the switch. Turning recording on also
      // disarms SCIF so the switch really records, and the response says so.
      if (on && row.scif) patch.scif = 0;
    }
    if (body.forwardTo !== undefined) {
      // An extension or any dialable number; the dialplan stores it as digits.
      patch.forward_to = normalizeForwardTarget(body.forwardTo, row.extension);
    }
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');

    const sets = Object.keys(patch).map((column) => `${column} = ?`).join(', ');
    db_.run(`UPDATE extensions SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    if (patch.display_name !== undefined || (patch.voicemail === 1 && !row.voicemail)) {
      await generateLineGreetings(row.id, { refreshDefaults: true }).catch(() => null);
    }
    logEvent({
      actor: account.email,
      action: 'me.line_updated',
      subject: row.extension,
      detail: JSON.stringify(patch),
      ip: request.ip,
    });
    // Forwarding, voicemail, DND and recording are all read by the generated
    // dialplan, so a saved change has to reach the switch now: without this the
    // portal says the call forwards while the switch keeps ringing the old
    // destination.
    const applied = await applyAfterChange(request);
    const fresh = db_.get(
      `SELECT e.*, n.e164 FROM extensions e LEFT JOIN numbers n ON n.id = e.number_id WHERE e.id = ?`,
      [row.id]
    );
    return {
      line: lineView({ ...fresh, extra_numbers: secondaryNumbers(row.id) }),
      applied: applied || null,
      scifDisabled: patch.scif === 0 && !!row.scif,
    };
  });

  /* -------------------------------------------------------------- mailbox -- */

  /** A live mailbox, or the reason a mail client cannot use one yet. */
  const mailboxOnServer = (account) => {
    const row = mailboxRow(account.id);
    if (!row || row.mode !== 'telno' || !row.provider_id) {
      throw badRequest('This account has no Telno mailbox on the mail server yet');
    }
    return row;
  };

  const clientSettings = (row) => ({ ...stalwart.mailClientSettings(), address: row.address });

  /**
   * App passwords for the customer's own mail apps.
   *
   * The mailbox signs in through the identity provider, which most IMAP and
   * SMTP clients cannot do. An app password is the credential those clients
   * understand; the server keeps only its hash, so the secret is returned once. 
   */
  app.get('/me/mailbox/app-passwords', async (request) => {
    const row = mailboxOnServer(request.account);
    return {
      items: await stalwart.listAppPasswords(row.provider_id),
      settings: clientSettings(row),
    };
  });

  app.post('/me/mailbox/app-passwords', async (request) => {
    const row = mailboxOnServer(request.account);
    const description = v.str(request.body?.description, { name: 'description', min: 2, max: 80 });
    const created = await stalwart.createAppPassword(row.provider_id, description);
    logEvent({
      actor: request.account.email,
      action: 'me.mail_app_password_created',
      subject: row.address,
      detail: description,
      ip: request.ip,
    });
    return { appPassword: created, settings: clientSettings(row) };
  });

  app.delete('/me/mailbox/app-passwords/:id', async (request) => {
    const row = mailboxOnServer(request.account);
    await stalwart.removeAppPassword(row.provider_id, request.params.id);
    logEvent({
      actor: request.account.email,
      action: 'me.mail_app_password_revoked',
      subject: row.address,
      detail: request.params.id,
      ip: request.ip,
    });
    return { ok: true };
  });

  /** The address, its aliases, and whether the mail server has it yet. */
  app.get('/me/mailbox', async (request) => ({ mailbox: mailboxViewFor(request.account) }));

  /**
   * Ask for the Telno mailbox now, whether the account never had one or opted
   * out earlier and changed its mind. One number is required, because the
   * address is the number.
   */
  app.post('/me/mailbox', async (request) => {
    const mailbox = await assignMailbox(request.account, {
      localPart: v.str(request.body?.localPart, { name: 'localPart', max: 15, required: false }),
    });
    logEvent({
      actor: request.account.email,
      action: 'me.mailbox_assigned',
      subject: mailbox.address,
      detail: JSON.stringify({ status: mailbox.status }),
      ip: request.ip,
    });
    return { mailbox };
  });

  /**
   * Opt out to a personal address, or come back to the Telno one. The mailbox is
   * never deleted: a customer who returns finds their address and their mail.
   */
  app.patch('/me/mailbox', async (request) => {
    const body = request.body || {};
    const mode = v.oneOf(body.mode, ['telno', 'personal'], 'mode');
    const mailbox =
      mode === 'personal'
        ? await optOut(request.account, v.email(body.personalEmail, { name: 'personalEmail' }))
        : await useTelnoAddress(request.account);
    logEvent({
      actor: request.account.email,
      action: 'me.mailbox_mode',
      subject: mode,
      detail: mailbox.personalEmail || mailbox.address,
      ip: request.ip,
    });
    return { mailbox };
  });

  /* ------------------------------------------------------------- greetings -- */

  const ownLine = (account, id) => {
    const row = db_.get(
      `SELECT e.*, n.e164 FROM extensions e LEFT JOIN numbers n ON n.id = e.number_id WHERE e.id = ?`,
      [id]
    );
    if (!row || row.account_id !== account.id) throw notFound('That line is not on your account');
    return row;
  };

  app.get('/me/line/:id/greeting', async (request) => {
    const row = ownLine(request.account, request.params.id);
    return { greeting: greetingView(row, request.account) };
  });

  /**
   * The greeting is spoken from what the customer types. An empty field means
   * the default sentence about their own line, never silence.
   */
  app.put('/me/line/:id/greeting', async (request) => {
    const row = ownLine(request.account, request.params.id);
    if (!row.voicemail) throw badRequest('This line has no voicemail box to greet a caller from');
    const body = request.body || {};
    const greeting = await saveLineGreeting(row.id, {
      unavailable: v.str(body.unavailable, { name: 'unavailable', max: 600, required: false }),
      busy: v.str(body.busy, { name: 'busy', max: 600, required: false }),
      voice: v.str(body.voice, { name: 'voice', max: 60, required: false }),
    });
    logEvent({
      actor: request.account.email,
      action: 'me.greeting_updated',
      subject: row.extension,
      ip: request.ip,
    });
    return { greeting };
  });

  /** Hear the greeting exactly as the switch will play it. */
  app.get('/me/line/:id/greeting/audio', async (request, reply) => {
    const row = ownLine(request.account, request.params.id);
    const kind = request.query?.kind === 'busy' ? 'busy' : 'unavail';
    const audio = readGreeting(row.extension, kind);
    if (!audio) throw notFound('This line has no recorded greeting yet');
    reply.type('audio/wav');
    return audio;
  });

  /**
   * What changed on the customer's own lines, in the customer's words.
   *
   * The audit trail is the record; this is the part of it a subscriber is
   * entitled to see about their own line, so forwarding, voicemail and
   * do-not-disturb changes are described and nothing else is. Both edits from
   * this portal and edits an operator made in the console are shown, because a
   * line that changed without the customer touching it is exactly what they need
   * to be able to see.
   */
  app.get('/me/activity', async (request) => {
    const account = request.account;
    const extensions = db_
      .all('SELECT extension FROM extensions WHERE account_id = ?', [account.id])
      .map((row) => String(row.extension));
    if (!extensions.length) return { items: [] };
    const rows = db_.all(
      `SELECT id, at, actor, subject, detail FROM events
        WHERE action IN ('me.line_updated', 'telephony.extension_updated')
          AND subject IN (${extensions.map(() => '?').join(', ')})
        ORDER BY at DESC, id DESC
        LIMIT 50`,
      extensions
    );
    const items = [];
    for (const row of rows) {
      for (const change of describeLineChange(row.detail)) {
        items.push({
          id: `${row.id}-${change.field}`,
          at: row.at,
          extension: row.subject,
          field: change.field,
          text: change.text,
          actor:
            String(row.actor).toLowerCase() === String(account.email).toLowerCase() ? 'you' : 'support',
        });
      }
    }
    return { items: items.slice(0, 30) };
  });

  /** The catalog, for a customer who wants to move up or down a plan. */
  app.get('/me/plans', async () => ({ plans: entitlementPlans() }));
}

/** The plans the portal may show: the ones on sale, without the add-on flags. */
function entitlementPlans() {
  const rows = db_.all(
    "SELECT * FROM plans WHERE active = 1 AND COALESCE(internal, 0) = 0 ORDER BY audience, sort_order, price_cents"
  );
  return rows.map((row) => planView(row, []));
}

/* ----------------------------------------------------------- ownership -- */

const inList = (column, values) => `${column} IN (${values.map(() => '?').join(', ')})`;

/**
 * Everything one account owns: its lines, the numbers behind them, and the
 * E.164 addresses those numbers answer on. Every query below starts here, so
 * "my calls" cannot become "every call" by leaving a filter out.
 */
function ownedScope(accountId) {
  const lines = db_
    .all(
      `SELECT e.*, n.e164 FROM extensions e
         LEFT JOIN numbers n ON n.id = e.number_id
        WHERE e.account_id = ?
        ORDER BY CAST(e.extension AS INTEGER), e.extension`,
      [accountId]
    )
    .map((row) => ({ ...row, extra_numbers: secondaryNumbers(row.id) }));
  const numbers = db_.all(
    `SELECT DISTINCT n.* FROM numbers n
       LEFT JOIN extensions e ON e.number_id = n.id
       LEFT JOIN extension_numbers en ON en.number_id = n.id
       LEFT JOIN extensions e2 ON e2.id = en.extension_id
      WHERE n.account_id = ? OR e.account_id = ? OR e2.account_id = ?
      ORDER BY n.e164`,
    [accountId, accountId, accountId]
  );
  return {
    lines,
    numbers,
    extensions: [...new Set(lines.map((line) => line.extension).filter(Boolean))],
    numberIds: [...new Set(numbers.map((row) => row.id).filter(Boolean))],
    e164: [...new Set(numbers.map((row) => row.e164).filter(Boolean))],
  };
}

/** A WHERE fragment for tables that carry some of those columns, or null. */
function scopeFilter(scope, { extension = false, from = '', to = '', numberId = true } = {}) {
  const clauses = [];
  const params = [];
  if (extension && scope.extensions.length) {
    clauses.push(inList('extension', scope.extensions));
    params.push(...scope.extensions);
  }
  if (numberId && scope.numberIds.length) {
    clauses.push(inList('number_id', scope.numberIds));
    params.push(...scope.numberIds);
  }
  if (from && scope.e164.length) {
    clauses.push(inList(from, scope.e164));
    params.push(...scope.e164);
  }
  if (to && scope.e164.length) {
    clauses.push(inList(to, scope.e164));
    params.push(...scope.e164);
  }
  return clauses.length ? { sql: `(${clauses.join(' OR ')})`, params } : null;
}

/** A call belongs to the account when its line or either endpoint is owned. */
const callScopeFilter = (scope) => {
  const clauses = [];
  const params = [];
  if (scope.extensions.length) {
    clauses.push(inList('extension', scope.extensions));
    params.push(...scope.extensions);
  }
  // A number can arrive with its country code, without it, or with punctuation.
  // Compare the digits so a softphone's 10-digit caller ID still matches the
  // account's E.164 number.
  const keys = [...new Set(scope.e164.flatMap((value) => dialledKeys(value)))];
  if (keys.length) {
    const marks = keys.map(() => '?').join(', ');
    const digits = (column) =>
      `replace(replace(replace(replace(replace(COALESCE(${column}, ''), '+', ''), ' ', ''), '-', ''), '(', ''), ')', '')`;
    clauses.push(`${digits('from_number')} IN (${marks})`);
    params.push(...keys);
    clauses.push(`${digits('to_number')} IN (${marks})`);
    params.push(...keys);
  }
  return clauses.length ? { sql: `(${clauses.join(' OR ')})`, params } : null;
};

const callNumberOwned = (scope, value) => {
  const digits = String(value ?? '').replace(/\D/g, '');
  return !!digits && scope.e164.some((number) => dialledKeys(number).includes(digits));
};

const callBelongsTo = (scope, row) =>
  scope.extensions.includes(row.extension) ||
  callNumberOwned(scope, row.to_number) ||
  callNumberOwned(scope, row.from_number);

const voicemailBelongsTo = (scope, row) =>
  scope.extensions.includes(row.extension) || scope.numberIds.includes(row.number_id);

const messageBelongsTo = (scope, row) =>
  scope.numberIds.includes(row.number_id) ||
  scope.e164.includes(row.from_e164) ||
  scope.e164.includes(row.to_e164);

const faxBelongsTo = (scope, row) =>
  scope.numberIds.includes(row.number_id) ||
  scope.e164.includes(row.from_e164) ||
  scope.e164.includes(row.to_e164);

/**
 * The fax, if this account may look at it.
 *
 * A fax belongs to the number on it — the one that received it or the one that
 * sent it — so an inbound fax is as much the customer's as an outbound one. The
 * registry belongs to the operator besides: an administrator opening a fax's
 * pages is doing the operator's work, and their own numbers are not the
 * boundary of what they may read. `direction` narrows the answer where the
 * caller is about to act on it (only an outbound fax can be sent or attached).
 */
function ownedFax(account, id, direction = '') {
  const row = db_.get('SELECT * FROM faxes WHERE id = ?', [id]);
  const staff = (account.account_kind || 'staff') !== 'customer';
  const wrongKind = direction && row && row.direction !== direction;
  if (!row || wrongKind || (!staff && !faxBelongsTo(ownedScope(account.id), row))) {
    throw notFound('That fax is not on your account');
  }
  return row;
}

const myVoicemailView = (row) => ({
  id: row.id,
  extension: row.extension,
  from: formatNumber(row.from_e164),
  duration: row.duration,
  transcript: row.transcript,
  urgent: !!row.urgent,
  listened: !!row.listened,
  receivedAt: row.received_at,
  audioUrl: row.recording ? `/api/me/voicemail/${row.id}/audio` : '',
});

const customerFaxView = (row) => ({
  id: row.id,
  direction: row.direction,
  from: formatNumber(row.from_e164),
  to: formatNumber(row.to_e164),
  pages: row.pages || 0,
  status: row.status,
  subject: row.subject || '',
  body: row.body || '',
  error: row.error || '',
  at: row.at,
  attachmentUrl: row.attachment ? `/api/me/fax/${row.id}/attachment` : '',
});

const agentView = (row, scope) => {
  const number = scope.numbers.find((item) => item.id === row.number_id);
  return {
    id: row.id,
    name: row.name,
    greeting: row.greeting || '',
    status: row.status,
    templateId: row.template_id || null,
    fromTemplate: !!row.template_id,
    number: number ? formatNumber(number.e164) : '',
    // Whether this agent is what answers its number, or only what records it.
    // The portal says so rather than promising a pickup the line makes.
    answering: agentAnswersNumber(row),
    covering: agentCoversUnanswered(row),
    callsHandled: row.calls_handled || 0,
    avgHandlingSec: row.avg_handling_sec || 0,
    updatedAt: row.updated_at,
  };
};

/** Streams one stored audio file or attachment; the caller has proven ownership. */
function streamMedia(reply, name) {
  const info = describeMedia(name);
  if (!info) throw notFound('No file stored for this record');
  reply.header('accept-ranges', 'bytes');
  reply.header('cache-control', 'private, no-store');
  reply.header('content-length', info.size);
  return reply.type(info.type || 'application/octet-stream').send(readStream(name));
}
