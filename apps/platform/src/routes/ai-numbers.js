import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { formatNumber } from '../lib/e164.js';
import { badRequest, conflict, notFound } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { phoneTextsToken, phoneTextsUrl } from '../lib/phone-texts.js';
import * as v from '../lib/validate.js';
import { mintAgentKey } from '../lib/agent-keys.js';
import { includedMessages, messageUsageByNumber, usageHistory, usageView } from '../lib/ai-number-usage.js';
import { topupMessagesByNumber } from '../lib/text-topups.js';
import { alertHistory, usageBanner } from '../lib/usage-alerts.js';

/**
 * AI Numbers in the console.
 *
 * The subscription sells a DID that belongs to an AI agent. The join already
 * existed — `voice_agents.number_id` — but nothing in the console spoke about it
 * as a product: an operator could attach a number while editing an agent and
 * would not know what that bought, what the agent could do with it, or how to
 * point an MCP client at it.
 *
 * This surface is that missing half: the numbers that are AI Numbers, the one
 * step that makes a spare DID one, and the client configuration that lets the
 * agent read and send texts on it. The agent's own tools live on the
 * key-protected public surface (`/api/public/agent/ai-numbers`); this is the
 * staff view of the same join.
 */

/** Where the MCP server lives inside the image — the path a client registers. */
const MCP_ARG = '/app/mcp/ai-numbers.js';

const itemView = (row) => ({
  id: row.id,
  e164: row.e164,
  display: formatNumber(row.e164),
  region: row.region || '',
  carrier: row.carrier || '',
  status: row.status,
  agent: { id: row.agent_id, name: row.agent_name, status: row.agent_status },
  texts: row.texts || 0,
  lastTextAt: row.last_text_at || null,
  // The last four characters of the number's own key, or '' when it has none.
  // The key itself is not stored in a readable form and is shown only once.
  keyHint: row.agent_key_hint || '',
});

const assigned = (allowance = 0) => {
  const rows = db_.all(
    `SELECT n.id, n.e164, n.region, n.carrier, n.status,
            a.id AS agent_id, a.name AS agent_name, a.status AS agent_status, a.agent_key_hint,
            (SELECT COUNT(*) FROM messages m WHERE m.number_id = n.id) AS texts,
            (SELECT MAX(sent_at) FROM messages m WHERE m.number_id = n.id) AS last_text_at
       FROM voice_agents a
       JOIN numbers n ON n.id = a.number_id
      ORDER BY n.e164`
  );
  // One query for every line: the meter is per month, while `texts` above is
  // the whole inbox the page opens on. Texts bought for the month raise the
  // allowance on that line, and the warnings already sent for it travel with
  // the row so support can see what the customer was told.
  const ids = rows.map((row) => row.id);
  const usage = messageUsageByNumber(ids);
  const topups = topupMessagesByNumber(ids);
  return rows.map((row) => {
    const view = usageView(usage.get(row.id), allowance + (topups.get(row.id) || 0));
    return {
      ...itemView(row),
      usage: view,
      banner: usageBanner(view),
      alerts: alertHistory(row.id, 6),
    };
  });
};

const available = () =>
  db_
    .all(
      `SELECT n.id, n.e164, n.region, n.carrier, n.status,
              (SELECT name FROM voice_agents WHERE number_id = n.id ORDER BY name LIMIT 1) AS voice_agent_name,
              (SELECT name FROM interview_agents WHERE number_id = n.id ORDER BY name LIMIT 1) AS interview_agent_name
         FROM numbers n
        WHERE n.status != 'retired'
        ORDER BY n.e164
        LIMIT 300`
    )
    .filter((row) => !row.voice_agent_name && !row.interview_agent_name)
    .map((row) => ({
      id: row.id,
      e164: row.e164,
      display: formatNumber(row.e164),
      region: row.region || '',
      carrier: row.carrier || '',
      status: row.status,
    }));

const item = (agentId) =>
  assigned().find((row) => row.agent.id === agentId) || null;

