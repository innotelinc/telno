import { createHash, timingSafeEqual } from 'node:crypto';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { formatNumber, normalizeNumber } from '../lib/e164.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { sendAgentMail } from '../lib/agent-mail.js';
import { agentForKey, anyAgentKey } from '../lib/agent-keys.js';
import { includedMessages, messageUsageByNumber, usageView } from '../lib/ai-number-usage.js';
import { topupMessagesByNumber } from '../lib/text-topups.js';
import { sendSms } from '../lib/channels.js';
import { deleteMessage } from '../lib/sms.js';
import { isOptedOut } from '../lib/sms-optout.js';
import * as v from '../lib/validate.js';

/**
 * The voice agent's write surface: take a message, schedule a callback or an
 * appointment, and send a caller an email.
 *
 * These are the only public endpoints on the platform that create records and
 * send mail to an address the caller chooses, so they are key-protected rather
 * than anonymous: the Dograh tool holds `X-Telno-Agent-Key`, the platform holds
 * AGENT_TOOL_KEY, and an unset key disables the surface instead of opening it.
 * Everything else public here (directory search, plans) only reads.
 *
 * The AI Numbers tools are on the same key surface: the number assigned to an
 * AI agent is read, texted and cleaned up by the agent itself.
 */

const KEY_HEADER = 'x-telno-agent-key';

const expectedKey = () => {
  const key = String(config.agent.key || '');
  return key ? createHash('sha256').update(key).digest() : null;
};

const requireAgent = async (request) => {
  const expected = expectedKey();
  if (!expected) {
    throw new HttpError(503, 'agent_tools_unavailable', 'Agent tools are not configured on this install');
  }
  const given = createHash('sha256')
    .update(String(request.headers[KEY_HEADER] || ''))
    .digest();
  if (!timingSafeEqual(expected, given)) {
    throw new HttpError(401, 'unauthorized', 'A valid agent key is required');
  }
};

/**
 * The AI Numbers surface accepts the install key or a number's own key.
 *
 * A per-number key is deliberately not enough for the call tools above: those
 * mail an address a caller chose, and a customer's agent must not be able to
 * use the platform as a mail relay. Here it is the right credential — it is
 * what makes a sold number usable without handing out the install's secret.
 */
const requireAiNumberAgent = async (request) => {
  const global = String(config.agent.key || '');
  const given = String(request.headers[KEY_HEADER] || '');
  if (global) {
    const expected = createHash('sha256').update(global).digest();
    const hashed = createHash('sha256').update(given).digest();
    if (timingSafeEqual(expected, hashed)) {
      request.aiAgentScope = null;
      return;
    }
  }
  const scoped = agentForKey(given);
  if (scoped) {
    request.aiAgentScope = scoped;
    return;
  }
  if (!global && !anyAgentKey()) {
    throw new HttpError(503, 'agent_tools_unavailable', 'Agent tools are not configured on this install');
  }
  throw new HttpError(401, 'unauthorized', 'A valid agent key is required');
};

const agentConfig = { preHandler: requireAgent, config: { rateLimit: { max: 60, timeWindow: '1 hour' } } };
// A number assigned to an AI agent is read and written far more often than the
// call tools take a message: one agent may poll its inbox every minute.
const aiNumberConfig = { preHandler: requireAiNumberAgent, config: { rateLimit: { max: 600, timeWindow: '1 minute' } } };

/**
 * A number's own key only reaches that number.
 *
 * The install key has no scope and sees every AI Number, which is what the
 * operator console and the runtime need. A key issued to one customer is bound
 * to the persona it was issued for.
 */
const withinScope = (request, found) => {
  const scope = request.aiAgentScope;
  if (scope && scope.id !== found.agent.id) {
    throw forbidden('That key belongs to another AI Number');
  }
};

/**
 * The number an AI agent answers, by id or E.164.
 *
 * The AI Numbers product is exactly this join: a number with an active voice
 * agent attached. A number with no agent is somebody's desk line and is not
 * exposed through the agent surface.
 */
