import { config } from '../config.js';

/**
 * Call history is retained evidence.
 *
 * There is deliberately no delete route for `calls`, and the table has no
 * cascade from accounts: closing a customer does not erase their CDRs. The one
 * destructive operation that does exist is replacing a recording through the
 * media route, so this module is the single allowlist that route consults.
 *
 * The policy names Darnel Hunter's primary address first, then his two admin
 * identities. An empty or malformed email never matches. The list is not
 * exposed to a caller who is not on it; the UI only needs to know whether this
 * account may remove something and who the primary administrator is.
 */

const normalize = (value) => String(value ?? '').trim().toLowerCase();

export function callHistoryAdminEmails() {
  const configured = (config.callHistory?.admins || []).map(normalize).filter(Boolean);
  const primary = normalize(config.callHistory?.primary);
  return [...new Set([primary, ...configured].filter(Boolean))];
}

export function isCallHistoryAdmin(account) {
  const email = normalize(account?.email);
  return !!email && callHistoryAdminEmails().includes(email);
}

export function callHistoryPolicyView(account) {
  const canRemove = isCallHistoryAdmin(account);
  const primaryEmail = normalize(config.callHistory?.primary);
  return {
    retained: true,
    canRemove,
    primaryAdmin: 'Darnel Hunter',
    primaryEmail,
    // The secondary identities are only useful to an admin; a customer or an
    // operator should not be handed the escalation list.
    secondaryEmails: canRemove ? callHistoryAdminEmails().filter((email) => email !== primaryEmail) : [],
    notice:
      'Call history is retained by policy. Customers, users and staff cannot delete it. ' +
      'Only Darnel Hunter’s admin identities can authorize a recording replacement; ' +
      'the primary address is named in the policy and the two secondary admin identities follow it.',
  };
}
