import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { db_ } from '../db/index.js';

/**
 * Per-number credentials for the AI Numbers surface.
 *
 * `AGENT_TOOL_KEY` is the install's key: it opens every agent tool, including
 * the ones that mail an address a caller chose, so it belongs to the operator
 * and to the runtime, not to a customer. An AI Number is sold to a customer who
 * has to be able to connect their own agent, so each number gets a credential of
 * its own: it opens that number's texts and nothing else.
 *
 * Only the hash is stored. The key is shown once, when it is issued, which is
 * what makes a leaked database useless for replaying a customer's line.
 */

const PREFIX = 'tnai_';

export const hashAgentKey = (key) => createHash('sha256').update(String(key || '')).digest('hex');

/** A new key, with the two values the row keeps: its hash and its last four. */
export function mintAgentKey() {
  const key = `${PREFIX}${randomBytes(24).toString('hex')}`;
  return { key, hash: hashAgentKey(key), hint: key.slice(-4) };
}

/** Whether any number has a key of its own — enough to tell 503 from 401. */
export const anyAgentKey = () =>
  !!db_.get("SELECT id FROM voice_agents WHERE agent_key_hash IS NOT NULL AND agent_key_hash != '' LIMIT 1");

/**
 * The AI agent a key belongs to, or null.
 *
 * Compared as hashes and in constant time per row. The table is a handful of
 * personas on any install, so a scan is cheaper than an index that would have
 * to be unique across a nullable column.
 */
export function agentForKey(key) {
  const given = String(key || '');
  if (!given) return null;
  const digest = Buffer.from(hashAgentKey(given), 'hex');
  const rows = db_.all(
    "SELECT id, name, number_id, agent_key_hash FROM voice_agents WHERE agent_key_hash IS NOT NULL AND agent_key_hash != ''"
  );
  for (const row of rows) {
    const stored = Buffer.from(String(row.agent_key_hash), 'hex');
    if (stored.length !== digest.length) continue;
    if (timingSafeEqual(stored, digest)) return { id: row.id, name: row.name, numberId: row.number_id };
  }
  return null;
}