function aiNumber(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  const parsed = normalizeNumber(raw);
  const row = parsed.ok
    ? db_.get('SELECT * FROM numbers WHERE e164 = ?', [parsed.e164])
    : db_.get('SELECT * FROM numbers WHERE id = ?', [raw]);
  if (!row) return null;
  const agent = db_.get(
    "SELECT id, name, status FROM voice_agents WHERE number_id = ? AND status = 'active' ORDER BY name LIMIT 1",
    [row.id]
  );
  return agent ? { number: row, agent } : null;
}

const notifyEmail = () => String(config.agent.notifyEmail || config.notify.from || '');

const reference = (prefix, id) => `${prefix}-${String(id).slice(-6).toUpperCase()}`;

/**
 * The caller's name, when the agent wrote it into the transfer reason.
 *
 * The transfer tool asks for "Dana Whitfield, asking about porting a number",
 * name first because extension 103 hears that line as its caller ID, but the
 * handoff itself carries no name field. The clause before the first comma is
 * taken as the name only when it reads like one, so a reason that opens with
 * "Caller wants…" never turns into a person on the card.
 */
const NOT_NAMES = new Set(['caller', 'customer', 'client', 'person', 'someone', 'the', 'a', 'an']);

function callerNameFromReason(reason) {
  const [first = ''] = String(reason || '').split(',');
  const words = first.trim().split(/\s+/).filter(Boolean);
  if (!words.length || words.length > 4) return '';
  if (NOT_NAMES.has(words[0].toLowerCase())) return '';
  if (!words.every((word) => /^[A-Z][A-Za-z'’.\-]+$/.test(word))) return '';
  return words.join(' ');
}

/**
 * The reason as the card reads it.
 *
 * The agent is told to open with the caller's name, so the stored reason is
 * "Dana Whitfield, asking about porting a number". That name is the card's
 * title and avatar, and quoting it again underneath says it twice. When the
 * reason opens with the name the card is already showing, start at the request
 * instead; anything else is left exactly as the agent said it.
 */
function reasonWithoutName(reason, name) {
  const text = String(reason || '').trim();
  const prefix = `${String(name || '').trim()},`;
  if (!name || !text.toLowerCase().startsWith(prefix.toLowerCase())) return text;
  const rest = text.slice(prefix.length).trim().replace(/^[-–—:]\s*/, '');
  if (!rest) return text;
  return rest.charAt(0).toUpperCase() + rest.slice(1);
}

/**
 * The zone the business books in: `telephony.timezone`, the same setting the
 * switch's time conditions use. A plain "ten o'clock" from a caller means ten
 * here; only a time that carries its own offset is taken literally.
 */
function businessZone() {
  const stored = String(
    db_.get("SELECT value FROM settings WHERE key = 'telephony.timezone'")?.value || ''
  ).trim();
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: stored }).resolvedOptions().timeZone;
  } catch {
    return 'UTC';
  }
}

/**
 * A wall-clock time without an offset, read in `zone`.
 *
 * `new Date('2026-12-05T10:00')` would read it in the server's zone (UTC), which
 * is how a caller's 10 AM became 17:00Z on a call. Asking the zone to render the
 * guessed instant back and correcting by the difference settles both directions
 * of a daylight-saving change, so two passes are enough.
 */
function zonedInstant(local, zone) {
  const match = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(local);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match.map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, s || 0);
  let instant = asUtc;
  for (let pass = 0; pass < 2; pass += 1) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(instant));
    const value = (type) => Number(parts.find((part) => part.type === type)?.value);
    const rendered = Date.UTC(
      value('year'),
      value('month') - 1,
      value('day'),
      value('hour') % 24,
      value('minute'),
      value('second')
    );
    instant += asUtc - rendered;
  }
  return new Date(instant);
}

