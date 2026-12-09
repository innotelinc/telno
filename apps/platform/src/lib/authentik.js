import { randomBytes } from 'node:crypto';
import { config } from '../config.js';

/**
 * Customer identities live in Cerulean Authentik, not here.
 *
 * A self-serve signup creates the platform account (plan, lines, bills) and the
 * person who signs in to read it. The second half belongs to the identity
 * provider: without a user there, a paying customer has no way through the
 * edge, because passwords are no longer accepted anywhere in the estate.
 *
 * A mailbox is a second identity in the same provider. Stalwart resolves a
 * signed-in session by email address, so the user that reads a customer's mail
 * must be named after the mailbox — not after the login the customer happens to
 * use — and must be in the mail group the Stalwart application is bound to.
 *
 * The API token is a service credential. Its only job is to create a customer
 * and set a one-time password; nothing here reads or changes anyone else.
 */

const api = async (path, { method = 'GET', body } = {}) => {
  const response = await fetch(`${config.authentik.url}/api/v3${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${config.authentik.token}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(8000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`authentik ${method} ${path}: ${response.status} ${text.slice(0, 200)}`);
  }
  return text ? JSON.parse(text) : {};
};

const groups = new Map();

/** The pk of a group by name. Cached, because the names never change. */
async function groupFor(name) {
  if (!name) return null;
  if (groups.has(name)) return groups.get(name);
  const found = await api(`/core/groups/?search=${encodeURIComponent(name)}`);
  const group = (found.results || []).find((row) => row.name === name);
  if (!group) throw new Error(`Authentik group ${name} does not exist`);
  groups.set(name, group.pk);
  return group.pk;
}

export const authentikReady = () => Boolean(config.authentik.token);

/**
 * Create (or adopt) an Authentik user and make sure it is in every group it
 * needs, handing back the one-time password when this call is the one that made
 * them.
 *
 * An address that already exists is adopted rather than duplicated: a customer
 * who signed up twice keeps one identity, and one who already had a Cerulean
 * account is simply added to the groups.
 */
async function ensureIdentity(email, name, groupNames) {
  if (!authentikReady()) return { ok: false, reason: 'not_configured' };
  const address = String(email || '').trim().toLowerCase();
  if (!address) return { ok: false, reason: 'no_email' };
  const wanted = [];
  for (const groupName of groupNames) {
    const pk = await groupFor(groupName);
    if (pk) wanted.push(pk);
  }
  const found = await api(`/core/users/?email=${encodeURIComponent(address)}`);
  const existing = (found.results || []).find(
    (row) => String(row.email || '').toLowerCase() === address
  );
  if (existing) {
    const current = existing.groups || [];
    const missing = wanted.filter((pk) => !current.includes(pk));
    if (missing.length) {
      await api(`/core/users/${existing.pk}/`, {
        method: 'PATCH',
        body: { groups: [...current, ...missing] },
      });
    }
    return { ok: true, created: false, pk: existing.pk, groups: [...current, ...missing] };
  }
  const password = `${randomBytes(12).toString('base64url')}`;
  const user = await api('/core/users/', {
    method: 'POST',
    body: {
      username: address,
      email: address,
      name: name || address.split('@')[0],
      is_active: true,
      groups: wanted,
      attributes: {},
    },
  });
  await api(`/core/users/${user.pk}/set_password/`, { method: 'POST', body: { password } });
  return { ok: true, created: true, pk: user.pk, password, groups: wanted };
}

/** The person who signs in to the portal. */
export function ensureCustomerIdentity(email, name) {
  return ensureIdentity(email, name, [config.authentik.customerGroup]);
}

/**
 * The person who signs in to the mailbox.
 *
 * Named after the mailbox address, and in the mail group as well as the customer
 * group, because the Stalwart application only admits members of the former.
 */
export function ensureMailboxIdentity(address, name) {
  return ensureIdentity(address, name, [
    config.authentik.customerGroup,
    config.authentik.mailGroup,
  ]);
}

/**
 * Whether a mailbox has a sign-in, without creating one.
 *
 * The operator's list has to answer "will this customer get in?" for every row,
 * and creating the user is a separate, deliberate press. A user that exists but
 * is outside the mail group is the failure worth catching: the password works,
 * the mailbox still refuses them.
 */
export async function mailboxIdentityStatus(address) {
  const wanted = String(address || '').trim().toLowerCase();
  if (!authentikReady()) return { configured: false, exists: false, ready: false, groups: [] };
  if (!wanted) return { configured: true, exists: false, ready: false, groups: [] };
  // Only the two groups this platform puts a mailbox in are named; anything
  // else the user belongs to is Authentik's business, not this screen's.
  const named = new Map();
  for (const name of [config.authentik.customerGroup, config.authentik.mailGroup]) {
    if (!name) continue;
    const pk = await groupFor(name).catch(() => null);
    if (pk) named.set(pk, name);
  }
  const found = await api(`/core/users/?email=${encodeURIComponent(wanted)}`);
  const user = (found.results || []).find((row) => String(row.email || '').toLowerCase() === wanted);
  if (!user) return { configured: true, exists: false, ready: false, groups: [] };
  const groups = (user.groups || []).filter((pk) => named.has(pk)).map((pk) => named.get(pk));
  return {
    configured: true,
    exists: true,
    pk: user.pk,
    groups,
    ready: groups.includes(config.authentik.mailGroup),
  };
}
