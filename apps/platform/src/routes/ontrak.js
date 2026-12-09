import { logEvent } from '../lib/audit.js';
import { isCallHistoryAdmin } from '../lib/call-history.js';
import { HttpError, forbidden } from '../lib/errors.js';
import { OntrakError, ontrakClient } from '../lib/ontrak.js';
import { getSecret } from '../lib/vault.js';
import { config } from '../config.js';
import * as v from '../lib/validate.js';

/**
 * OnTrak, as one page of this console.
 *
 * The portal at ontrak.technology is the family's front door and its people
 * page is the only place an account is changed. This route does what that page
 * does — read the account table, write a role or an active flag — with the same
 * service token, held server-side, and it records every write twice: once in
 * this platform's audit table and once as evidence in the Continuum ledger when
 * one is staged.
 *
 * Reads are staff-wide. Writes are not: the three identities named in the
 * call-history policy are the only ones who may change an OnTrak account from
 * here, because an account change on the OnTrak side is an identity change on
 * the network side, and this platform's standing rule is that those stay with
 * the administrator who owns them.
 */

/** Turn an OnTrak refusal into this API's own error shape, sentence intact. */
function fail(error) {
  if (!(error instanceof OntrakError)) throw error;
  const status = error.status >= 400 && error.status < 600 ? error.status : 502;
  throw new HttpError(status, status >= 500 ? 'ontrak_unavailable' : 'ontrak_refused', error.message);
}

/**
 * The client for this request.
 *
 * The service token is checked in two places, in this order: the deployment's
 * environment, then the vault. The vault is the one an operator can use without
 * a redeploy, and it is also where the portal's own token already lives on this
 * estate — but the environment wins so a deployment can pin a credential without
 * it being editable from a browser session.
 */
function client() {
  const settings = config.ontrak || {};
  return ontrakClient({
    ...settings,
    syncToken: settings.syncToken || getSecret('ONTRAK_SYNC_API_TOKEN'),
    continuumKey: settings.continuumKey || getSecret('ONTRAK_CONTINUUM_KEY'),
  });
}

/** Run a read that may legitimately be unavailable and keep its sentence. */
async function settle(run) {
  try {
    return { ok: true, data: await run(), reason: '' };
  } catch (error) {
    return { ok: false, data: null, reason: error.message };
  }
}

/**
 * Write the evidence, but never lose the write itself if the ledger is not
 * staged yet. The audit row is already committed by the time this runs; the
 * caller is told which of the two records exists.
 */
async function record(client, entry) {
  try {
    await client.appendEvidence(entry);
    return { evidenced: true, note: '' };
  } catch (error) {
    return { evidenced: false, note: error.message };
  }
}

export default async function ontrakRoutes(app) {
  app.addHook('preHandler', async (request) => {
    const scope = ['GET', 'HEAD', 'OPTIONS'].includes(request.method) ? 'registry:read' : 'registry:write';
    await app.authenticateAny(request, scope);
  });

  const admin = (request) => {
    if (!isCallHistoryAdmin(request.account)) {
      throw forbidden(
        'Only an administrator named in the call-history policy may change an OnTrak account or write evidence.'
      );
    }
    return request.account;
  };

  app.get('/ontrak', async (request) => {
    const ontrak = client();
    const [portal, sync, continuum] = await Promise.all([
      settle(() => ontrak.portalStatus()),
      settle(() => ontrak.syncStatus()),
      settle(() => ontrak.continuumStatus()),
    ]);
    return {
      ...ontrak.view(),
      portal,
      sync,
      continuum,
      canWrite: isCallHistoryAdmin(request.account),
    };
  });

  app.get('/ontrak/accounts', async (request) => {
    const ontrak = client();
    let list;
    try {
      list = await ontrak.listAccounts();
    } catch (error) {
      fail(error);
    }
    return { ...list, canWrite: isCallHistoryAdmin(request.account) };
  });

  app.get('/ontrak/hosts', async () => {
    const ontrak = client();
    try {
      return await ontrak.listHosts();
    } catch (error) {
      return fail(error);
    }
  });

  app.get('/ontrak/evidence', async (request) => {
    const ontrak = client();
    try {
      return await ontrak.listEvidence(request.query?.limit);
    } catch (error) {
      return fail(error);
    }
  });

  app.put('/ontrak/accounts/:id', async (request) => {
    const actor = admin(request);
    const body = request.body || {};
    const patch = {};
    if (body.role !== undefined) patch.role = v.str(body.role, { name: 'role', max: 20 });
    if (body.active !== undefined) patch.active = v.bool(body.active);
    if (!Object.keys(patch).length) throw new HttpError(400, 'bad_request', 'Nothing to change');

    const ontrak = client();
    let account;
    try {
      account = await ontrak.updateAccount(request.params.id, patch);
    } catch (error) {
      fail(error);
    }

    const detail = {
      username: account.username,
      ...(patch.role === undefined ? {} : { role: patch.role.toUpperCase() }),
      ...(patch.active === undefined ? {} : { active: patch.active }),
    };
    logEvent({
      actor: actor.email,
      action: 'ontrak.account_updated',
      subject: `ontrak:${account.id || request.params.id}`,
      detail: JSON.stringify(detail),
      ip: request.ip,
    });

    const written = await record(ontrak, {
      kind: 'identity',
      subject: `ontrak:account:${account.id || request.params.id}`,
      summary: `${actor.email} set ${account.username || request.params.id} in OnTrak: ${JSON.stringify(detail)}`,
      actor: actor.email,
    });

    return { account, evidenced: written.evidenced, evidenceNote: written.note };
  });

  /** Pass 1: what the .21 estate holds, read through Sync and not written to. */
  app.get('/ontrak/inventory', async () => {
    const ontrak = client();
    try {
      return await ontrak.inventory();
    } catch (error) {
      return fail(error);
    }
  });

  /** The same read, recorded as one evidence entry. */
  app.post('/ontrak/inventory', async (request) => {
    const actor = admin(request);
    const ontrak = client();
    let snapshot;
    try {
      snapshot = await ontrak.inventory();
    } catch (error) {
      fail(error);
    }

    logEvent({
      actor: actor.email,
      action: 'ontrak.inventory_recorded',
      subject: snapshot.generatedAt.slice(0, 10),
      detail: JSON.stringify(snapshot.counts),
      ip: request.ip,
    });

    const written = await record(ontrak, {
      kind: 'inventory',
      subject: `ontrak:inventory:${snapshot.generatedAt.slice(0, 10)}`,
      summary: ontrak.inventorySummary(snapshot, actor.email),
      actor: actor.email,
    });

    return { snapshot, evidenced: written.evidenced, evidenceNote: written.note };
  });

  app.post('/ontrak/evidence', async (request) => {
    const actor = admin(request);
    const body = request.body || {};
    const subject = v.str(body.subject, { name: 'subject', max: 200 });
    const summary = v.str(body.summary, { name: 'summary', max: 2000 });
    const kind = v.str(body.kind, { name: 'kind', max: 40, required: false, fallback: 'evidence' });

    const ontrak = client();
    let written;
    try {
      written = await ontrak.appendEvidence({ kind, subject, summary, actor: actor.email });
    } catch (error) {
      fail(error);
    }

    logEvent({
      actor: actor.email,
      action: 'ontrak.evidence_recorded',
      subject,
      detail: summary,
      ip: request.ip,
    });
    return written;
  });
}