/** The date it is right now in `zone`, which is not always the server's date. */
function zoneDate(zone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = (type) => Number(parts.find((part) => part.type === type)?.value);
  return { year: value('year'), month: value('month'), day: value('day') };
}

/**
 * "tomorrow 10:00" as a wall-clock date and time on the office calendar.
 *
 * The model cannot know what today is, and asking it to do the arithmetic is
 * how "tomorrow at ten" became the day after tomorrow on a call placed at 6:41
 * pm Pacific: the run's clock is UTC, so its tomorrow was already the office's
 * today. The caller's word is taken as said and the calendar is resolved here.
 */
function relativeDay(text, zone) {
  const match = /^(today|tomorrow)\s+(?:at\s+)?(\d{1,2}):(\d{2})(?:\s*(Z|[+-]\d{2}:?\d{2}))?$/i.exec(text);
  if (!match) return null;
  const [, word, hours, minutes, offset] = match;
  const base = zoneDate(zone);
  const day = new Date(Date.UTC(base.year, base.month - 1, base.day));
  if (word.toLowerCase() === 'tomorrow') day.setUTCDate(day.getUTCDate() + 1);
  const date = day.toISOString().slice(0, 10);
  // A caller who names a zone keeps it: "tomorrow ten Pacific" is ten there.
  return `${date}T${String(Number(hours)).padStart(2, '0')}:${minutes}${offset || ''}`;
}

/** An instant the caller meant: in the future, and inside a year. */
function preferredInstant(raw, zone) {
  if (!raw) return null;
  const text = String(raw).trim();
  const resolved = relativeDay(text, zone) || text;
  const carriesOffset = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(resolved);
  const when = carriesOffset ? new Date(resolved) : zonedInstant(resolved, zone) || new Date(resolved);
  if (Number.isNaN(when.getTime())) throw badRequest('preferredAt must be an ISO 8601 date and time');
  if (when.getTime() < Date.now() - 60_000) throw badRequest('preferredAt must be in the future');
  if (when.getTime() > Date.now() + 366 * 24 * 60 * 60 * 1000) {
    throw badRequest('preferredAt must be within the next year');
  }
  return when.toISOString();
}

const localTime = (iso, zone) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(iso));

const whenText = (iso, zone) => (iso ? localTime(iso, zone) : 'as soon as possible');

