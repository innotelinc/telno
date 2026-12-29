import { randomBytes } from 'node:crypto';
import { db_, newId, now } from '../db/index.js';
import { formatNumber } from '../lib/e164.js';
import { resolveNumber } from '../lib/registry.js';
import {
  claimNumber,
  insertExtension,
  normalizeForwardTarget,
  releaseNumber,
  secondaryNumbers,
  setSecondaryNumbers,
} from '../lib/extensions.js';
import {
  composeGreeting,
  generateLineGreetings,
  greetingView,
  moveGreetings,
  readGreeting,
  saveGreetingAudio,
  saveLineGreeting,
} from '../lib/greetings.js';
import {
  numberGreetingsFor,
  pruneNumberGreetings,
  readNumberGreeting,
  saveNumberGreeting,
  saveNumberGreetingAudio,
} from '../lib/number-greetings.js';
import { mailboxAddressForLine, staffMailboxAlias, syncMailboxNumbers } from '../lib/mail-accounts.js';
import {
  CLONE_NOT_CONFIGURED,
  cloneConfigured,
  cloneProvider,
  clonesFor,
  createClone,
  echoConfigured,
  importEchoVoice,
  listEchoVoices,
  parseEchoExport,
  removeClone,
} from '../lib/voice-clone.js';
import { badRequest, forbidden, notFound, conflict } from '../lib/errors.js';
import { callHistoryPolicyView } from '../lib/call-history.js';
import { agentByDigits, answeringAgentsByNumber } from '../lib/agent-numbers.js';
import * as v from '../lib/validate.js';
import { logEvent } from '../lib/audit.js';
import { applyAfterChange, liveChannels } from '../telephony/index.js';
import { replayCall } from '../telephony/cdr-replay.js';
import { ami } from '../telephony/ami.js';
// The checks the generator makes, so a row saved here is a line it can write.
import { DAYS, TIME_OF_DAY, dialplanTimeZone } from '../telephony/provision.js';

const extensionView = (row) => {
  const accountKind = row.account_kind || (row.account_id ? 'customer' : 'staff');
  return {
    id: row.id,
    extension: row.extension,
    displayName: row.display_name,
    // The contact address on the account. Changing it changes it everywhere.
    email: row.email,
    accountName: row.account_name || '',
    accountKind,
    // Derived, never typed: a customer's mailbox is named after the DID they
    // bought, and a staff line uses the shared staff inbox plus this extension.
    mailboxAddress: mailboxAddressForLine(row),
    mailboxAlias: accountKind === 'staff' ? staffMailboxAlias(row.extension) : '',
    // Voice agents are on every plan; this is the opt-out.
    voiceAgentsOptOut: !!row.account_voice_agents_opt_out,
    hasAccount: !!row.account_id,
    voicemail: !!row.voicemail,
    dnd: !!row.dnd,
    recordCalls: !!row.record_calls,
    forwardTo: row.forward_to,
    enabled: !!row.enabled,
    // True only when billing switched this extension off; reinstatement relies on
    // the same flag, so the screen can say why a line is dark.
    suspendedByBilling: !!row.suspended_by_billing,
    // Empty for a platform or staff line, which is every line an operator made
    // before customers could hold one.
    accountId: row.account_id || '',
    accountEmail: row.account_email || '',
    // The secure profile of this line, as the switch applies it.
    scif: !!row.scif,
    callerIdMode: row.caller_id_mode || 'own',
    callerIdNumber: row.caller_id_number || '',
    voiceMask: row.voice_mask || 'off',
    maskText: !!row.mask_text,
    numberId: row.number_id,
    number: row.e164 ? formatNumber(row.e164) : '',
    e164: row.e164 || '',
    // Every number that rings this line: the primary it presents first, then the
    // extra ones in the order the console shows them.
    numbers: [
      ...(row.e164
        ? [{ id: row.number_id, e164: row.e164, display: formatNumber(row.e164), primary: true }]
        : []),
      ...(row.extra_numbers || []).map((entry) => ({
        id: entry.id,
        e164: entry.e164,
        display: formatNumber(entry.e164),
        primary: false,
      })),
    ],
    secretSet: !!row.secret,
    // The greeting text the panel edits, and whether a file is on the switch.
    greetingUnavailable: row.greeting_unavail || '',
    greetingBusy: row.greeting_busy || '',
    // The voice the greeting is spoken in: empty is the platform's own,
    // `clone:<id>` is a voice cloned from a recording.
    greetingVoice: row.greeting_voice || '',
    greetingUpdatedAt: row.greeting_updated_at || null,
    greetingUploaded: {
      unavail: !!row.greeting_unavail_upload,
      busy: !!row.greeting_busy_upload,
    },
    updatedAt: row.updated_at,
  };
};

const trunkView = (row) => ({
  id: row.id,
  name: row.name,
  provider: row.provider,
  host: row.host,
  username: row.username,
  fromUser: row.from_user,
  codecs: row.codecs,
  context: row.context,
  enabled: !!row.enabled,
  register: row.register !== 0,
  hasSecret: !!row.secret,
  updatedAt: row.updated_at,
});

/**
 * Which lines are actually up, read from the switch rather than guessed.
 *
 * The platform owns the line inventory; the switch owns whether a line is
 * registered. A console that reads a provisioning record cannot tell a fax port
 * that is online from one whose cable is out, and several adaptor firmwares do
 * not publish registration on their own pages at all — so the honest source is
 * the one the calls go through.
 *
 * The answer is cached for a few seconds because every panel asks, and an AMI
 * round trip is not free. A failed ask is reported as `live: false` with no
 * verdicts: "unknown" must never render as "nothing registered".
 */
const CONTACTS_TTL_MS = 3000;
let contactsCache = { at: 0, live: false, users: new Set() };

export async function registeredAors() {
  if (Date.now() - contactsCache.at < CONTACTS_TTL_MS) return contactsCache;
  const users = new Set();
  let live = false;
  const reply = await ami().send('Command', { Command: 'pjsip show contacts' });
  if (reply && reply.Response !== 'Error') {
    live = true;
    for (const line of String(reply.Output ?? '').split('\n')) {
      // "  Contact:  102/sip:102@192.168.1.45:15668  856dbaee1d NonQual"
      const match = /^\s*Contact:\s+([A-Za-z0-9_.@-]+)\//.exec(line);
      if (match) users.add(match[1]);
    }
  }
  contactsCache = { at: Date.now(), live, users };
  return contactsCache;
}

/** A desk phone registers as `101`; the browser softphone as `webrtc-101`. */
export const lineIsUp = (users, extension) =>
  users.has(String(extension)) || users.has(`webrtc-${extension}`);

const ivrView = (row) => ({
  id: row.id,
  name: row.name,
  extension: row.extension,
  greeting: row.greeting,
  options: safeParse(row.options),
  timeoutDest: row.timeout_dest,
  enabled: !!row.enabled,
  updatedAt: row.updated_at,
});

const timeGroupView = (row) => ({
  id: row.id,
  name: row.name,
  ranges: safeParse(row.ranges),
  // '' is a group with no zone of its own: `telephony.timezone` decides, and
  // the switch's own clock if that is unset too.
  timezone: row.timezone || '',
  updatedAt: row.updated_at,
});

