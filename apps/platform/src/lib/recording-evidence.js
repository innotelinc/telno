/**
 * The recording override, written into the Continuum ledger.
 *
 * The switch and every report that was recorded under it already live in this
 * platform's own tables and audit log. The ledger is the copy that sits outside
 * the deployment: it commits each entry to the hash of the one before it, so a
 * decision about a recording cannot be quietly edited out of the history that
 * names it. Two moments are worth evidencing:
 *
 *   - the switch itself moving, with the operator and the new state, and
 *   - a graded report whose recording was kept because of the override.
 *
 * Evidence is never a condition for the action. An install with no Continuum
 * staged still turns the switch and still saves the report; the caller is told
 * that the ledger entry was not written, and by whom the decision is remembered
 * in the platform's own audit table either way.
 */
import { config } from '../config.js';
import { getSecret } from './vault.js';
import { ontrakClient } from './ontrak.js';

export async function recordOverrideEvidence({ subject, summary, actor = 'platform' } = {}) {
  const settings = config.ontrak || {};
  const client = ontrakClient({
    ...settings,
    // Same two places the OnTrak page reads: the deployment's environment
    // first, then the vault, so a key saved in Settings works without a restart.
    syncToken: settings.syncToken || getSecret('ONTRAK_SYNC_API_TOKEN'),
    continuumKey: settings.continuumKey || getSecret('ONTRAK_CONTINUUM_KEY'),
  });
  try {
    const result = await client.appendEvidence({
      kind: 'recording_override',
      subject,
      summary,
      actor,
    });
    return { evidenced: true, entry: result.entry || null, note: '' };
  } catch (error) {
    return { evidenced: false, entry: null, note: error.message };
  }
}

/** The sentence an override is evidenced under, in one place for both callers. */
export function overrideEvidenceSummary({ scope, actor, at, call }) {
  const who = actor ? ` set by ${actor}` : '';
  const when = at ? ` at ${at}` : '';
  const which = scope === 'agent' ? 'this agent’s override' : 'the platform-wide switch';
  return `${which}${who}${when} kept the recording after a refusal${call ? ` on ${call}` : ''}; the caller was told the call was still being recorded.`;
}