export default async function aiNumbersRoutes(app) {
  const staff = { preHandler: app.requireRole('owner', 'operator') };

  /**
   * The AI Numbers, the spare DIDs that could become one, and what an MCP
   * client needs to reach the agent surface.
   *
   * The key itself is not in this answer: it is the write credential for every
   * agent tool, so it is read separately and only by an owner.
   */
  app.get('/ai-numbers', staff, async () => {
    const planRow = db_.get("SELECT * FROM plans WHERE slug = 'ai-numbers'");
    const allowance = includedMessages(planRow);
    const items = assigned(allowance);
    const history = usageHistory(items.map((row) => row.id));
    const totals = items.reduce(
      (sum, row) => ({
        sent: sum.sent + row.usage.sent,
        received: sum.received + row.usage.received,
        total: sum.total + row.usage.total,
      }),
      { sent: 0, received: 0, total: 0 }
    );
    return {
      items,
      available: available(),
      plan: {
        slug: 'ai-numbers',
        name: planRow?.name || 'AI Numbers',
        priceCents: planRow?.price_cents ?? 3900,
        currency: planRow?.currency || 'USD',
        interval: planRow?.interval || 'month',
        includedMessages: allowance,
      },
      // The allowance is per line, but the console's first question is how much
      // of the bundle the whole account has used this month.
      usage: usageView(totals, allowance),
      // Lines close to (or past) their allowance, for the page's own banner. It
      // is filtered here so the on-screen warning follows the same switch the
      // portal does.
      banners: items
        .filter((row) => row.banner)
        .map((row) => ({ ...row.banner, numberId: row.id, number: row.display })),
      history,
      mcp: {
        command: 'node',
        args: [MCP_ARG],
        baseUrl: String(config.publicUrl || '').replace(/\/+$/, ''),
        hasKey: !!String(config.agent.key || ''),
      },
      phone: {
        url: phoneTextsToken() ? phoneTextsUrl() : '',
        configured: !!phoneTextsToken(),
      },
    };
  });

  /** The agent key, for the owner pasting a client configuration. */
  app.get('/ai-numbers/key', { preHandler: app.requireRole('owner') }, async () => ({
    key: String(config.agent.key || ''),
    configured: !!String(config.agent.key || ''),
  }));

  /**
   * Make a spare DID an AI Number: a new active persona on that line.
   *
   * One step on purpose. Attaching an existing agent is what the Voice agents
   * editor is for; the product's onboarding question is "which number, and what
   * should it be called", and a draft the customer has to remember to activate
   * would leave a number that answers nothing.
   */
  app.post('/ai-numbers', staff, async (request, reply) => {
    const body = request.body || {};
    const raw = v.str(body.numberId, { name: 'numberId', max: 60 });
    const number = db_.get('SELECT * FROM numbers WHERE id = ? OR e164 = ?', [raw, raw]);
    if (!number) throw notFound('Number not found');
    if (number.status === 'retired') throw conflict(`${number.e164} is retired and cannot answer`);

    const onVoice = db_.get('SELECT id, name FROM voice_agents WHERE number_id = ?', [number.id]);
    if (onVoice) throw conflict(`${formatNumber(number.e164)} is already an AI Number (${onVoice.name})`);
    const onInterview = db_.get('SELECT id, name FROM interview_agents WHERE number_id = ?', [number.id]);
    if (onInterview) {
      throw conflict(`${formatNumber(number.e164)} is assigned to the interview agent ${onInterview.name}`);
    }

    const display = formatNumber(number.e164);
    const baseName = v.str(body.name, { name: 'name', max: 80, required: false }) || `AI agent ${display}`;
    let name = baseName;
    for (let n = 2; db_.get('SELECT id FROM voice_agents WHERE name = ?', [name]); n += 1) {
      name = `${baseName.slice(0, 74)} ${n}`;
    }

    const greeting =
      v.str(body.greeting, { name: 'greeting', max: 600, required: false }) ||
      'Thanks for calling. This is the AI assistant — how can I help?';

    const id = newId('vag_');
    // The number is sold with a credential of its own; it is returned once, in
    // the reply that created it, and never again.
    const minted = mintAgentKey();
    db_.run(
      `INSERT INTO voice_agents (id, name, voice, language, model, greeting, prompt, number_id, status,
                                 record_inbound, record_outbound, agent_key_hash, agent_key_hint)
       VALUES (?, ?, ?, ?, ?, ?, '', ?, 'active', 0, 0, ?, ?)`,
      [
        id,
        name,
        v.str(body.voice, { name: 'voice', max: 40, required: false, fallback: 'aria' }),
        v.str(body.language, { name: 'language', max: 16, required: false, fallback: 'en-US' }),
        'telno-voice-1',
        greeting,
        number.id,
        minted.hash,
        minted.hint,
      ]
    );
    logEvent({
      actor: request.account?.email || 'console',
      action: 'ai_number.assigned',
      subject: number.e164,
      detail: `${name} answers ${display}`,
      ip: request.ip,
    });
    reply.status(201);
    return { item: item(id), items: assigned(), available: available(), key: minted.key };
  });

  /**
   * Issue a new key for one AI Number.
   *
   * Rotation is the same call as issue: the old key stops working the moment
   * the hash is replaced, which is exactly what a customer who thinks a key
   * leaked needs. The plaintext is in the answer and nowhere else.
   */
  app.post('/ai-numbers/:agentId/key', { preHandler: app.requireRole('owner') }, async (request) => {
    const agent = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.agentId]);
    if (!agent) throw notFound('AI agent not found');
    if (!agent.number_id) throw badRequest('That agent is not attached to a number');
    const minted = mintAgentKey();
    db_.run('UPDATE voice_agents SET agent_key_hash = ?, agent_key_hint = ?, updated_at = ? WHERE id = ?', [
      minted.hash,
      minted.hint,
      now(),
      agent.id,
    ]);
    logEvent({
      actor: request.account?.email || 'console',
      action: 'ai_number.key_issued',
      subject: agent.name,
      detail: `new key ending ${minted.hint}`,
      ip: request.ip,
    });
    return { agentId: agent.id, key: minted.key, hint: minted.hint, items: assigned() };
  });

  /**
   * Release a number from its agent.
   *
   * The persona is kept and paused rather than deleted: its script may have
   * been written by hand, and a released number is a change of assignment, not a
   * reason to throw the work away. The Voice agents page still lists it.
   */
  app.delete('/ai-numbers/:agentId', staff, async (request) => {
    const agent = db_.get('SELECT * FROM voice_agents WHERE id = ?', [request.params.agentId]);
    if (!agent) throw notFound('AI agent not found');
    if (!agent.number_id) throw badRequest('That agent is not attached to a number');
    const number = db_.get('SELECT e164 FROM numbers WHERE id = ?', [agent.number_id]);
    db_.run(
      "UPDATE voice_agents SET number_id = NULL, status = 'paused', updated_at = ? WHERE id = ?",
      [now(), agent.id]
    );
    logEvent({
      actor: request.account?.email || 'console',
      action: 'ai_number.released',
      subject: number?.e164 || agent.number_id,
      detail: `${agent.name} released`,
      ip: request.ip,
    });
    return {
      released: true,
      agentId: agent.id,
      e164: number?.e164 || '',
      items: assigned(),
      available: available(),
    };
  });
}
