import { db_ } from '../db/index.js';
import { config } from '../config.js';
import { badRequest, notFound } from '../lib/errors.js';
import * as v from '../lib/validate.js';
import { logEvent } from '../lib/audit.js';
import * as stalwart from '../lib/stalwart.js';
import { addressFor, assignMailbox, mailboxRow, mailboxView, optOut, useTelnoAddress } from '../lib/mail-accounts.js';
import { authentikReady, ensureMailboxIdentity, mailboxIdentityStatus } from '../lib/authentik.js';

/**
 * The operator's view of the customer mailboxes.
 *
 * A mailbox is created for a customer automatically when they hold a number,
 * but the operator still needs to see which ones the server has accepted, which
 * are waiting for credentials, and which customers opted out. Assigning one by
 * hand is the repair path, not the normal one.
 */

export default async function mailRoutes(app) {
  const requireAdmin = app.requireRole('owner', 'operator');
  const requireOwner = app.requireRole('owner');

  app.get('/mail/status', { preHandler: requireAdmin }, async () => ({
    ...stalwart.settingsView(),
    host: config.mail.host,
    webmailUrl: config.mail.webmailUrl,
  }));

  /** Prove the credentials work before a customer is waiting on them. */
  app.post('/mail/test', { preHandler: requireAdmin }, async () => stalwart.testConnection());

  /** Create the domain once; a second press is a no-op. */
  app.post('/mail/setup', { preHandler: requireAdmin }, async (request) => {
    const domain = await stalwart.ensureDomain(config.mail.domain);
    logEvent({ actor: request.account?.email || 'api', action: 'mail.domain_ensured', subject: domain.name });
    return { domain };
  });

    app.get('/mail/accounts', { preHandler: requireAdmin }, async () => {
    // Customers who already hold a number but predate mailboxes are listed too,
    // with the address they will get: an upgrade must not require assigning each
    // one by hand before it can be seen.
    const accounts = db_.all(
      `SELECT a.*, (SELECT COUNT(*) FROM numbers n
                     WHERE n.account_id = a.id AND COALESCE(n.released_at, '') = '') AS number_count
         FROM accounts a
        WHERE a.account_kind = 'customer'
           OR EXISTS (SELECT 1 FROM mail_accounts m WHERE m.account_id = a.id)
        ORDER BY a.created_at DESC`
    );
    return {
      items: await Promise.all(
        accounts.map(async (account) => {
          // The list is a ledger, not a keyring: the mailbox password is shown to
          // its owner in the portal, never to everyone with the operator screen.
          const row = mailboxRow(account.id);
          const { password, ...mailbox } = mailboxView(row, account);
          return {
            ...mailbox,
            accountId: account.id,
            accountEmail: account.email,
            accountName: account.company || account.name || account.email,
            numberCount: Number(account.number_count || 0),
            // A mailbox is named after a number, so an account with none has no
            // address to claim yet.
            canAssign: Number(account.number_count || 0) > 0,
            // Can the customer actually open it: an identity to sign in as, and
            // how many mail clients already carry an app password.
            signIn: await signInStatus(row),
          };
        })
      ),
      status: stalwart.settingsView(),
    };
  });

  /** The upgrade path: give every customer who can have one their mailbox. */
  app.post('/mail/assign-all', { preHandler: requireAdmin }, async (request) => {
    const accounts = db_.all(
      `SELECT DISTINCT a.* FROM accounts a
         JOIN numbers n ON n.account_id = a.id AND COALESCE(n.released_at, '') = ''
        WHERE a.account_kind = 'customer'
          AND NOT EXISTS (SELECT 1 FROM mail_accounts m WHERE m.account_id = a.id AND m.status = 'active')
        ORDER BY a.created_at`
    );
    const results = [];
    for (const account of accounts) {
      try {
        const mailbox = await assignMailbox(account);
        results.push({ account: account.email, address: mailbox.address, status: mailbox.status });
      } catch (error) {
        results.push({ account: account.email, error: error.message });
      }
    }
    logEvent({
      actor: request.account?.email || 'api',
      action: 'mail.mailboxes_assigned',
      subject: `${results.length} account(s)`,
      ip: request.ip,
    });
    return {
      results,
      message: `${results.filter((row) => row.address).length} mailbox(es) recorded, ${results.filter((row) => row.error).length} failed`,
    };
  });

  app.post('/mail/accounts/:accountId/assign', { preHandler: requireAdmin }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.accountId]);
    if (!account) throw notFound('No account with that id');
    const localPart = v.str(request.body?.localPart, { name: 'localPart', max: 15, required: false });
    if (localPart && !/^\d{2,15}$/.test(localPart)) throw badRequest('A mailbox local part is the digits of a number');
    const mailbox = await assignMailbox(account, { localPart });
    logEvent({
      actor: request.account?.email || 'api',
      action: 'mail.mailbox_assigned',
      subject: mailbox.address,
      detail: JSON.stringify({ status: mailbox.status, mode: mailbox.mode }),
      ip: request.ip,
    });
    return { mailbox };
  });

  app.post('/mail/accounts/:accountId/opt-out', { preHandler: requireAdmin }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.accountId]);
    if (!account) throw notFound('No account with that id');
    const personalEmail = v.email(request.body?.personalEmail, { name: 'personalEmail' });
    const mailbox = await optOut(account, personalEmail);
    logEvent({
      actor: request.account?.email || 'api',
      action: 'mail.mailbox_opted_out',
      subject: personalEmail,
      ip: request.ip,
    });
    return { mailbox };
  });

  app.post('/mail/accounts/:accountId/enable', { preHandler: requireAdmin }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.accountId]);
    if (!account) throw notFound('No account with that id');
    const mailbox = await useTelnoAddress(account);
    return { mailbox };
  });

  /**
   * The sign-in identity behind a mailbox.
   *
   * Stalwart resolves a signed-in session by email address, so the mailbox needs
   * an Authentik user named after the address in the mail group. This creates or
   * adopts it — a customer who signed up with another address simply gains the
   * second identity — and hands back the one-time password when it made the user.
   */
  app.post('/mail/accounts/:accountId/identity', { preHandler: requireAdmin }, async (request) => {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [request.params.accountId]);
    if (!account) throw notFound('No account with that id');
    const address = mailboxRow(account.id)?.address || addressFor(account.id);
    if (!address) throw badRequest('A mailbox is named after a number; add a number to this account first');
    if (!authentikReady()) {
      throw badRequest('The identity provider is not configured; set AUTHENTIK_TOKEN on the platform');
    }
    const identity = await ensureMailboxIdentity(address, account.company || account.name || address);
    logEvent({
      actor: request.account?.email || 'api',
      action: 'mail.identity_ensured',
      subject: address,
      detail: identity.created ? 'created' : 'adopted',
      ip: request.ip,
    });
    return { identity: { ...identity, address } };
  });

  /** Forget a mailbox row. The server account itself is left alone. */
  app.delete('/mail/accounts/:accountId', { preHandler: requireOwner }, async (request) => {
    const row = mailboxRow(request.params.accountId);
    if (!row) throw notFound('That account has no mailbox row');
    db_.run('DELETE FROM mail_accounts WHERE account_id = ?', [request.params.accountId]);
    return { ok: true };
  });
}

/**
 * Whether one mailbox can actually be opened, without changing anything.
 *
 * Two servers answer: the identity provider says whether there is a user to sign
 * in as and whether it is in the mail group, and Stalwart says how many mail-app
 * passwords the mailbox carries. Either can be unreachable while the other is
 * fine, so each answer is caught and reported rather than allowed to take the
 * whole list down with it.
 */
async function signInStatus(row) {
  if (!row?.provider_id || row.mode !== 'telno') {
    return { checked: false, identity: false, ready: false, groups: [], appPasswords: 0, error: '' };
  }
  const status = { checked: true, identity: false, ready: false, groups: [], appPasswords: 0, error: '' };
  try {
    const identity = await mailboxIdentityStatus(row.address);
    status.identity = !!identity.exists;
    status.ready = !!identity.ready;
    status.groups = identity.groups || [];
    if (!identity.configured) status.error = 'The identity provider is not configured';
  } catch (error) {
    status.error = String(error.message).slice(0, 200);
  }
  if (stalwart.configured()) {
    try {
      status.appPasswords = (await stalwart.listAppPasswords(row.provider_id)).length;
    } catch (error) {
      status.error = status.error || String(error.message).slice(0, 200);
    }
  }
  return status;
}
