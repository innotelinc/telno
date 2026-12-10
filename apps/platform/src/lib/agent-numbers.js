import { db_ } from '../db/index.js';

/**
 * Which numbers an agent answers, rather than merely holds a policy on.
 *
 * The dialplan, the console and the call history all have to agree about who
 * picked up, so the rule lives here once:
 *
 *  - An interview agent's DID is the interview. It answers whatever else is
 *    attached to the number.
 *  - A voice agent answers only a number nothing else answers. A number with an
 *    enabled extension, or with a second line claiming it, still rings the desk.
 *    There the agent is the line's recording policy, and the call belongs to
 *    the phone.
 *
 * That last point is a decision, not an accident: a persona is often attached
 * to an office DID only so the switch will record that line's calls, and
 * handing every call to the agent would silently retire the desk phone. An
 * operator who wants the agent to answer moves the line off the number.
 */
export function answeringAgents() {
  const rows = db_.all(
    `SELECT a.id, a.name, a.number_id, n.e164, 'interview' AS kind
       FROM interview_agents a
       JOIN numbers n ON n.id = a.number_id
      WHERE a.status = 'active'`
  );
  rows.push(
    ...db_.all(
      `SELECT a.id, a.name, a.number_id, n.e164, 'voice' AS kind
         FROM voice_agents a
         JOIN numbers n ON n.id = a.number_id
        WHERE a.status = 'active'
          AND n.id NOT IN (SELECT number_id FROM extensions WHERE number_id IS NOT NULL)
          AND n.id NOT IN (SELECT number_id FROM extension_numbers)
          AND n.id NOT IN (SELECT number_id FROM interview_agents WHERE status = 'active' AND number_id IS NOT NULL)`
    )
  );
  return rows;
}

export const agentKindLabel = (kind) => (kind === 'interview' ? 'Interview agent' : 'Voice agent');

/**
 * Agents that take a call once its line has rung out.
 *
 * A voice agent attached to a number with a line is that line's recording
 * policy: the desk gets first refusal. When the agent is also asked to cover
 * the missed call, the desk still rings first and the agent answers after it,
 * so the call history has to name the agent too — the caller did hear it.
 * These numbers are deliberately not part of `answeringAgents()`: nothing may
 * route the call straight to Stasis and skip the ring.
 */
export function coveringAgents() {
  return db_.all(
    `SELECT a.id, a.name, a.number_id, n.e164, 'voice' AS kind
       FROM voice_agents a
       JOIN numbers n ON n.id = a.number_id
      WHERE a.status = 'active'
        AND a.answer_unanswered = 1
        AND n.id NOT IN (SELECT number_id FROM interview_agents WHERE status = 'active' AND number_id IS NOT NULL)`
  );
}

/**
 * The ways a carrier and the CDR can spell one North American number: all
 * eleven digits, and the ten the trunk sometimes sends instead.
 */
export function dialledKeys(value) {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return [];
  return digits.length === 11 && digits.startsWith('1') ? [digits, digits.slice(1)] : [digits];
}

/** Every number an agent answers, keyed by the digits a call can arrive with. */
export function answeringAgentsByNumber() {
  const map = new Map();
  for (const row of answeringAgents()) {
    for (const key of dialledKeys(row.e164)) {
      map.set(key, { id: row.id, name: row.name, kind: row.kind, label: agentKindLabel(row.kind) });
    }
  }
  // A covering agent is only reached after the ring, and only when nothing
  // answers the number outright. Adding it to the same map is what lets the
  // call history name the agent a caller actually heard.
  for (const row of coveringAgents()) {
    for (const key of dialledKeys(row.e164)) {
      if (map.has(key)) continue;
      map.set(key, {
        id: row.id,
        name: row.name,
        kind: row.kind,
        label: 'Voice agent (after ring)',
        afterRing: true,
      });
    }
  }
  return map;
}

/** The agent that answered a dialled number, from a map built for the page. */
export function agentByDigits(map, value) {
  for (const key of dialledKeys(value)) {
    const hit = map.get(key);
    if (hit) return hit;
  }
  return null;
}

/** Whether this agent is the one that picks up its number, as the rule above says. */
export function agentAnswersNumber(row) {
  if (!row || row.status !== 'active' || !row.number_id) return false;
  return answeringAgents().some((agent) => agent.kind === 'voice' && agent.number_id === row.number_id);
}

/** Whether this agent is asked to take a call its line does not answer. */
export function agentCoversUnanswered(row) {
  if (!row || row.status !== 'active' || !row.number_id || !row.answer_unanswered) return false;
  return coveringAgents().some((agent) => agent.number_id === row.number_id);
}