const timeConditionView = (row) => ({
  id: row.id,
  number: row.number,
  name: row.name,
  timeGroupId: row.time_group_id || '',
  trueTarget: row.true_target,
  falseTarget: row.false_target,
  enabled: !!row.enabled,
  updatedAt: row.updated_at,
});

function safeParse(json) {
  try {
    const value = JSON.parse(json || '[]');
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/** Assign a registry number to a platform object, creating the row if needed. */
function linkNumber(raw) {
  if (!raw) return null;
  const resolved = resolveNumber(raw, { source: 'platform' });
  return resolved.id;
}

/**
 * The extra numbers a line answers, looked up the same way as its primary one:
 * a number the registry does not know yet becomes a row before it rings.
 */
function linkNumbers(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw badRequest('additionalNumbers must be a list of numbers');
  return [...new Set(raw.map((value) => linkNumber(value)).filter(Boolean))];
}

export default async function telephonyRoutes(app) {
  app.addHook('preHandler', async (request) => {
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'registry:read' : 'registry:write';
    await app.authenticateAny(request, scope);
  });
  /**
   * Who may write the switch inventory.
   *
   * A signed-in owner or operator, or a machine key minted with the write
   * scope. The system console has no browser, so it has no session: the
   * platform stopped accepting passwords when Cerulean took over sign-in, and
   * its link is an API key now. The scope is the grant — a `registry:read` key
   * still only reads.
   */
  const requireWrite = async (request) => {
    if (request.apiKey) {
      const scopes = String(request.apiKey.scope || '')
        .split(',')
        .map((scope) => scope.trim());
      if (scopes.includes('registry:write') || scopes.includes('*')) return;
      throw forbidden('API key lacks the "registry:write" scope');
    }
    return app.requireRole('owner', 'operator')(request);
  };

  /** The account, or the key standing in for one, in the audit trail. */
  const actorOf = (request) => request.account?.email || request.apiKey?.label || 'api';

  /**
   * Write the switch configuration and reload it.
   *
   * Every change in this file alters a generated file, so there is no Apply
   * button to forget: a saved change is a live change. The shared helper does
   * the write and reports a failure without rolling the row back, because the
   * row is what commits and the switch is rebuilt from it.
   */
  const syncSwitch = (request) => applyAfterChange(request);

  /**
   * A route whose success rewrites the switch configuration. The handler runs
   * first, so a rejected request never touches the switch, and the reply says
   * whether the change reached it.
   */
  const writeRoute = (method, url, options, handler) =>
    app[method](url, options, async (request, reply) => {
      const result = await handler(request, reply);
      const applied = await syncSwitch(request);
      return applied ? { ...(result || {}), applied } : result;
    });

  // ------------------------------------------------------------ extensions --
  app.get('/extensions', async () => {
    // Inventory a new line can claim without buying anything: a live registry
    // row no extension answers and no AI agent already owns.
    const availableNumbers = db_
      .all(
        `SELECT n.* FROM numbers n
          WHERE n.released_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM extensions e WHERE e.number_id = n.id)
            AND NOT EXISTS (SELECT 1 FROM extension_numbers en WHERE en.number_id = n.id)
            AND NOT EXISTS (SELECT 1 FROM interview_agents a WHERE a.number_id = n.id AND a.status = 'active')
          ORDER BY n.e164`
      )
      .map((row) => ({
        id: row.id,
        e164: row.e164,
        display: formatNumber(row.e164),
        region: row.region || '',
        status: row.status,
      }));
    // The extra numbers, in one query rather than one per line.
    const extra = new Map();
    for (const row of db_.all(
      `SELECT en.extension_id, n.id, n.e164
         FROM extension_numbers en
         JOIN numbers n ON n.id = en.number_id
        ORDER BY n.e164`
    )) {
      if (!extra.has(row.extension_id)) extra.set(row.extension_id, []);
      extra.get(row.extension_id).push({ id: row.id, e164: row.e164 });
    }
    return {
      // Every line on the system, staff and customer alike: this screen is the
      // one place an operator manages them, so nothing is filtered out.
      items: db_
        .all(
          `SELECT e.*, n.e164, a.email AS account_email, a.name AS account_name,
                  COALESCE(a.account_kind, 'staff') AS account_kind,
                  COALESCE(a.voice_agents_opt_out, 0) AS account_voice_agents_opt_out
             FROM extensions e
             LEFT JOIN numbers n ON n.id = e.number_id
             LEFT JOIN accounts a ON a.id = e.account_id
            ORDER BY CAST(e.extension AS INTEGER), e.extension`
        )
        .map((row) => extensionView({ ...row, extra_numbers: extra.get(row.id) || [] })),
      // The accounts a new line can be assigned to. Chosen, never typed.
      accounts: db_
        .all(
          `SELECT id, email, name, COALESCE(account_kind, 'staff') AS account_kind
             FROM accounts ORDER BY name COLLATE NOCASE, email`
        )
        .map((row) => ({ id: row.id, email: row.email, name: row.name, kind: row.account_kind })),
      availableNumbers,
    };
  });

  /** Resolve the account an extension belongs to, by email. */
  function ownerId(raw) {
    const email = v.str(raw, { name: 'account', max: 160, required: false });
    if (!email) return null;
    const target = db_.get('SELECT id FROM accounts WHERE email = ?', [email]);
    if (!target) throw notFound(`No account with the email ${email}`);
    return target.id;
  }

  writeRoute('post', '/extensions', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const accountId = ownerId(body.account);
    const owner = accountId ? db_.get('SELECT email FROM accounts WHERE id = ?', [accountId]) : null;
    const extension = v.str(body.extension, { name: 'extension', max: 10, pattern: /^\d{2,10}$/ });
    // The insert lives in lib/extensions.js so the first-run setup makes a line
    // with the same defaults as this screen does. With no address typed, the
    // contact address is the account's — there is only one.
    const created = insertExtension({
      extension,
      displayName: v.str(body.displayName, { name: 'displayName', max: 80 }),
      email: v.email(body.email, { required: false }) || owner?.email || '',
      secret: v.str(body.secret, { name: 'secret', min: 8, max: 64, required: false }),
      voicemail: v.bool(body.voicemail, true),
      dnd: v.bool(body.dnd, false),
      forwardTo: normalizeForwardTarget(body.forwardTo, extension),
      enabled: v.bool(body.enabled, true),
      numberId: linkNumber(body.number),
      numberIds: linkNumbers(body.additionalNumbers),
      accountId,
    });
    // The number now answers this line, so its registry owner is this line's
    // account — not whoever happened to hold it before.
    claimNumber(created.number_id, accountId);
    // A new customer number answers with a voice, not silence: record the
    // default greeting now, and give the account its mailbox (or a new alias,
    // when it already has one).
    if (created.voicemail) await generateLineGreetings(created.id).catch(() => null);
    if (accountId) await syncMailboxNumbers(accountId);
    logEvent({
      actor:   actorOf(request),
      action: 'telephony.extension_created',
      subject: created.extension,
      ip: request.ip,
    });
    reply.status(201);
    const row = db_.get(
      `SELECT e.*, n.e164, a.email AS account_email, a.name AS account_name,
              COALESCE(a.account_kind, 'staff') AS account_kind,
              COALESCE(a.voice_agents_opt_out, 0) AS account_voice_agents_opt_out
         FROM extensions e
         LEFT JOIN numbers n ON n.id = e.number_id
         LEFT JOIN accounts a ON a.id = e.account_id
        WHERE e.id = ?`,
      [created.id]
    );
    return { extension: extensionView(row), secret: created.secret };
  });

  writeRoute('patch', '/extensions/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM extensions WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Extension not found');
    const body = request.body || {};
    const patch = {};
    let contactEmailChanged = false;
    let voiceAgentPreferenceChanged = false;
    if (body.extension !== undefined) {
      const next = v.str(body.extension, { name: 'extension', max: 10, pattern: /^\d{2,10}$/ });
      // A line's code is what reaches it, so a new one has to be free everywhere
      // a code can be dialled from: another line, an IVR entry point, or a time
      // condition. Renaming a line is otherwise one row — every generated file
      // (pjsip.conf, voicemail.conf, extensions.conf) is rebuilt from it.
      if (next !== String(row.extension)) {
        if (db_.get('SELECT id FROM extensions WHERE extension = ? AND id <> ?', [next, row.id])) {
          throw conflict(`Extension ${next} already exists`);
        }
        if (db_.get('SELECT id FROM ivr_flows WHERE extension = ?', [next])) {
          throw conflict(`An IVR already uses extension ${next}`);
        }
        if (db_.get('SELECT id FROM time_conditions WHERE number = ?', [Number(next)])) {
          throw conflict(`Time condition ${next} already uses that number`);
        }
        patch.extension = next;
      }
    }
    if (body.displayName !== undefined) patch.display_name = v.str(body.displayName, { name: 'displayName', max: 80 });
    // The contact address belongs to the account, not to one handset. Editing it
    // here updates the account and every line it owns, so a notice cannot arrive
    // at an address the console no longer shows.
    if (body.email !== undefined) {
      if (row.account_id) {
        const email = v.email(body.email);
        if (db_.get('SELECT id FROM accounts WHERE email = ? AND id <> ?', [email, row.account_id])) {
          throw conflict(`The address ${email} already belongs to another account`);
        }
        db_.run('UPDATE accounts SET email = ? WHERE id = ?', [email, row.account_id]);
        db_.run('UPDATE extensions SET email = ?, updated_at = ? WHERE account_id = ?', [email, now(), row.account_id]);
        contactEmailChanged = true;
      } else {
        patch.email = v.email(body.email, { required: false });
      }
    }
    if (body.voicemail !== undefined) patch.voicemail = v.bool(body.voicemail) ? 1 : 0;
    if (body.dnd !== undefined) patch.dnd = v.bool(body.dnd) ? 1 : 0;
    if (body.recordCalls !== undefined) {
      const on = v.bool(body.recordCalls);
      patch.record_calls = on ? 1 : 0;
      // A SCIF line never records at the switch, so turning recording on also
      // disarms SCIF. The response says so and the console repeats it in a toast.
      if (on && row.scif) patch.scif = 0;
    }
    if (body.enabled !== undefined) patch.enabled = v.bool(body.enabled) ? 1 : 0;
    if (body.forwardTo !== undefined) {
      patch.forward_to = normalizeForwardTarget(body.forwardTo, row.extension);
    }
    if (body.number !== undefined) patch.number_id = body.number ? linkNumber(body.number) : null;
    // The extra DIDs a line answers, replaced as a set: what is sent is what
    // rings this line afterwards. The primary number is not part of it.
    const additionalChanged = body.additionalNumbers !== undefined;
    const additionalIds = additionalChanged ? linkNumbers(body.additionalNumbers) : [];
    if (body.account !== undefined) patch.account_id = ownerId(body.account);
    if (body.secret !== undefined) patch.secret = v.str(body.secret, { name: 'secret', min: 8, max: 64 });
    // Voice agents are included on every service. The account can opt out, and
    // that is the only direction this switch moves.
    if (body.voiceAgentsOptOut !== undefined) {
      if (!row.account_id) throw badRequest('A staff line has no customer account to opt out of voice agents');
      db_.run('UPDATE accounts SET voice_agents_opt_out = ? WHERE id = ?', [
        v.bool(body.voiceAgentsOptOut) ? 1 : 0,
        row.account_id,
      ]);
      voiceAgentPreferenceChanged = true;
    }
    if (!Object.keys(patch).length && !contactEmailChanged && !voiceAgentPreferenceChanged && !additionalChanged) {
      throw badRequest('Nothing to update');
    }

    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    if (sets) db_.run(`UPDATE extensions SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    if (additionalChanged) {
      setSecondaryNumbers(row.id, additionalIds, {
        accountId: patch.account_id !== undefined ? patch.account_id : row.account_id,
      });
    }
    // A number that stopped answering this line takes its greeting with it.
    if (additionalChanged || patch.number_id !== undefined) pruneNumberGreetings(row.id);
    // Linking a number moves the registry row with the line: the old one goes
    // back to the pool, and the new one is owned by this line's account.
    const nextNumberId = patch.number_id !== undefined ? patch.number_id : row.number_id;
    const nextAccountId = patch.account_id !== undefined ? patch.account_id : row.account_id;
    if (patch.number_id !== undefined && row.number_id && row.number_id !== patch.number_id) {
      releaseNumber(row.number_id);
    }
    claimNumber(nextNumberId, nextAccountId);
    // The mailbox is named after the line's number and its greeting lives in a
    // folder named after the extension: both follow a rename.
    if (patch.extension) moveGreetings(row.extension, patch.extension);
    // A line that moved to another account speaks with that account's address,
    // not the inbox of the account it came from.
    if (patch.account_id !== undefined && !contactEmailChanged) {
      const owner = nextAccountId ? db_.get('SELECT email FROM accounts WHERE id = ?', [nextAccountId]) : null;
      if (owner) db_.run('UPDATE extensions SET email = ?, updated_at = ? WHERE id = ?', [owner.email, now(), row.id]);
    }
    if (patch.account_id !== undefined || patch.number_id !== undefined || additionalChanged) {
      await syncMailboxNumbers(nextAccountId);
    }
    // A new name, a new owner or a voicemail box switched back on changes who a
    // caller hears. Only the platform's own words are re-recorded; a custom
    // text or an uploaded recording is the customer's and stays put.
    const renamed = patch.display_name !== undefined;
    const moved = patch.account_id !== undefined && patch.account_id !== row.account_id;
    const voicemailOn = patch.voicemail === 1 && !row.voicemail;
    if (renamed || moved || voicemailOn) {
      await generateLineGreetings(row.id, { refreshDefaults: true }).catch(() => null);
    }
    // The customer's own activity view reads this detail, so what changed is
    // recorded — without the SIP secret, which is a credential, not a setting.
    const described = { ...patch };
    delete described.secret;
    if (additionalChanged) described.additionalNumbers = additionalIds;
    logEvent({
      actor: actorOf(request),
      action: 'telephony.extension_updated',
      subject: row.extension,
      detail: Object.keys(described).length ? JSON.stringify(described) : '',
      ip: request.ip,
    });
    const fresh = db_.get(
      `SELECT e.*, n.e164, a.email AS account_email, a.name AS account_name,
              COALESCE(a.account_kind, 'staff') AS account_kind,
              COALESCE(a.voice_agents_opt_out, 0) AS account_voice_agents_opt_out
         FROM extensions e
         LEFT JOIN numbers n ON n.id = e.number_id
         LEFT JOIN accounts a ON a.id = e.account_id
        WHERE e.id = ?`,
      [row.id]
    );
    return {
      extension: extensionView({ ...fresh, extra_numbers: secondaryNumbers(row.id) }),
      scifDisabled: patch.scif === 0 && !!row.scif,
    };
  });

  writeRoute('delete', '/extensions/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM extensions WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Extension not found');
    pruneNumberGreetings(row.id);
    db_.run('DELETE FROM extensions WHERE id = ?', [row.id]);
    releaseNumber(row.number_id);
    logEvent({ actor:   actorOf(request), action: 'telephony.extension_deleted', subject: row.extension, ip: request.ip });
    return { ok: true };
  });

  writeRoute('post', '/extensions/:id/rotate-secret', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM extensions WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Extension not found');
    const secret = randomBytes(9).toString('base64url');
    db_.run('UPDATE extensions SET secret = ?, updated_at = ? WHERE id = ?', [secret, now(), row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.extension_secret_rotated', subject: row.extension, ip: request.ip });
    return { ok: true, secret };
  });

  // -------------------------------------------------------------- greetings --
  // The greeting is text on the row, spoken into the mailbox's WAV files. It is
  // read at the moment of a call, so saving one needs no dialplan reload.

  const lineFor = (id) =>
    db_.get(
      `SELECT e.*, n.e164, a.company, a.name AS account_name
         FROM extensions e
         LEFT JOIN numbers n ON n.id = e.number_id
         LEFT JOIN accounts a ON a.id = e.account_id
        WHERE e.id = ?`,
      [id]
    );
  const accountOf = (line) => ({ company: line.company || '', name: line.account_name || '' });

  app.get('/extensions/:id/greeting', async (request) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    return { greeting: greetingView(line, accountOf(line)) };
  });

  app.put('/extensions/:id/greeting', { preHandler: requireWrite }, async (request) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    const body = request.body || {};
    const unavailable = v.str(body.unavailable, { name: 'unavailable', max: 600, required: false });
    const busy = v.str(body.busy, { name: 'busy', max: 600, required: false });
    const voice = v.str(body.voice, { name: 'voice', max: 60, required: false });
    const greeting = await saveLineGreeting(line.id, { unavailable, busy, voice });
    logEvent({
      actor: actorOf(request),
      action: 'telephony.greeting_updated',
      subject: line.extension,
      detail: JSON.stringify({ unavailable: !!unavailable, busy: !!busy }),
      ip: request.ip,
    });
    return { greeting };
  });

  /**
   * Draft a greeting with the platform's model (NVIDIA NIM or DeepSeek behind
   * the OpenAI-compatible gateway). The operator still saves it: nothing is
   * spoken to a caller until the text is on the line.
   */
  app.post('/extensions/:id/greeting/compose', { preHandler: requireWrite }, async (request) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    const body = request.body || {};
    const kind = body.kind === 'busy' ? 'busy' : 'unavail';
    const tone = v.str(body.tone, { name: 'tone', max: 80, required: false });
    const draft = await composeGreeting(line.id, { kind, tone });
    logEvent({
      actor: actorOf(request),
      action: 'telephony.greeting_composed',
      subject: line.extension,
      detail: `${kind} · ${draft.source}`,
      ip: request.ip,
    });
    return { draft };
  });

  /**
   * A customer's own recording, sent as base64 JSON so the console needs no
   * multipart client. It is normalised to 8 kHz mono and replaces the spoken
   * greeting until somebody types new words.
   */
  app.put(
    '/extensions/:id/greeting/audio',
    { preHandler: requireWrite, bodyLimit: 4 * 1024 * 1024 },
    async (request) => {
      const line = lineFor(request.params.id);
      if (!line) throw notFound('Extension not found');
      const body = request.body || {};
      const kind = body.kind === 'busy' ? 'busy' : 'unavail';
      const encoded = String(body.base64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!encoded) throw badRequest('Choose an audio file first');
      const buffer = Buffer.from(encoded, 'base64');
      if (!buffer.length) throw badRequest('That file had no audio in it');
      if (buffer.length > 4 * 1024 * 1024) throw badRequest('A greeting recording must be 4 MB or smaller');
      const greeting = await saveGreetingAudio(line.id, kind, buffer);
      logEvent({
        actor: actorOf(request),
        action: 'telephony.greeting_uploaded',
        subject: line.extension,
        detail: kind,
        ip: request.ip,
      });
      return { greeting };
    }
  );

  /** The audio as the switch will play it, so an operator can hear it first. */
  app.get('/extensions/:id/greeting/audio', async (request, reply) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    const kind = request.query?.kind === 'busy' ? 'busy' : 'unavail';
    const audio = readGreeting(line.extension, kind);
    if (!audio) throw notFound('This line has no recorded greeting yet');
    reply.type('audio/wav');
    return audio;
  });

  /* --------------------------------------------------- greetings by number -- */
  /**
   * Each number a line answers can greet its callers in its own words.
   *
   * The messages do not split: whatever number a caller dialled, the recording
   * lands in the line's one mailbox. The greeting is the only thing that
   * follows the number, which is what a customer porting a second number in
   * actually wants — one inbox, two ways of answering it.
   */
  const numbersOfLine = (line) => [
    ...(line.e164 ? [{ id: line.number_id, e164: line.e164, primary: true }] : []),
    ...secondaryNumbers(line.id).map((entry) => ({ id: entry.id, e164: entry.e164, primary: false })),
  ];

  app.get('/extensions/:id/greetings', async (request) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    return {
      greeting: greetingView(line, accountOf(line)),
      numbers: numberGreetingsFor(line, numbersOfLine(line)),
    };
  });

  app.put(
    '/extensions/:id/numbers/:numberId/greeting',
    { preHandler: requireWrite },
    async (request) => {
      const line = lineFor(request.params.id);
      if (!line) throw notFound('Extension not found');
      const body = request.body || {};
      const unavailable = v.str(body.unavailable, { name: 'unavailable', max: 600, required: false });
      const busy = v.str(body.busy, { name: 'busy', max: 600, required: false });
      const voice = v.str(body.voice, { name: 'voice', max: 60, required: false });
      const number = await saveNumberGreeting(line.id, request.params.numberId, { unavailable, busy, voice });
      // The switch needs the context this number answers in, so a greeting
      // that appears or disappears is an apply, not just a row write.
      await syncSwitch(request).catch(() => null);
      logEvent({
        actor: actorOf(request),
        action: 'telephony.number_greeting_updated',
        subject: number.display || line.extension,
        detail: JSON.stringify({ own: number.own }),
        ip: request.ip,
      });
      return { number };
    }
  );

  app.put(
    '/extensions/:id/numbers/:numberId/greeting/audio',
    { preHandler: requireWrite, bodyLimit: 4 * 1024 * 1024 },
    async (request) => {
      const line = lineFor(request.params.id);
      if (!line) throw notFound('Extension not found');
      const body = request.body || {};
      const kind = body.kind === 'busy' ? 'busy' : 'unavail';
      const encoded = String(body.base64 || '').replace(/^data:[^;]+;base64,/, '');
      if (!encoded) throw badRequest('Choose an audio file first');
      const buffer = Buffer.from(encoded, 'base64');
      if (!buffer.length) throw badRequest('That file had no audio in it');
      if (buffer.length > 4 * 1024 * 1024) throw badRequest('A greeting recording must be 4 MB or smaller');
      const number = await saveNumberGreetingAudio(line.id, request.params.numberId, kind, buffer);
      await syncSwitch(request).catch(() => null);
      logEvent({
        actor: actorOf(request),
        action: 'telephony.number_greeting_uploaded',
        subject: number.display || line.extension,
        detail: kind,
        ip: request.ip,
      });
      return { number };
    }
  );

  app.get('/extensions/:id/numbers/:numberId/greeting/audio', async (request, reply) => {
    const line = lineFor(request.params.id);
    if (!line) throw notFound('Extension not found');
    const number = numbersOfLine(line).find((entry) => entry.id === request.params.numberId);
    if (!number) throw notFound('That number does not answer this line');
    const kind = request.query?.kind === 'busy' ? 'busy' : 'unavail';
    const audio = readNumberGreeting(line, number.e164, kind);
    if (!audio) throw notFound('This number has no recording of its own yet');
    reply.type('audio/wav');
    return audio;
  });

  /* --------------------------------------------------------- cloned voices -- */

  /**
   * Cloned voices on this account.
   *
   * `configured` is reported even when there are none, so the panel can say
   * whether cloning is a key away or simply not set up on this deployment.
   */
  app.get('/voice-clones', async (request) => ({
    configured: cloneConfigured(),
    provider: cloneProvider() || null,
    items: clonesFor(request.account.id),
  }));

  /**
   * Clone a voice from a recording or an Echo export file.
   *
   * The sample arrives as base64 like every other audio upload here, so the
   * console needs no multipart client. An Echo export (.echo.json, or a legacy .echoform.json)
   * carries the cleaned WAV and the voice's details, so its sample and name are
   * read from the export. The row is created only after the provider accepts
   * the sample, so a failed clone leaves nothing behind.
   */
  app.post(
    '/voice-clones',
    { preHandler: requireWrite, bodyLimit: 18 * 1024 * 1024 },
    async (request, reply) => {
      if (!cloneProvider()) throw badRequest(CLONE_NOT_CONFIGURED);
      const body = request.body || {};
      let name = v.str(body.name, { name: 'name', max: 60, required: false });
      let buffer;
      let mime = v.str(body.mime, { name: 'mime', max: 60, required: false }) || 'audio/wav';
      let consent = body.consent;
      let embeddedConsentAudio = null;
      if (body.export && typeof body.export === 'object') {
        let imported;
        try {
          imported = parseEchoExport(body.export);
        } catch (err) {
          throw badRequest(err.message);
        }
        buffer = imported.buffer;
        mime = imported.mime;
        embeddedConsentAudio = imported.consentAudio;
        if (!name) name = imported.name;
        if (consent && typeof consent === 'object' && imported.consentNote) {
          const statement = String(consent.statement || '').trim().slice(0, 900);
          consent = { ...consent, statement: `${statement} Echo consent note: ${imported.consentNote}` };
        }
      } else {
        const encoded = String(body.base64 || '').replace(/^data:[^;]+;base64,/, '');
        if (!encoded) throw badRequest('Record or choose a sample first');
        buffer = Buffer.from(encoded, 'base64');
        if (!buffer.length) throw badRequest('That sample had no audio in it');
      }
      let consentAudio = null;
      const consentEncoded = String(body.consentAudio || '').replace(/^data:[^;]+;base64,/, '');
      if (consentEncoded) {
        consentAudio = Buffer.from(consentEncoded, 'base64');
        if (!consentAudio.length) throw badRequest('That consent recording had no audio in it');
      } else if (embeddedConsentAudio) {
        consentAudio = embeddedConsentAudio;
      }
      const clone = await createClone({
        accountId: request.account.id,
        name,
        buffer,
        mime,
        actor: actorOf(request),
        consent,
        consentAudio,
      });
      logEvent({
        actor: actorOf(request),
        action: 'telephony.voice_cloned',
        subject: clone.id,
        detail: clone.name,
        ip: request.ip,
      });
      reply.status(201);
      return { clone };
    }
  );

  /** Voices in the connected Echo library, with import state. */
  app.get('/voice-clones/echo', async (request) => ({
    configured: echoConfigured(),
    items: await listEchoVoices(request.account.id),
  }));

  /** Import one Echo voice as a clone on this account. */
  app.post('/voice-clones/echo/import', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const voiceId = v.str(body.voiceId, { name: 'voiceId', max: 120, required: true });
    let consentAudio = null;
    const consentEncoded = String(body.consentAudio || '').replace(/^data:[^;]+;base64,/, '');
    if (consentEncoded) {
      consentAudio = Buffer.from(consentEncoded, 'base64');
      if (!consentAudio.length) throw badRequest('That consent recording had no audio in it');
    }
    const result = await importEchoVoice({
      accountId: request.account.id,
      voiceId,
      name: v.str(body.name, { name: 'name', max: 60, required: false }),
      actor: actorOf(request),
      consentAudio,
    });
    if (!result.existing) {
      logEvent({
        actor: actorOf(request),
        action: 'telephony.voice_clone_imported',
        subject: result.clone.id,
        detail: `echo ${voiceId}`,
        ip: request.ip,
      });
    }
    reply.status(result.existing ? 200 : 201);
    return result;
  });

  /** Forget a clone. Lines already pointing at it fall back to the platform voice. */
  app.delete('/voice-clones/:id', { preHandler: requireWrite }, async (request) => {
    const result = await removeClone(request.account.id, request.params.id);
    if (!result.removed) throw notFound('That cloned voice is not on this account');
    logEvent({
      actor: actorOf(request),
      action: 'telephony.voice_clone_removed',
      subject: request.params.id,
      ip: request.ip,
    });
    return result;
  });

  // ---------------------------------------------------------------- trunks --
  app.get('/trunks', async () => ({
    items: db_.all('SELECT * FROM trunks ORDER BY name').map(trunkView),
  }));

  writeRoute('post', '/trunks', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 40, pattern: /^[A-Za-z0-9_.-]+$/ });
    if (db_.get('SELECT id FROM trunks WHERE name = ?', [name])) throw conflict(`Trunk ${name} already exists`);
    const id = newId('trk_');
    db_.run(
      `INSERT INTO trunks (id, name, provider, host, username, secret, from_user, codecs, context, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        name,
        v.str(body.provider, { name: 'provider', max: 40, required: false, fallback: 'generic' }),
        v.str(body.host, { name: 'host', max: 120, pattern: /^[A-Za-z0-9.:_-]+$/ }),
        v.str(body.username, { name: 'username', max: 80, required: false }),
        v.str(body.secret, { name: 'secret', max: 200, required: false }),
        v.str(body.fromUser, { name: 'fromUser', max: 40, required: false }),
        v.str(body.codecs, { name: 'codecs', max: 60, required: false, fallback: 'ulaw,alaw' }),
        v.str(body.context, { name: 'context', max: 40, required: false, fallback: 'from-trunk' }),
        v.bool(body.enabled, true) ? 1 : 0,
      ]
    );
    logEvent({ actor:   actorOf(request), action: 'telephony.trunk_created', subject: name, ip: request.ip });
    reply.status(201);
    return { trunk: trunkView(db_.get('SELECT * FROM trunks WHERE id = ?', [id])) };
  });

  writeRoute('patch', '/trunks/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM trunks WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Trunk not found');
    const body = request.body || {};
    const patch = {};
    if (body.name !== undefined) {
      const name = v.str(body.name, { name: 'name', max: 40, pattern: /^[A-Za-z0-9_.-]+$/ });
      const taken = db_.get('SELECT id FROM trunks WHERE name = ? AND id <> ?', [name, row.id]);
      if (taken) throw conflict(`Trunk ${name} already exists`);
      patch.name = name;
    }
    if (body.host !== undefined) patch.host = v.str(body.host, { name: 'host', max: 120, pattern: /^[A-Za-z0-9.:_-]+$/ });
    if (body.username !== undefined) patch.username = v.str(body.username, { name: 'username', max: 80, required: false });
    if (body.secret !== undefined) patch.secret = v.str(body.secret, { name: 'secret', max: 200, required: false });
    if (body.fromUser !== undefined) patch.from_user = v.str(body.fromUser, { name: 'fromUser', max: 40, required: false });
    if (body.codecs !== undefined) patch.codecs = v.str(body.codecs, { name: 'codecs', max: 60 });
    if (body.context !== undefined) patch.context = v.str(body.context, { name: 'context', max: 40 });
    if (body.enabled !== undefined) patch.enabled = v.bool(body.enabled) ? 1 : 0;
    if (body.register !== undefined) patch.register = v.bool(body.register) ? 1 : 0;
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE trunks SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.trunk_updated', subject: patch.name || row.name, ip: request.ip });
    return { trunk: trunkView(db_.get('SELECT * FROM trunks WHERE id = ?', [row.id])) };
  });

  writeRoute('delete', '/trunks/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM trunks WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Trunk not found');
    db_.run('DELETE FROM trunks WHERE id = ?', [row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.trunk_deleted', subject: row.name, ip: request.ip });
    return { ok: true };
  });

  /**
   * The panel feed: everything the platform owns, plus whether the switch has
   * each line up. The system console mirrors this instead of generating its own
   * configuration, so the two screens cannot disagree about a trunk or a line.
   */
  app.get('/lines', async () => {
    const { live, users } = await registeredAors();
    const rows = db_.all(
      `SELECT e.*, n.e164, a.email AS account_email, a.name AS account_name,
              COALESCE(a.account_kind, 'staff') AS account_kind,
              COALESCE(a.voice_agents_opt_out, 0) AS account_voice_agents_opt_out
         FROM extensions e
         LEFT JOIN numbers n ON n.id = e.number_id
         LEFT JOIN accounts a ON a.id = e.account_id
        ORDER BY CAST(e.extension AS INTEGER), e.extension`
    );
    return {
      at: new Date().toISOString(),
      live,
      extensions: rows.map((row) => ({
        ...extensionView(row),
        registered: live ? lineIsUp(users, row.extension) : null,
      })),
      trunks: db_.all('SELECT * FROM trunks ORDER BY name').map(trunkView),
    };
  });

  /**
   * Rewrite and reload the switch from the database.
   *
   * Every write below already does this; this route exists for a caller that
   * changed the configuration without changing a row — the system console's
   * Apply button — so it applies the platform's configuration instead of
   * overwriting the files with a second, unrelated one.
   */
  app.post('/apply', { preHandler: requireWrite }, async (request) => {
    const applied = await syncSwitch(request);
    return { applied };
  });

  // ------------------------------------------------------------------ IVRs --
  app.get('/ivr', async () => ({ items: db_.all('SELECT * FROM ivr_flows ORDER BY name').map(ivrView) }));

  writeRoute('post', '/ivr', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const extension = v.str(body.extension, { name: 'extension', max: 10, pattern: /^\d{2,10}$/ });
    if (db_.get('SELECT id FROM ivr_flows WHERE extension = ?', [extension])) {
      throw conflict(`An IVR already uses extension ${extension}`);
    }
    if (db_.get('SELECT id FROM extensions WHERE extension = ?', [extension])) {
      throw conflict(`Extension ${extension} is already a phone`);
    }
    const options = normalizeOptions(body.options);
    const id = newId('ivr_');
    db_.run(
      `INSERT INTO ivr_flows (id, name, extension, greeting, options, timeout_dest, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        v.str(body.name, { name: 'name', max: 80 }),
        extension,
        v.str(body.greeting, { name: 'greeting', max: 400, required: false, fallback: 'Welcome. Please choose an option.' }),
        JSON.stringify(options),
        v.str(body.timeoutDest, { name: 'timeoutDest', max: 10, required: false }),
        v.bool(body.enabled, true) ? 1 : 0,
      ]
    );
    logEvent({ actor:   actorOf(request), action: 'telephony.ivr_created', subject: extension, ip: request.ip });
    reply.status(201);
    return { ivr: ivrView(db_.get('SELECT * FROM ivr_flows WHERE id = ?', [id])) };
  });

  writeRoute('patch', '/ivr/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM ivr_flows WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('IVR not found');
    const body = request.body || {};
    const patch = {};
    if (body.name !== undefined) patch.name = v.str(body.name, { name: 'name', max: 80 });
    if (body.greeting !== undefined) patch.greeting = v.str(body.greeting, { name: 'greeting', max: 400, required: false });
    if (body.options !== undefined) patch.options = JSON.stringify(normalizeOptions(body.options));
    if (body.timeoutDest !== undefined) patch.timeout_dest = v.str(body.timeoutDest, { name: 'timeoutDest', max: 10, required: false });
    if (body.enabled !== undefined) patch.enabled = v.bool(body.enabled) ? 1 : 0;
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE ivr_flows SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.ivr_updated', subject: row.extension, ip: request.ip });
    return { ivr: ivrView(db_.get('SELECT * FROM ivr_flows WHERE id = ?', [row.id])) };
  });

  writeRoute('delete', '/ivr/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM ivr_flows WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('IVR not found');
    db_.run('DELETE FROM ivr_flows WHERE id = ?', [row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.ivr_deleted', subject: row.extension, ip: request.ip });
    return { ok: true };
  });

  // -------------------------------------------------------- time conditions --
  /**
   * Time groups and the conditions dialled through them.
   *
   * These two tables could only be written with SQL, so business hours were a
   * database edit made over SSH. A group owns the ranges and the zone they mean;
   * a condition owns a number of its own — dialled like an IVR entry point — and
   * the two places a call can go. Both save through `writeRoute`, so a stored row
   * is a live dialplan line, exactly as a saved line or trunk is.
   */
  app.get('/time-groups', async () => ({
    items: db_.all('SELECT * FROM time_groups ORDER BY name').map(timeGroupView),
  }));

  writeRoute('post', '/time-groups', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 80 });
    if (db_.get('SELECT id FROM time_groups WHERE name = ?', [name])) {
      throw conflict(`A time group called ${name} already exists`);
    }
    const id = newId('tgr_');
    db_.run('INSERT INTO time_groups (id, name, ranges, timezone) VALUES (?, ?, ?, ?)', [
      id,
      name,
      JSON.stringify(normalizeRanges(body.ranges)),
      zoneFor(body.timezone),
    ]);
    logEvent({ actor:   actorOf(request), action: 'telephony.time_group_created', subject: name, ip: request.ip });
    reply.status(201);
    return { timeGroup: timeGroupView(db_.get('SELECT * FROM time_groups WHERE id = ?', [id])) };
  });

  writeRoute('patch', '/time-groups/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM time_groups WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Time group not found');
    const body = request.body || {};
    const patch = {};
    if (body.name !== undefined) {
      const name = v.str(body.name, { name: 'name', max: 80 });
      if (db_.get('SELECT id FROM time_groups WHERE name = ? AND id <> ?', [name, row.id])) {
        throw conflict(`A time group called ${name} already exists`);
      }
      patch.name = name;
    }
    if (body.ranges !== undefined) patch.ranges = JSON.stringify(normalizeRanges(body.ranges));
    if (body.timezone !== undefined) patch.timezone = zoneFor(body.timezone);
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE time_groups SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.time_group_updated', subject: patch.name || row.name, ip: request.ip });
    return { timeGroup: timeGroupView(db_.get('SELECT * FROM time_groups WHERE id = ?', [row.id])) };
  });

  writeRoute('delete', '/time-groups/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM time_groups WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Time group not found');
    // The conditions keep their rows and lose their hours: the foreign key sets
    // the group to NULL, which the generator reads as "always open" — a reachable
    // number rather than one pointing at hours that no longer exist.
    db_.run('DELETE FROM time_groups WHERE id = ?', [row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.time_group_deleted', subject: row.name, ip: request.ip });
    return { ok: true };
  });

  app.get('/time-conditions', async () => ({
    items: db_.all('SELECT * FROM time_conditions ORDER BY number').map(timeConditionView),
  }));

  writeRoute('post', '/time-conditions', { preHandler: requireWrite }, async (request, reply) => {
    const body = request.body || {};
    const number = conditionNumber(body.number);
    const id = newId('tcd_');
    db_.run(
      `INSERT INTO time_conditions (id, number, name, time_group_id, true_target, false_target, enabled)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        number,
        v.str(body.name, { name: 'name', max: 80, required: false }),
        timeGroupId(body.timeGroupId),
        dialTarget(body.trueTarget, 'trueTarget'),
        dialTarget(body.falseTarget, 'falseTarget'),
        v.bool(body.enabled, true) ? 1 : 0,
      ]
    );
    logEvent({ actor:   actorOf(request), action: 'telephony.time_condition_created', subject: String(number), ip: request.ip });
    reply.status(201);
    return { timeCondition: timeConditionView(db_.get('SELECT * FROM time_conditions WHERE id = ?', [id])) };
  });

  writeRoute('patch', '/time-conditions/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM time_conditions WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Time condition not found');
    const body = request.body || {};
    const patch = {};
    if (body.number !== undefined) patch.number = conditionNumber(body.number, row.id);
    if (body.name !== undefined) patch.name = v.str(body.name, { name: 'name', max: 80, required: false });
    if (body.timeGroupId !== undefined) patch.time_group_id = timeGroupId(body.timeGroupId);
    if (body.trueTarget !== undefined) patch.true_target = dialTarget(body.trueTarget, 'trueTarget');
    if (body.falseTarget !== undefined) patch.false_target = dialTarget(body.falseTarget, 'falseTarget');
    if (body.enabled !== undefined) patch.enabled = v.bool(body.enabled) ? 1 : 0;
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE time_conditions SET ${sets}, updated_at = ? WHERE id = ?`, [...Object.values(patch), now(), row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.time_condition_updated', subject: String(patch.number ?? row.number), ip: request.ip });
    return { timeCondition: timeConditionView(db_.get('SELECT * FROM time_conditions WHERE id = ?', [row.id])) };
  });

  writeRoute('delete', '/time-conditions/:id', { preHandler: requireWrite }, async (request) => {
    const row = db_.get('SELECT * FROM time_conditions WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Time condition not found');
    db_.run('DELETE FROM time_conditions WHERE id = ?', [row.id]);
    logEvent({ actor:   actorOf(request), action: 'telephony.time_condition_deleted', subject: String(row.number), ip: request.ip });
    return { ok: true };
  });

  // ----------------------------------------------------------------- calls --
  app.get('/calls', async (request) => {
    const limit = v.integer(request.query?.limit, { name: 'limit', min: 1, max: 200, required: false, fallback: 40 });
    // Older history is reachable page by page: a single fixed slice is why the
    // console looked like it had forgotten calls that were still in the log.
    const offset = v.integer(request.query?.offset, { name: 'offset', min: 0, max: 1_000_000, required: false, fallback: 0 });
    const direction = v.str(request.query?.direction, { name: 'direction', max: 12, required: false });
    const search = v.str(request.query?.q, { name: 'q', max: 60, required: false });
    // `recorded=1` narrows the list to the calls that have audio attached, so
    // the Recordings panel reads the same table as the call log.
    const recordedOnly = ['1', 'true', 'yes'].includes(String(request.query?.recorded || '').toLowerCase());
    const where = [];
    const params = [];
    if (recordedOnly) where.push("COALESCE(recording, '') <> ''");
    if (direction) {
      where.push('direction = ?');
      params.push(direction);
    }
    if (search) {
      where.push('(from_number LIKE ? OR to_number LIKE ? OR extension LIKE ?)');
      params.push(`%${search}%`, `%${search}%`, `%${search}%`);
    }
    const rows = db_.all(
      `SELECT * FROM calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const total =
      db_.get(`SELECT COUNT(*) AS n FROM calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`, params)?.n || 0;
    // Who answers a number is a routing fact, so it is read from the same rule
    // the dialplan was built from instead of being inferred from a call's
    // length. A call to an agent's number is labelled with that agent.
    const answering = answeringAgentsByNumber();
    return {
      total,
      hasMore: offset + rows.length < total,
      items: rows.map((c) => ({
        agent: agentByDigits(answering, c.to_number),
        id: c.id,
        callId: c.call_id,
        direction: c.direction,
        from: c.from_number ? formatNumber(c.from_number) : '',
        to: c.to_number ? formatNumber(c.to_number) : '',
        extension: c.extension,
        trunk: c.trunk,
        startedAt: c.started_at,
        answeredAt: c.answered_at,
        duration: c.duration,
        billsec: c.billsec,
        disposition: c.disposition,
        hangupCause: c.hangup_cause,
        recording: !!c.recording,
        audioUrl: c.recording ? `/api/calls/${c.id}/audio` : '',
      })),
      active: liveChannels().length,
      retention: callHistoryPolicyView(request.account),
    };
  });


  /**
   * The raw switch records behind one call.
   *
   * The row is the platform's reading of what happened; this is the evidence it
   * was read from. A blank caller or an odd direction can be checked against
   * what the switch actually sent, and the replay shows what those records say
   * when the ingest's own merge runs over them. Read-only: a repair still goes
   * through the audited path.
   */
  app.get('/calls/:id/legs', async (request) => {
    const row = db_.get('SELECT * FROM calls WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Call not found');
    const day = String(row.started_at || '').slice(0, 10) || '';
    const replay = replayCall(row.call_id, { day });
    return {
      call: { id: row.id, callId: row.call_id, direction: row.direction, startedAt: row.started_at },
      journaled: replay.journaled,
      ingressJournaled: replay.ingressJournaled,
      files: replay.files,
      replay: replay.replay,
      legs: replay.legs.map(({ file, received_at: receivedAt, event }) => ({
        file,
        receivedAt,
        uniqueid: event.Uniqueid || event.UniqueID || '',
        linkedid: event.Linkedid || '',
        channel: event.Channel || '',
        destinationChannel: event.DestinationChannel || '',
        context: event.DestinationContext || '',
        source: event.Source || '',
        destination: event.Destination || '',
        startTime: event.StartTime || '',
        answerTime: event.AnswerTime || '',
        endTime: event.EndTime || '',
        duration: Number(event.Duration) || 0,
        billsec: Number(event.BillableSeconds) || 0,
        disposition: event.Disposition || '',
        cause: event['Cause-txt'] || '',
      })),
    };
  });

  /** The policy, so the Calls screen can state it rather than imply it. */
  app.get('/calls/policy', async (request) => callHistoryPolicyView(request.account));

  app.get('/calls/stats', async () => {
    const since = new Date(Date.now() - 7 * 86400_000).toISOString();
    const today = new Date(Date.now() - 86400_000).toISOString();
    const one = (sql, params) => db_.get(sql, params) || {};
    const daily = db_.all(
      `SELECT substr(started_at, 1, 10) AS day, COUNT(*) AS total,
              SUM(CASE WHEN disposition = 'answered' THEN 1 ELSE 0 END) AS answered,
              SUM(billsec) AS seconds
         FROM calls WHERE started_at >= ? GROUP BY day ORDER BY day`,
      [since]
    );
    return {
      last24h: {
        total: one('SELECT COUNT(*) AS n FROM calls WHERE started_at >= ?', [today]).n || 0,
        answered: one("SELECT COUNT(*) AS n FROM calls WHERE started_at >= ? AND disposition = 'answered'", [today]).n || 0,
        missed:
          one(
            "SELECT COUNT(*) AS n FROM calls WHERE started_at >= ? AND disposition IN ('no-answer','busy','failed')",
            [today]
          ).n || 0,
        avgTalk: Math.round(one("SELECT AVG(billsec) AS n FROM calls WHERE started_at >= ? AND disposition = 'answered'", [today]).n || 0),
      },
      dispositions: db_
        .all("SELECT disposition, COUNT(*) AS n FROM calls WHERE started_at >= ? GROUP BY disposition", [since])
        .map((r) => ({ disposition: r.disposition, count: r.n })),
      daily: daily.map((d) => ({ day: d.day, total: d.total, answered: d.answered, seconds: d.seconds || 0 })),
    };
  });
}

