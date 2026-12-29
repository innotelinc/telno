import { config } from '../config.js';

/**
 * OnTrak is the family's operations console at ontrak.technology.
 *
 * The portal itself has no data API: it is a sign-in front door, a set of role
 * tiles, and one page that changes people. Everything it knows about accounts,
 * hosts and scans comes from OnTrak Sync, and the portal makes those changes
 * server-side with a deployment token. This module does the same thing from this
 * platform — read the account table and the Network's hosts, and make the same
 * role/active change — so an operator does not need a second tab, a second
 * session and a second audit trail for one identity change.
 *
 * Two rules are load-bearing here:
 *
 *  - The token never reaches a browser. Every function in this file runs on the
 *    server; the page only ever sees the account rows that come back.
 *  - OnTrak's refusal is passed through as its own sentence. "This is the last
 *    active administrator" is the one answer an operator has to be able to read,
 *    so it is never replaced with a status code.
 */

export const ROLES = ['STUDENT', 'INSTRUCTOR', 'TECHNICIAN', 'ANALYST', 'SYSADMIN', 'ADMIN'];

export class OntrakError extends Error {
  constructor(message, status = 502) {
    super(message);
    this.name = 'OntrakError';
    this.status = status;
  }
}

const text = (value) => String(value ?? '').trim();
const trimUrl = (value) => text(value).replace(/\/+$/, '');

const hostOf = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

/** The sentence OnTrak meant, whether it used `detail` or `problems`. */
export function refusalSentence(payload, fallback) {
  const detail = payload?.detail;
  if (typeof detail === 'string' && detail.trim()) return detail.trim();
  const problems = detail?.problems ?? payload?.problems;
  if (Array.isArray(problems) && problems.length) return problems.filter(Boolean).join('; ');
  if (typeof payload?.error === 'string' && payload.error.trim()) return payload.error.trim();
  return fallback;
}

/** One account row, in this console's shape, with no credential in it. */
export function accountView(row) {
  return {
    id: Number(row?.id) || 0,
    username: text(row?.username),
    displayName: text(row?.display_name ?? row?.displayName ?? row?.username),
    email: text(row?.email),
    role: text(row?.role).toUpperCase(),
    active: row?.active !== false,
    createdAt: text(row?.created_at ?? row?.createdAt),
  };
}

