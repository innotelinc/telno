/**
 * Telno is where a number exists; Faxline is where it sends and receives.
 *
 * Before this, Faxline kept its own inventory and Telno kept another, so the
 * same DID could be "provisioned" twice with different capabilities and neither
 * side was authoritative. The registry owns the row now: this module asks Telno
 * which DIDs are fax-capable and maps them into the shape the workspace renders,
 * so the numbers page and the composer cannot disagree with the console.
 *
 * The token is not a session: it is the console's proof that a request came
 * through its own proxy rather than off the LAN.
 */

const TELNO_URL = (process.env.TELNO_URL || 'http://127.0.0.1:8080').replace(/\/+$/, '');
const TOKEN = process.env.FAXLINE_TOKEN || '';
const CACHE_MS = Number(process.env.TELNO_CACHE_MS) || 10_000;

let cache = { at: 0, numbers: [], reachable: false, error: '' };

/** Telno's row → the fields this workspace already renders. */
export function fromTelno(row, { isDefault = false } = {}) {
  const number = row.e164 || row.number || '';
  const mode = row.faxMode || row.fax_mode || 'fax';
  return {
    // The console's id, so a link back and a re-read agree on one row.
    id: row.id || number,
    number,
    label: row.label || 'Telno number',
    region: row.region || '',
    country: row.country || '',
    // 'auto' answers voice and hands T.38 to the fax receiver, so it can send
    // and receive; a fax-only DID is still a full two-way fax line.
    capabilities: ['send', 'receive'],
    status: row.status === 'active' ? 'active' : 'paused',
    monthly_cents: Number(row.monthlyCostCents ?? row.monthly_cost_cents ?? 0) || 0,
    inbound_count: Number(row.inboundCount ?? row.inbound_count ?? 0) || 0,
    is_default: isDefault,
    fax_mode: mode,
    source: 'telno',
  };
}

export async function telnoNumbers({ maxAgeMs = CACHE_MS } = {}) {
  if (Date.now() - cache.at < maxAgeMs) return cache;
  try {
    const response = await fetch(`${TELNO_URL}/api/faxline/numbers`, {
      headers: { accept: 'application/json', 'x-faxline-token': TOKEN },
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) throw new Error(`Telno answered ${response.status}`);
    const body = await response.json();
    const rows = Array.isArray(body?.numbers) ? body.numbers : [];
    cache = { at: Date.now(), numbers: rows.map((row) => fromTelno(row)), reachable: true, error: '' };
  } catch (error) {
    // Keep serving the last good list: a console deploy must not empty the
    // composer, but the caller needs to know the list is stale.
    cache = { ...cache, at: Date.now(), error: error.message };
  }
  return cache;
}

/**
 * Remove a received fax at the console.
 *
 * An inbound fax exists in both databases, so a delete has to reach both. The
 * workspace calls this first and only forgets its own row when the console has
 * agreed; the next sync would otherwise import the fax again.
 */
export async function deleteInboundFax(ref) {
  const response = await fetch(`${TELNO_URL}/api/faxline/inbound/${encodeURIComponent(ref)}`, {
    method: 'DELETE',
    headers: { accept: 'application/json', 'x-faxline-token': TOKEN },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`the console answered ${response.status}`);
  return true;
}

/**
 * Remove an outbound fax at the console, for a delete made here.
 *
 * The console owns the row; forgetting it here alone would copy it back on the
 * next outbound sync, so the console goes first and the local row follows.
 */
export async function deleteOutboundFax(ref) {
  const response = await fetch(`${TELNO_URL}/api/faxline/outbound/${encodeURIComponent(ref)}`, {
    method: 'DELETE',
    headers: { accept: 'application/json', 'x-faxline-token': TOKEN },
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error(`the console answered ${response.status}`);
  return true;
}

/** The workspace's numbers, with the default marked the way the composer expects. */
export async function faxNumbers(preferredId = '') {
  const { numbers, reachable, error } = await telnoNumbers();
  const list = numbers.map((row) => ({ ...row, is_default: row.id === preferredId }));
  if (list.length && !list.some((row) => row.is_default)) list[0].is_default = true;
  return { numbers: list, reachable, error };
}