/**
 * A code a condition may be dialled by.
 *
 * The number is the entry point in `internal`, so it shares one number space
 * with the lines and the IVRs. The generator would keep the line and drop the
 * condition — a condition nobody can reach — so the clash is refused while the
 * row is being made instead. Leading zeros are refused because the column is an
 * INTEGER: `0800` would be stored, and dialled, as `800`.
 */
function conditionNumber(raw, exceptId = '') {
  const text = String(raw ?? '').trim();
  if (!/^[1-9]\d{1,5}$/.test(text)) throw badRequest('number must be 2 to 6 digits, and cannot start with a zero');
  const number = Number(text);
  if (db_.get('SELECT id FROM time_conditions WHERE number = ? AND id <> ?', [number, exceptId])) {
    throw conflict(`Time condition ${number} already exists`);
  }
  if (db_.get('SELECT id FROM extensions WHERE extension = ?', [text])) {
    throw conflict(`Extension ${text} is already a phone`);
  }
  if (db_.get('SELECT id FROM ivr_flows WHERE extension = ?', [text])) {
    throw conflict(`An IVR already uses extension ${text}`);
  }
  return number;
}

/**
 * Ranges in the shape the dialplan writes.
 *
 * The generator skips a range it cannot read and says so in the apply result;
 * the row would then hold hours nobody honours, and the only sign of it is a
 * warning next to a successful apply. Both shapes are pinned here instead —
 * `HH:MM`, and the weekday names Asterisk takes.
 */