export function createOntrakClient(options = {}) {
  const portalUrl = trimUrl(options.portalUrl);
  const syncUrl = trimUrl(options.syncUrl);
  const syncToken = text(options.syncToken);
  const continuumUrl = trimUrl(options.continuumUrl);
  const continuumKey = text(options.continuumKey);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 8000;
  const fetchImpl = options.fetch || fetch;

  async function call(url, { method = 'GET', body, headers = {} } = {}) {
    if (!url) throw new OntrakError('No OnTrak address is configured for that request.', 503);
    let response;
    try {
      response = await fetchImpl(url, {
        method,
        // Redirects are not followed: a sign-in redirect is an answer, and
        // following it would turn a health check into a login attempt.
        redirect: 'manual',
        cache: 'no-store',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...headers,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      throw new OntrakError(
        timedOut
          ? `${hostOf(url)} did not answer within ${timeoutMs} ms.`
          : `${hostOf(url)} could not be reached: ${error?.message || 'no response'}.`
      );
    }
    return response;
  }

  const json = async (response) => {
    try {
      return await response.json();
    } catch {
      return null;
    }
  };

  /** What is configured, and nothing secret. Safe to send to a browser. */
  function view() {
    return {
      portalUrl,
      syncUrl,
      continuumUrl,
      roles: ROLES,
      tokenSet: Boolean(syncToken),
      continuumKeySet: Boolean(continuumKey),
      configured: {
        portal: Boolean(portalUrl),
        sync: Boolean(syncUrl && syncToken),
        continuum: Boolean(continuumUrl && continuumKey),
      },
    };
  }

  /**
   * The portal's own front door.
   *
   * Ask the public `/health` route rather than `/`: the dashboard sends a
   * signed-out browser to the sign-in gate, and the gate must not hide whether
   * the console is serving. The health route is the portal's own liveness
   * answer, so this check bypasses the gate without a session. A deployment
   * that predates that route still gets the redirect-aware `/` fallback.
   */
  async function portalStatus() {
    const started = performance.now();
    let response = await call(`${portalUrl}/health`);
    let payload = await json(response);
    if (response.status === 404) {
      response = await call(`${portalUrl}/`);
      payload = await json(response);
    }
    const redirected = response.status >= 300 && response.status < 400;
    const healthy = response.ok && (payload === null || payload.status === 'ok' || !payload.error);
    const reachable = healthy || redirected || response.status === 401 || response.status === 403;
    return {
      url: portalUrl,
      state: !reachable ? 'down' : healthy ? 'up' : 'sign-in',
      statusCode: response.status,
      latencyMs: Math.round(performance.now() - started),
      redirect: text(response.headers.get('location')).slice(0, 200),
      checkedAt: new Date().toISOString(),
    };
  }

  /** OnTrak Sync's own health, which the portal's dashboard also reads. */
  async function syncStatus() {
    const response = await call(`${syncUrl}/api/health`);
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `OnTrak Sync answered ${response.status} for its health check.`),
        response.status >= 500 ? 502 : response.status
      );
    }
    return {
      url: syncUrl,
      status: text(payload?.status) || 'unknown',
      scheduler: !!payload?.scheduler,
      hostsConfigured: Number(payload?.hosts_configured || 0),
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * The account table. Without the token this is not an error the page should
   * shout about — it is a deployment that has not been given the credential,
   * and it says so in a sentence.
   */
  async function listAccounts() {
    if (!syncToken) {
      return {
        items: [],
        reason:
          'This deployment has no ONTRAK_SYNC_API_TOKEN, so the platform cannot read the OnTrak account table. The portal can, because it holds the same token server-side.',
      };
    }
    const response = await call(`${syncUrl}/api/users`, { headers: { 'x-api-token': syncToken } });
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `OnTrak Sync refused the account list (${response.status}).`),
        response.status === 401 || response.status === 403 ? 502 : response.status
      );
    }
    const rows = Array.isArray(payload?.users) ? payload.users : [];
    return {
      items: rows.map(accountView).sort((a, b) => a.username.localeCompare(b.username)),
      reason: '',
    };
  }

  /**
   * The one write. It is deliberately narrow: a role and an active flag, never a
   * password and never a new account. Password and account creation stay in the
   * portal, where a person is looking at the form that does it.
   */
  async function updateAccount(id, patch = {}) {
    if (!syncToken) {
      throw new OntrakError(
        'This deployment has no ONTRAK_SYNC_API_TOKEN, so a role or status change cannot be made.',
        503
      );
    }
    const target = text(id);
    if (!/^\d+$/.test(target)) throw new OntrakError('An OnTrak account id is numeric.', 400);

    const body = {};
    if (patch.role !== undefined) {
      const role = text(patch.role).toUpperCase();
      if (!ROLES.includes(role)) throw new OntrakError(`role must be one of ${ROLES.join(', ')}`, 400);
      body.role = role;
    }
    if (patch.active !== undefined) {
      if (typeof patch.active !== 'boolean') throw new OntrakError('active must be true or false', 400);
      body.active = patch.active;
    }
    if (!Object.keys(body).length) {
      throw new OntrakError('nothing to change: send a role, an active flag, or both', 400);
    }

    const response = await call(`${syncUrl}/api/users/${target}`, {
      method: 'PUT',
      headers: { 'x-api-token': syncToken },
      body,
    });
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `OnTrak Sync refused the change (${response.status}).`),
        response.status
      );
    }
    return accountView(payload);
  }

  /** The Network's hosts, as far as Sync will show them. */
  async function listHosts() {
    if (!syncToken) {
      return { items: [], reason: 'This deployment has no ONTRAK_SYNC_API_TOKEN, so hosts cannot be listed.' };
    }
    const response = await call(`${syncUrl}/api/hosts`, { headers: { 'x-api-token': syncToken } });
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `OnTrak Sync refused the host list (${response.status}).`),
        response.status === 401 || response.status === 403 ? 502 : response.status
      );
    }
    const rows = Array.isArray(payload?.hosts) ? payload.hosts : [];
    return {
      items: rows.slice(0, 200).map((row) => ({
        name: text(row?.name ?? row?.host),
        address: text(row?.address ?? row?.ip ?? row?.hostname),
        os: text(row?.os ?? row?.platform ?? row?.distro),
        status: text(row?.status ?? row?.state),
        lastSeen: text(row?.last_seen ?? row?.last_seen_at ?? row?.seen_at),
      })),
      reason: '',
    };
  }

  /**
   * One read against Sync, with the sentence OnTrak meant on a refusal.
   *
   * The two list functions above answer a missing token as a sentence rather
   * than an error, because a page can still be useful without it. The inventory
   * cannot: it exists only to be recorded, so it refuses loudly instead of
   * recording an empty estate as if it were a fact.
   */
  async function syncGet(path) {
    if (!syncToken) {
      throw new OntrakError(
        'This deployment has no OnTrak service token, so OnTrak Sync cannot be read for an inventory.',
        503
      );
    }
    const response = await call(`${syncUrl}${path}`, { headers: { 'x-api-token': syncToken } });
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `OnTrak Sync refused the inventory read (${response.status}).`),
        response.status === 401 || response.status === 403 ? 502 : response.status
      );
    }
    return payload;
  }

  /**
   * Pass 1 of the staged upgrade: a read-only inventory of the estate, taken
   * from OnTrak Sync rather than from the .21 database.
   *
   * It is deliberately GET-only. Nothing here can change a host, a target or an
   * approval; the one thing it produces is a snapshot that can be compared later
   * and recorded as evidence. Findings are counted, not carried: 1,900 rows of
   * them would bloat the ledger entry that is meant to be a summary.
   */
  async function inventory() {
    const [summary, hostsPayload, targetsPayload, findingsPayload] = await Promise.all([
      syncGet('/api/summary'),
      syncGet('/api/hosts'),
      syncGet('/api/targets'),
      syncGet('/api/findings'),
    ]);

    const targets = Array.isArray(targetsPayload?.targets) ? targetsPayload.targets : [];
    const counts = new Map();
    for (const target of targets) {
      const host = text(target?.host) || 'unassigned';
      const bucket = counts.get(host) || { host, targets: 0, failed: 0 };
      bucket.targets += 1;
      if (Number(target?.failed) > 0) bucket.failed += 1;
      counts.set(host, bucket);
    }

    const rows = Array.isArray(hostsPayload?.hosts) ? hostsPayload.hosts : [];
    const hosts = rows.map((row) => {
      const name = text(row?.name ?? row?.host);
      const bucket = counts.get(name);
      return {
        name,
        address: text(row?.address ?? row?.ip ?? row?.hostname),
        targets: bucket?.targets || 0,
        failed: bucket?.failed || 0,
      };
    });

    const number = (value) => Number.isFinite(Number(value)) ? Number(value) : 0;
    return {
      generatedAt: new Date().toISOString(),
      source: syncUrl,
      counts: {
        hosts: number(summary?.hosts) || rows.length,
        reachable: number(summary?.reachable),
        targets: number(summary?.targets) || targets.length,
        unscanned: number(summary?.unscanned),
        pending: number(summary?.pending),
        approved: number(summary?.approved),
        failed: number(summary?.failed),
        security: number(summary?.security),
        unknown: number(summary?.unknown),
        staleFailures: number(summary?.stale_failures),
        rebootRequired: number(summary?.reboot_required),
        findings: number(findingsPayload?.count),
      },
      hosts,
    };
  }

  /** The sentence an inventory is recorded under: counts, not a data dump. */
  function inventorySummary(snapshot, actor) {
    const c = snapshot.counts;
    return (
      `Read-only inventory by ${actor}: ${c.hosts} hosts (${c.reachable} reachable), ${c.targets} targets, ` +
      `${c.findings} findings, ${c.failed} failed, ${c.staleFailures} stale, ${c.pending} pending approvals. ` +
      'Taken through OnTrak Sync; nothing on the .21 instance was written.'
    );
  }

  /** The Continuum ledger, when this deployment has one staged. */
  async function continuumStatus() {
    if (!continuumUrl) return null;
    const response = await call(`${continuumUrl}/api/health`);
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(`The Continuum ledger answered ${response.status}.`, response.status >= 500 ? 502 : response.status);
    }
    return {
      url: continuumUrl,
      ok: !!payload?.ok,
      entries: Number(payload?.entries || 0),
      chain: payload?.chain || null,
      writable: Boolean(continuumKey),
    };
  }

  async function listEvidence(limit = 50) {
    if (!continuumUrl) {
      return {
        items: [],
        chain: null,
        reason: 'No ONTRAK_CONTINUUM_URL is configured, so there is no ledger to read yet.',
      };
    }
    const count = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const response = await call(`${continuumUrl}/api/ledger?limit=${count}`);
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `The Continuum ledger refused the read (${response.status}).`),
        response.status
      );
    }
    return { items: Array.isArray(payload?.items) ? payload.items : [], chain: payload?.chain || null, reason: '' };
  }

  /**
   * Append evidence. This is the write that makes the account change auditable
   * outside this platform's own event table: the ledger's entry commits to the
   * hash of the one before it, so removing it is detectable.
   */
  async function appendEvidence({ kind = 'evidence', subject, summary, actor = 'platform' } = {}) {
    if (!continuumUrl || !continuumKey) {
      throw new OntrakError(
        'No ONTRAK_CONTINUUM_URL and ONTRAK_CONTINUUM_KEY are configured, so evidence cannot be written.',
        503
      );
    }
    const body = {
      kind: text(kind) || 'evidence',
      subject: text(subject),
      summary: text(summary),
      actor: text(actor) || 'platform',
    };
    if (!body.subject || !body.summary) {
      throw new OntrakError('subject and summary are required', 400);
    }
    const response = await call(`${continuumUrl}/api/ledger`, {
      method: 'POST',
      headers: { 'x-continuum-key': continuumKey },
      body,
    });
    const payload = await json(response);
    if (!response.ok) {
      throw new OntrakError(
        refusalSentence(payload, `The Continuum ledger refused the entry (${response.status}).`),
        response.status
      );
    }
    return { entry: payload?.entry || null, chain: payload?.chain || null };
  }

  return {
    view,
    portalStatus,
    syncStatus,
    listAccounts,
    updateAccount,
    listHosts,
    inventory,
    inventorySummary,
    continuumStatus,
    listEvidence,
    appendEvidence,
  };
}

let cached = null;

/**
 * The client this deployment is configured for.
 *
 * A caller may hand in overrides — the route does, for the values that can also
 * live in the vault, so a token saved in Settings takes effect on the next
 * request instead of the next restart. Without overrides the client is built
 * once per process.
 */
export function ontrakClient(overrides = null) {
  if (!overrides && cached) return cached;
  const settings = { ...(config.ontrak || {}), ...(overrides || {}) };
  const client = createOntrakClient({
    portalUrl: settings.portalUrl,
    syncUrl: settings.syncUrl,
    syncToken: settings.syncToken,
    continuumUrl: settings.continuumUrl,
    continuumKey: settings.continuumKey,
    timeoutMs: settings.timeoutMs,
  });
  if (!overrides) cached = client;
  return client;
}