function storeRequest(fields) {
  const id = newId(`${fields.kind.slice(0, 3)}_`);
  db_.run(
    `INSERT INTO agent_requests (id, kind, name, phone, email, company, subject, message, preferred_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      fields.kind,
      fields.name,
      fields.phone,
      fields.email,
      fields.company,
      fields.subject,
      fields.message,
      fields.preferredAt,
    ]
  );
  return id;
}

const recordNotification = (id, delivery) => {
  const note = delivery.delivered ? delivery.provider : `failed: ${delivery.error || 'unknown'}`;
  db_.run('UPDATE agent_requests SET notify = ? WHERE id = ?', [note, id]);
  return note;
};

const requestView = (row) => ({
  id: row.id,
  reference: reference(
    row.kind === 'message' ? 'MSG' : row.kind === 'appointment' ? 'APT' : 'CBK',
    row.id
  ),
  kind: row.kind,
  name: row.name,
  phone: row.phone,
  phoneDisplay: row.phone ? formatNumber(row.phone) : '',
  email: row.email,
  company: row.company,
  message: row.message,
  preferredAt: row.preferred_at,
  status: row.status,
  notify: row.notify,
  createdAt: row.created_at,
});

/** The staff inbox: what the agent filed, newest first. */
export async function agentAdminRoutes(app) {
  app.get(
    '/agent/requests',
    { preHandler: app.requireRole('owner', 'operator') },
    async (request) => {
      const kind = v.str(request.query?.kind, {
        name: 'kind',
        max: 20,
        required: false,
      });
      const limit = v.integer(request.query?.limit, {
        name: 'limit',
        min: 1,
        max: 200,
        required: false,
        fallback: 100,
      });
      const rows = kind
        ? db_.all(
            'SELECT * FROM agent_requests WHERE kind = ? ORDER BY created_at DESC LIMIT ?',
            [kind, limit]
          )
        : db_.all('SELECT * FROM agent_requests ORDER BY created_at DESC LIMIT ?', [limit]);
      const counts = Object.fromEntries(
        db_.all('SELECT kind, COUNT(*) AS n FROM agent_requests GROUP BY kind').map((row) => [
          row.kind,
          row.n,
        ])
      );
      return { items: rows.map(requestView), counts };
    }
  );

  /**
   * Clear the inbox: remove the requests the agent filed, and the handoffs the
   * page shows with them when no kind narrows it. Nothing else references
   * these rows, so they go rather than being hidden.
   */
  app.delete(
    '/agent/requests',
    { preHandler: app.requireRole('owner', 'operator') },
    async (request) => {
      const kind = v.str(request.query?.kind, {
        name: 'kind',
        max: 20,
        required: false,
      });
      if (kind && kind !== 'transfer' && !['message', 'callback', 'appointment'].includes(kind)) {
        throw badRequest('kind must be message, callback, appointment or transfer');
      }
      const deleted = db_.tx(() => {
        if (kind === 'transfer') {
          return db_.run("DELETE FROM events WHERE action = 'agent.transfer'").changes;
        }
        if (kind) {
          return db_.run('DELETE FROM agent_requests WHERE kind = ?', [kind]).changes;
        }
        const requests = db_.run('DELETE FROM agent_requests').changes;
        const transfers = db_.run("DELETE FROM events WHERE action = 'agent.transfer'").changes;
        return requests + transfers;
      });
      logEvent({
        actor: request.account?.email || 'staff',
        action: 'agent.requests_cleared',
        subject: kind || 'all',
        detail: JSON.stringify({ kind: kind || 'all', deleted }),
        ip: request.ip,
      });
      return { ok: true, deleted };
    }
  );

  /**
   * Handoffs to a person, newest first.
   *
   * A transfer is not a request the team has to answer — someone is on the
   * phone already — so it is not an `agent_requests` row. It is recorded as the
   * `agent.transfer` event for the same reason the other tools log one: the
   * audit trail and this list are the only place a handoff leaves a trace.
   */
  app.get(
    '/agent/transfers',
    { preHandler: app.requireRole('owner', 'operator') },
    async (request) => {
      const limit = v.integer(request.query?.limit, {
        name: 'limit',
        min: 1,
        max: 200,
        required: false,
        fallback: 100,
      });
      const rows = db_.all(
        "SELECT id, at, subject, detail FROM events WHERE action = 'agent.transfer' ORDER BY id DESC LIMIT ?",
        [limit]
      );
      return {
        items: rows.map((row) => {
          let detail = {};
          try {
            detail = JSON.parse(row.detail || '{}');
          } catch {
            /* an event written before the detail existed */
          }
          const phone = String(detail.phone || row.subject || '');
          const reason = String(detail.reason || '');
          const name = String(detail.name || callerNameFromReason(reason));
          return {
            id: `xfr_${row.id}`,
            name,
            phone,
            phoneDisplay: phone ? formatNumber(phone) : '',
            reason: reasonWithoutName(reason, name),
            callId: String(detail.callId || ''),
            createdAt: row.at,
          };
        }),
      };
    }
  );
}

export default async function agentRoutes(app) {
  /**
   * The numbers this install has assigned to AI agents.
   *
   * This is the read side of the AI Numbers subscription: an agent asks which
   * line is its own before it texts or checks its inbox, and gets the number,
   * the agent persona and the message count in one answer.
   */
  app.get('/ai-numbers', aiNumberConfig, async (request) => {
    const scope = request.aiAgentScope;
    const rows = db_.all(
      `SELECT n.id, n.e164, n.region, n.carrier, a.id AS agent_id, a.name AS agent_name,
              (SELECT COUNT(*) FROM messages m WHERE m.number_id = n.id) AS messages
         FROM voice_agents a
         JOIN numbers n ON n.id = a.number_id
        WHERE a.status = 'active'${scope ? ' AND a.id = ?' : ''}
        ORDER BY a.name`,
      scope ? [scope.id] : []
    );
    // The allowance travels with the list: an agent deciding whether to reply
    // should see the month's count, not only the size of its inbox.
    const allowance = includedMessages(db_.get("SELECT * FROM plans WHERE slug = 'ai-numbers'"));
    const usage = messageUsageByNumber(rows.map((row) => row.id));
    // An agent should see the allowance the customer actually has, including
    // any bundle bought for this month on its line.
    const topups = topupMessagesByNumber(rows.map((row) => row.id));
    return {
      items: rows.map((row) => ({
        id: row.id,
        e164: row.e164,
        region: row.region || '',
        carrier: row.carrier || '',
        agent: { id: row.agent_id, name: row.agent_name },
        messages: row.messages || 0,
        usage: usageView(usage.get(row.id), allowance + (topups.get(row.id) || 0)),
      })),
    };
  });

  /** The texts on an AI agent's number, newest first. */
  app.get('/ai-numbers/:id/messages', aiNumberConfig, async (request) => {
    const found = aiNumber(request.params.id);
    if (!found) throw notFound('No active AI agent answers that number');
    withinScope(request, found);
    const limit = v.integer(request.query?.limit, { name: 'limit', min: 1, max: 200, required: false, fallback: 50 });
    const items = db_
      .all('SELECT * FROM messages WHERE number_id = ? ORDER BY sent_at DESC LIMIT ?', [found.number.id, limit])
      .map((row) => ({
        id: row.id,
        channel: row.channel,
        direction: row.direction,
        from: row.from_e164,
        to: row.to_e164,
        body: row.body,
        status: row.status,
        sentAt: row.sent_at,
        providerId: row.provider_id || '',
      }));
    return {
      number: { id: found.number.id, e164: found.number.e164 },
      agent: { id: found.agent.id, name: found.agent.name },
      items,
    };
  });

  /**
   * Send a text from the AI agent's number.
   *
   * The STOP list is consulted before the row is written: a queued text the
   * carrier will deliver cannot be taken back, so refusing here is the only
   * thing that makes an opt-out real for an agent too.
   */
  app.post('/ai-numbers/:id/messages', aiNumberConfig, async (request, reply) => {
    const found = aiNumber(request.params.id);
    if (!found) throw notFound('No active AI agent answers that number');
    withinScope(request, found);
    const body = request.body || {};
    const parsed = normalizeNumber(v.str(body.to, { name: 'to', max: 40 }));
    if (!parsed.ok) throw badRequest(`to is not a valid number (${parsed.reason})`);
    if (isOptedOut(parsed.e164)) {
      throw conflict(`${parsed.e164} asked to stop receiving texts; clear the opt-out in Messages first`);
    }
    const text = v.str(body.body, { name: 'body', min: 1, max: 1600 });
    const id = newId('msg_');
    db_.run(
      `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status)
       VALUES (?, 'sms', 'outbound', ?, ?, ?, ?, 'queued')`,
      [id, found.number.id, found.number.e164, parsed.e164, text]
    );
    const sent = await sendSms({ to: parsed.e164, body: text, from: found.number.e164 });
    db_.run('UPDATE messages SET status = ?, provider_id = ? WHERE id = ?', [
      sent.delivered ? 'sent' : 'failed',
      sent.id || null,
      id,
    ]);
    logEvent({
      actor: `ai-agent:${found.agent.name}`,
      action: sent.delivered ? 'message.sent' : 'message.failed',
      subject: parsed.e164,
      detail: `sms from ${found.number.e164}${sent.provider ? ` via ${sent.provider}` : ''}${sent.delivered ? '' : `: ${sent.error}`}`,
      ip: request.ip,
    });
    if (!sent.delivered) {
      throw new HttpError(502, 'sms_not_sent', sent.error || 'The carrier did not accept the text', { id });
    }
    reply.status(201);
    return {
      message: {
        id,
        channel: 'sms',
        direction: 'outbound',
        from: found.number.e164,
        to: parsed.e164,
        body: text,
        status: 'sent',
      },
      provider: sent.provider || '',
    };
  });

  /**
   * Delete a text from the console and the carrier.
   *
   * The reply names the handset extensions that keep their own copy: a Yealink
   * offers no remote delete, and claiming otherwise would be a lie an operator
   * only discovers on the phone.
   */
  app.delete('/ai-numbers/messages/:id', aiNumberConfig, async (request) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Message not found');
    const found = row.number_id ? aiNumber(row.number_id) : null;
    if (!found) throw forbidden('That text is not on a number an AI agent answers');
    withinScope(request, found);
    return deleteMessage(row, { actor: 'ai-agent', ip: request.ip });
  });

  /** A message the agent took on a call: who called, and what they said. */
  app.post('/messages', agentConfig, async (request) => {
    const body = request.body || {};
    const name = v.str(body.name, { name: 'name', max: 120 });
    const parsed = normalizeNumber(v.str(body.phone, { name: 'phone', max: 40 }));
    if (!parsed.ok) throw badRequest(`phone is not a valid number (${parsed.reason})`);
    const email = v.email(body.email, { name: 'email', required: false });
    const company = v.str(body.company, { name: 'company', max: 120, required: false });
    const message = v.str(body.message, { name: 'message', max: 2000 });

    const id = storeRequest({
      kind: 'message',
      name,
      phone: parsed.e164,
      email,
      company,
      subject: '',
      message,
      preferredAt: null,
    });

    const delivery = await sendAgentMail({
      to: notifyEmail(),
      subject: `Phone message from ${name}`,
      text: [
        'A message was taken by the Telno voice assistant.',
        '',
        `Name: ${name}`,
        `Phone: ${parsed.e164}`,
        ...(email ? [`Email: ${email}`] : []),
        ...(company ? [`Company: ${company}`] : []),
        '',
        'Message:',
        message,
        '',
        `Reference: ${reference('MSG', id)}`,
        `Received: ${now()}`,
      ].join('\n'),
    });
    const notify = recordNotification(id, delivery);
    logEvent({
      actor: 'voice-agent',
      action: 'agent.message',
      subject: parsed.e164,
      detail: JSON.stringify({ id, notify }),
      ip: request.ip,
    });

    return {
      ok: true,
      reference: reference('MSG', id),
      emailed: delivery.delivered,
      provider: delivery.provider,
      message: delivery.delivered
        ? 'Message recorded and sent to the Telno team.'
        : 'Message recorded, but notifying the team failed.',
    };
  });

  /** A callback or an appointment, with an optional preferred time. */
  app.post('/appointments', agentConfig, async (request) => {
    const body = request.body || {};
    const kind = v.oneOf(body.kind || 'callback', ['callback', 'appointment'], 'kind');
    const name = v.str(body.name, { name: 'name', max: 120 });
    const parsed = normalizeNumber(v.str(body.phone, { name: 'phone', max: 40 }));
    if (!parsed.ok) throw badRequest(`phone is not a valid number (${parsed.reason})`);
    const email = v.email(body.email, { name: 'email', required: false });
    const notes = v.str(body.notes || body.message, { name: 'notes', max: 2000, required: false });
    const zone = businessZone();
    const preferredAt = preferredInstant(body.preferredAt || body.preferred_at, zone);

    const id = storeRequest({
      kind,
      name,
      phone: parsed.e164,
      email,
      company: '',
      subject: '',
      message: notes,
      preferredAt,
    });

    const delivery = await sendAgentMail({
      to: notifyEmail(),
      subject: `${kind === 'appointment' ? 'Appointment' : 'Callback'} request from ${name}`,
      text: [
        `A caller asked for a${kind === 'appointment' ? 'n appointment' : ' callback'}.`,
        '',
        `Name: ${name}`,
        `Phone: ${parsed.e164}`,
        ...(email ? [`Email: ${email}`] : []),
        `Preferred time: ${whenText(preferredAt, zone)}`,
        ...(notes ? ['', 'Notes:', notes] : []),
        '',
        `Reference: ${reference(kind === 'appointment' ? 'APT' : 'CBK', id)}`,
        `Received: ${now()}`,
      ].join('\n'),
    });
    const notify = recordNotification(id, delivery);
    logEvent({
      actor: 'voice-agent',
      action: `agent.${kind}`,
      subject: parsed.e164,
      detail: JSON.stringify({ id, preferredAt, zone, notify }),
      ip: request.ip,
    });

    return {
      ok: true,
      reference: reference(kind === 'appointment' ? 'APT' : 'CBK', id),
      kind,
      preferredAt,
      // What the caller agreed to, in the zone the team reads a clock in: the
      // agent reads this back out loud, so a wrong hour is caught on the call.
      preferredLocal: preferredAt ? localTime(preferredAt, zone) : null,
      timeZone: zone,
      emailed: delivery.delivered,
      provider: delivery.provider,
      message: delivery.delivered
        ? `${kind === 'appointment' ? 'Appointment' : 'Callback'} recorded and sent to the Telno team.`
        : `${kind === 'appointment' ? 'Appointment' : 'Callback'} recorded, but notifying the team failed.`,
    };
  });

  /** An email the caller asked to receive, sent from the Telno mailbox. */
  app.post('/email', agentConfig, async (request) => {
    const body = request.body || {};
    const to = v.email(body.to, { name: 'to' });
    const name = v.str(body.name, { name: 'name', max: 120, required: false });
    const subject = v.str(body.subject, {
      name: 'subject',
      max: 160,
      required: false,
      fallback: 'Information from Telno',
    });
    const message = v.str(body.message, { name: 'message', max: 2000 });

    const delivery = await sendAgentMail({
      to,
      subject,
      replyTo: notifyEmail(),
      text: [message, '', '—', 'Sent by the Telno voice assistant at your request.'].join('\n'),
    });

    logEvent({
      actor: 'voice-agent',
      action: 'agent.email',
      subject: to,
      detail: JSON.stringify({ name, provider: delivery.provider, delivered: delivery.delivered }),
      ip: request.ip,
    });

    if (!delivery.delivered) {
      throw new HttpError(502, 'email_not_delivered', 'The email could not be sent', {
        provider: delivery.provider,
        reason: delivery.error || delivery.fallbackError || '',
      });
    }

    return {
      ok: true,
      provider: delivery.provider,
      to,
      subject,
      message: 'Email sent.',
    };
  });

  /**
   * A caller being handed to a person, so the team can see what the handoff was
   * about and who was on the line. The transfer itself happens on the switch;
   * this only records it, and a transfer the platform never hears about still
   * rings the extension.
   */
  app.post('/transfers', agentConfig, async (request) => {
    const body = request.body || {};
    const reason = v.str(body.reason, { name: 'reason', max: 500 });
    const name = v.str(body.name, { name: 'name', max: 120, required: false });
    const callId = v.str(body.callId || body.call_id, {
      name: 'callId',
      max: 64,
      required: false,
    });
    const given = String(body.phone || '').trim();
    const parsed = given ? normalizeNumber(given) : { ok: false };
    const phone = parsed.ok ? parsed.e164 : '';

    logEvent({
      actor: 'voice-agent',
      action: 'agent.transfer',
      subject: phone,
      detail: JSON.stringify({ reason, name, phone, callId }),
      ip: request.ip,
    });

    return { ok: true, message: 'Handoff recorded.' };
  });
}