function normalizeRanges(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw badRequest('ranges must be a list of {days, start, end}');
  return input.map((range) => {
    const start = String(range?.start ?? '').trim();
    const end = String(range?.end ?? '').trim();
    const days = String(range?.days ?? '*').trim();
    if (!TIME_OF_DAY.test(start)) throw badRequest(`range start "${start}" is not HH:MM`);
    if (!TIME_OF_DAY.test(end)) throw badRequest(`range end "${end}" is not HH:MM`);
    if (!DAYS.test(days)) throw badRequest(`range days "${days}" are not weekday names like mon-fri or sat&sun`);
    return { days, start, end };
  });
}

/**
 * The zone a group names, or '' when `telephony.timezone` decides.
 *
 * Resolved through the same check the generator applies, so a name Asterisk
 * cannot read is refused here — while the operator is still on the screen —
 * instead of being dropped from the dialplan with a warning.
 */
function zoneFor(raw) {
  const value = String(raw ?? '').trim();
  if (!value || value.toLowerCase() === 'system') return '';
  const resolved = dialplanTimeZone(value);
  if (!resolved) throw badRequest(`${value} is not a timezone Asterisk can resolve`);
  return resolved;
}

/** The group a condition follows; null is a condition with no hours at all. */
function timeGroupId(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const id = v.str(raw, { name: 'timeGroupId', max: 64 });
  if (!db_.get('SELECT id FROM time_groups WHERE id = ?', [id])) throw notFound('Time group not found');
  return id;
}

/** Where a condition sends the call: a number in `internal`, or nothing. */
const dialTarget = (raw, name) => v.str(raw, { name, max: 6, required: false, pattern: /^\d{2,6}$/ });

function normalizeOptions(input) {
  const list = Array.isArray(input) ? input : safeParse(input);
  const seen = new Set();
  const out = [];
  for (const option of list.slice(0, 9)) {
    const digit = String(option?.digit ?? '').trim().slice(0, 1);
    const target = String(option?.target ?? '').trim().slice(0, 10);
    if (!/^[1-9]$/.test(digit) || !/^\d{2,6}$/.test(target)) continue;
    if (seen.has(digit)) continue;
    seen.add(digit);
    out.push({ digit, target, label: String(option?.label ?? '').slice(0, 60) });
  }
  return out;
}
