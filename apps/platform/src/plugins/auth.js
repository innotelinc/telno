import { randomBytes } from 'node:crypto';
import { db_ } from '../db/index.js';
import { config } from '../config.js';
import { verifySession, apiKeyHash, signSession, hashPassword } from '../lib/security.js';
import { unauthorized, forbidden, paymentRequired, onboardingRequired } from '../lib/errors.js';
import { logEvent } from '../lib/audit.js';
import { ensureStaffSubscription, entitlementFor } from '../lib/subscriptions.js';
import { isAllowedWhileOnboarding, needsOnboarding, onboardingState } from '../lib/onboarding.js';

export const SESSION_COOKIE = 'telno_session';

const SESSION_COOKIE_BASE = {
  httpOnly: true,
  sameSite: 'lax',
  secure: config.isProd,
  path: '/',
  maxAge: config.sessionDays * 86400,
};

/**
 * Origins allowed to call this API from another origin with the session
 * cookie. The iOS app bundles the web build and runs from
 * capacitor://localhost, so it can neither present a same-site cookie nor read
 * one. Comma separated and empty by default: the console on telno.services is
 * same-origin and unaffected.
 */
export const APP_ORIGINS = String(process.env.APP_ORIGINS || '')
  .split(',')
  .map((origin) => origin.trim())
  .filter(Boolean);

export function crossSiteOrigin(request) {
  const origin = request?.headers?.origin;
  return origin && APP_ORIGINS.includes(origin) ? origin : '';
}

/**
 * Whether this request comes from the app rather than from a browser tab.
 *
 * The app used to bundle the console and run from capacitor://localhost, so it
 * was always cross-site and APP_ORIGINS was the only answer. It now loads the
 * deployment's own console, which makes it same-origin — and the app sign-in
 * routes refused it, so the Cerulean sheet authenticated and the session was
 * never minted. Same origin from this host is the app (only a page this server
 * served can present it), so accept that too.
 *
 * This grants nothing a browser could not already do: the routes only redeem a
 * PKCE code returned to the app's own URL scheme, and a browser that signs in
 * has already been handed a session by /auth/login.
 */
export function appOrigin(request) {
  const crossSite = crossSiteOrigin(request);
  if (crossSite) return crossSite;
  const origin = String(request?.headers?.origin || '').trim();
  if (!origin) return '';
  const host = String(request?.headers?.['x-forwarded-host'] || request?.headers?.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!host) return '';
  try {
    const url = new URL(origin);
    if (url.protocol === 'https:' && url.hostname.toLowerCase() === host.split(':')[0]) return origin;
  } catch {
    /* a header that is not a URL is not an origin */
  }
  return '';
}

/**
 * Cookie attributes for this request. A named app origin needs
 * `SameSite=None; Secure` or the browser drops the cookie on the way back;
 * everything else keeps `Lax`, which is stricter.
 */
export function cookieOptionsFor(request) {
  const crossSite = Boolean(crossSiteOrigin(request));
  return {
    ...SESSION_COOKIE_BASE,
    sameSite: crossSite ? 'none' : 'lax',
    // SameSite=None is only honoured on a Secure cookie, so the app origin forces
    // it even where the deployment is not marked as production.
    secure: config.isProd || crossSite,
  };
}

function readToken(request) {
  const header = request.headers.authorization;
  if (header && /^bearer\s+/i.test(header)) return header.replace(/^bearer\s+/i, '').trim();
  if (request.cookies?.[SESSION_COOKIE]) return request.cookies[SESSION_COOKIE];
  return null;
}

function accountFromToken(token) {
  const payload = verifySession(token);
  if (!payload?.sub) return null;
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', [payload.sub]);
  if (!account) return null;
  // Bumped on password change, invalidating every previously issued token.
  if (Number(payload.tv ?? 0) !== Number(account.token_version)) return null;
  if (typeof payload.exp === 'number' && payload.exp * 1000 < Date.now()) return null;
  return account;
}

function keyFromRequest(request) {
  const raw = request.headers['x-api-key'];
  if (!raw || typeof raw !== 'string') return null;
  const row = db_.get('SELECT * FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL', [apiKeyHash(raw)]);
  if (!row) return null;
  db_.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', [new Date().toISOString(), row.id]);
  return row;
}

/** Installed directly on the root instance so decorators are visible everywhere. */
/**
 * The identity the edge states, and which host may use it.
 *
 * Authentik is the only sign-in in the estate: nginx asks oauth2-proxy about
 * every request and, when it answers yes, its headers name the person and the
 * groups they are in. A header is only worth the address that set it, so none
 * of this is read unless the request came from the proxy itself.
 */
/** The host the proxy served, as the proxy set it. */
function requestHost(request) {
  return String(request.headers.host || request.headers['x-forwarded-host'] || request.hostname || '')
    .split(',')[0]
    .split(':')[0]
    .trim()
    .toLowerCase();
}

/**
 * Is the caller the proxy itself?
 *
 * The immediate peer, not the client: behind nginx the caller's address is in
 * X-Forwarded-For, so request.ip names the browser and would never match the
 * proxy. What backs the headers is the connection, not the claim inside it.
 */
function trustedProxy(request) {
  if (!config.sso.enabled) return false;
  const ip = String(request.socket?.remoteAddress || '')
    .replace(/^::ffff:/, '')
    .trim();
  return config.sso.trustedProxies.includes(ip);
}

function splitGroups(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,|]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

/**
 * The identity the edge proved, read from oauth2-proxy itself.
 *
 * nginx generates its `location /` with `include proxy.conf`, and a location
 * that sets any proxy_set_header inherits none — so a header set in the server
 * block never reaches the app. The browser's oauth2-proxy cookie does reach
 * it, so the platform asks the proxy about that cookie. A 202 names the person
 * and their groups; anything else is not signed in.
 */
const ssoSessions = new Map();

/**
 * The headers a proxy may name the person in.
 *
 * `x-auth-request-email` is oauth2-proxy's, but only when it runs with
 * `--set-xauthrequest`; without that flag a perfectly valid session answers 202
 * with no name in it at all, and every signed-in person was told their account
 * did not exist. The other spellings cover the proxy's own variants, and the
 * userinfo call below covers a proxy that names nobody.
 */
const EMAIL_HEADERS = [
  'x-auth-request-email',
  'x-auth-request-preferred-username',
  'x-forwarded-preferred-username',
  'x-forwarded-user',
  'x-auth-request-user',
];

/** An address, not a username: the account lookup is by email. */
function emailLike(value) {
  const text = String(value || '').trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+$/.test(text) ? text : '';
}

/** `/oauth2/auth` and `/oauth2/userinfo` are siblings on the same proxy. */
function userinfoUrl() {
  const url = String(config.sso.authUrl || '');
  return /\/oauth2\/auth$/.test(url) ? url.replace(/\/oauth2\/auth$/, '/oauth2/userinfo') : '';
}

/**
 * Who the proxy's session belongs to, asked of the proxy itself.
 *
 * This endpoint needs no special flag: a valid cookie comes back as the ID
 * token's claims, so a deployment whose `/oauth2/auth` names nobody still signs
 * people in. Anything short of a readable address is "not signed in", which is
 * what keeps a forged cookie from becoming an account.
 */
async function identityFromUserinfo(cookie) {
  const url = userinfoUrl();
  if (!url) return { email: '', groups: [] };
  try {
    const answer = await fetch(url, {
      headers: { cookie, accept: 'application/json' },
      signal: AbortSignal.timeout(4000),
    });
    if (!answer.ok) return { email: '', groups: [] };
    const body = await answer.json().catch(() => null);
    const email = emailLike(body?.email) || emailLike(body?.preferred_username);
    const raw = body?.groups;
    const groups = Array.isArray(raw)
      ? raw.map((group) => String(group).trim()).filter(Boolean)
      : splitGroups(raw);
    return { email, groups };
  } catch {
    return { email: '', groups: [] };
  }
}

async function proxyIdentity(request) {
  const cookie = request.headers.cookie;
  if (!cookie) return null;
  const hit = ssoSessions.get(cookie);
  if (hit && Date.now() - hit.at < 60_000) return hit.identity;
  const host = requestHost(request);
  const scheme = config.isProd ? 'https' : 'http';
  let response;
  try {
    response = await fetch(config.sso.authUrl, {
      headers: {
        cookie,
        'x-original-url': `${scheme}://${host}${request.url}`,
        'x-forwarded-proto': scheme,
      },
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    return null;
  }
  if (response.status !== 202) {
    ssoSessions.delete(cookie);
    return null;
  }
  let email = '';
  for (const name of EMAIL_HEADERS) {
    email = emailLike(response.headers.get(name));
    if (email) break;
  }
  let groups = splitGroups(response.headers.get('x-auth-request-groups'));
  // A 202 with no name is a session the proxy accepted and did not describe;
  // asking it who the cookie belongs to is what turns that into a sign-in.
  if (!email || !groups.length) {
    const who = await identityFromUserinfo(cookie);
    email = email || who.email;
    if (!groups.length) groups = who.groups;
  }
  if (!email) return null;
  const identity = { email, groups };
  // A page of API calls is one question, not twenty; the map bounds itself so
  // a busy hour cannot grow it without limit.
  ssoSessions.set(cookie, { identity, at: Date.now() });
  if (ssoSessions.size > 1000) {
    const oldest = [...ssoSessions.entries()].sort((a, b) => a[1].at - b[1].at)[0];
    if (oldest) ssoSessions.delete(oldest[0]);
  }
  return identity;
}

/** A trusted proxy may state the identity in headers; otherwise ask the proxy. */
export async function ssoIdentity(request) {
  if (!config.sso.enabled) return null;
  if (trustedProxy(request)) {
    const email = String(request.headers['x-auth-request-email'] || '').trim().toLowerCase();
    if (email) return { email, groups: splitGroups(request.headers['x-auth-request-groups']) };
  }
  return proxyIdentity(request);
}

/**
 * An address the edge vouched for that has no row here.
 *
 * This is the one failure an administrator has to act on, so it is recorded
 * rather than left to a browser message nobody keeps. Firing on every request
 * would bury the trail: a signed-in browser that lands here asks again for
 * every API call it makes, so the same address is noted at most every five
 * minutes.
 */
const unknownEdge = new Map();
const UNKNOWN_EDGE_MS = 5 * 60 * 1000;

function noteUnknownEdge(email) {
  const last = unknownEdge.get(email) || 0;
  if (Date.now() - last < UNKNOWN_EDGE_MS) return;
  if (unknownEdge.size > 500) unknownEdge.clear();
  unknownEdge.set(email, Date.now());
  logEvent({
    actor: email,
    action: 'auth.edge_account_missing',
    detail: 'signed in at the edge, but no row in accounts names this address',
  });
}

/** The account the edge named, or null. Never a password, never a cookie. */
export async function ssoAccount(request) {
  if (!config.sso.enabled) return null;
  const identity = await ssoIdentity(request);
  if (!identity) return null;
  const existing = db_.get('SELECT * FROM accounts WHERE lower(email) = ?', [identity.email]);
  if (existing) return existing;
  // An Authentik administrator with no row here gets one: the group is the
  // class, and a role, an onboarding state and an entitlement need a row to
  // live on. The password is random and never shown, so nothing can sign in
  // with it — the edge is the only door.
  if (!identity.groups.some((group) => config.sso.adminGroups.includes(group))) {
    noteUnknownEdge(identity.email);
    return null;
  }
  const id = `acc_${randomBytes(12).toString('hex')}`;
  try {
    db_.run(
      'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
      [
        id,
        identity.email,
        identity.email.split('@')[0],
        hashPassword(randomBytes(24).toString('base64url')),
        'owner',
        'staff',
      ]
    );
  } catch {
    // Two requests from the same new administrator raced; the row is there.
    return db_.get('SELECT * FROM accounts WHERE lower(email) = ?', [identity.email]) || null;
  }
  const row = db_.get('SELECT * FROM accounts WHERE id = ?', [id]) || null;
  // A staff seat is comped the moment it exists: the row is what the portal
  // shows as the plan on a free account, and it must not wait for a boot.
  if (row) ensureStaffSubscription(row);
  return row;
}

/**
 * Which class may stand at this door.
 *
 * one.telno.services and estate.telno.services are the administrators' rooms;
 * my.telno.services is the customer's own. A customer account cannot use the
 * operator console even if it somehow got a session, and the Authentik group
 * is checked when the proxy supplies it.
 */
function ssoHostDenied(request, account, identity) {
  if (!trustedProxy(request)) return '';
  const host = requestHost(request);
  const groups = identity?.groups || [];
  const staff = (account.account_kind || 'staff') !== 'customer';
  if (config.sso.adminHosts.includes(host)) {
    if (!staff) return 'The operator console is for administrators.';
    if (groups.length && !groups.some((group) => config.sso.adminGroups.includes(group))) {
      return `The operator console is limited to the ${config.sso.adminGroups.join(', ')} group.`;
    }
  }
  if (config.sso.customerHosts.includes(host) && !staff && groups.length) {
    if (!groups.some((group) => config.sso.customerGroups.includes(group))) {
      return `The customer portal is limited to the ${config.sso.customerGroups.join(', ')} group.`;
    }
  }
  return '';
}

/**
 * What a customer account is allowed to reach.
 *
 * A customer owns a subscription, a line and the softphone on it. Everything
 * else under /api belongs to the platform: the switch and its inventory, the
 * registry, the campaigns, the books. Allowing a paid customer to read those
 * was never a decision anyone made — the console simply had no notion of a
 * customer — so the surface is named here instead of inherited.
 */
const CUSTOMER_PATHS = [
  /^\/api\/auth(\/|$)/,
  /^\/api\/me(\/|$)/,
  /^\/api\/portal(\/|$)/,
  /^\/api\/softphone(\/|$)/,
  // A voiceprint belongs to a line, and a customer's line is theirs. The route
  // itself checks ownership before it reads, writes or scores anything.
  /^\/api\/voice(\/|$)/,
  /^\/api\/public(\/|$)/,
  // The wizard's last step: a subscriber's first line and number are created by
  // the person who owns them, and that screen is part of signing up. The rest of
  // setup — the switch inventory and its trunks — stays staff-only.
  /^\/api\/setup\/line$/,
  /^\/api\/setup\/number$/,
  /^\/api\/onboarding(\/|$)/,
];

/**
 * Routes that are not paid capabilities.
 *
 * The first login is what makes an account real: it records the agreement, proves
 * the address and the phone, and puts a line behind the account. A subscriber
 * whose payment has not settled yet must be able to finish it — the wizard is not
 * something the subscription buys. Everything that opens *because* of the
 * subscription (the portal, the line, the softphone) stays behind the paid gate,
 * which is also what keeps /auth/me answering 402 to a lapsed customer.
 */
const NOT_A_PAID_CAPABILITY = [/^\/api\/onboarding(\/|$)/, /^\/api\/setup\/(line|number)$/];

export const isPaidCapability = (path) => !NOT_A_PAID_CAPABILITY.some((pattern) => pattern.test(path));

export function installAuth(app) {
  app.decorateRequest('account', null);
  app.decorateRequest('apiKey', null);

  // One choke point, before any route runs: signing a customer in must not sign
  // them into the operator's console.
  app.addHook('onRequest', async (request) => {
    const path = String(request.url || '').split('?')[0];
    if (!path.startsWith('/api/')) return;
    const account = await app.readSession(request);
    if (!account) return;
    const denied = ssoHostDenied(request, account, await ssoIdentity(request));
    if (denied) throw forbidden(denied);
    if ((account.account_kind || 'staff') !== 'customer') return;
    if (CUSTOMER_PATHS.some((pattern) => pattern.test(path))) return;
    throw forbidden('That part of the platform is for staff. Your account reaches your own line, plan and invoices.');
  });

  app.decorate('readSession', async (request) => {
    const token = readToken(request);
    // A cookie can outlive the row it names: a re-import of the database, a
    // password change that bumped token_version, or a browser that still holds
    // a session from another estate identity. That cookie must not shadow an
    // identity the edge has just vouched for — answering "signed out" while
    // oauth2-proxy names the person is exactly the loop this used to cause on
    // the edge hosts, which never issue a telno_session of their own.
    if (token) {
      const account = accountFromToken(token);
      if (account) return account;
    }
    return ssoAccount(request);
  });

  /**
   * The paid-portal gate.
   *
   * A customer account holds a subscription; without a live one there is no
   * console for it, because every route behind this decorator is a paid
   * capability. Staff accounts are never gated here — the owner locking
   * themselves out of their own platform is not a billing remedy.
   */
  app.decorate('enforceEntitlement', (account) => {
    const entitlement = entitlementFor(account);
    if (!entitlement.active) {
      const reason =
        entitlement.reason === 'no_subscription'
          ? 'This portal is for subscribers. Choose a plan to open it.'
          : entitlement.reason === 'period_ended'
            ? 'Your subscription period has ended. Renewing restores access immediately.'
            : `Your subscription is ${String(entitlement.reason).replace(/_/g, ' ')}. Update billing to restore access.`;
      throw paymentRequired(reason);
    }
    return entitlement;
  });

  /**
   * The first-login gate.
   *
   * An account that has signed in has to finish the wizard before the console
   * answers it: the terms on record, the details confirmed, the address and the
   * phone proved, and a line that can actually ring. Enforced here rather than
   * in the screen so a hand-written request cannot skip it. The step it stopped
   * at travels in the error, which is what lets the console open the right one.
   */
  const enforceOnboarding = (request, account) => {
    if (!needsOnboarding(account)) return;
    const path = String(request.url || '').split('?')[0];
    if (isAllowedWhileOnboarding(path)) return;
    const state = onboardingState(account);
    throw onboardingRequired(state.next, state.next ? undefined : 'Finish setting up your account to continue');
  };

  app.decorate('authenticate', async (request) => {
    const account = await app.readSession(request);
    if (!account) throw unauthorized();
    // Billing suspension is a lock on the front door, not a filter on a page:
    // a suspended customer cannot read numbers, calls or anything else.
    if (account.suspended_at) {
      throw paymentRequired('This account is suspended for non-payment. Settling the balance restores access automatically.');
    }
    enforceOnboarding(request, account);
    const path = String(request.url || '').split('?')[0];
    request.entitlement = isPaidCapability(path) ? app.enforceEntitlement(account) : entitlementFor(account);
    request.account = account;
  });

  app.decorate('authenticateAny', async (request, scope = 'registry:read') => {
    const account = await app.readSession(request);
    if (account) {
      if (account.suspended_at) {
        throw paymentRequired('This account is suspended for non-payment. Settling the balance restores access automatically.');
      }
      // A session is a session, whichever decorator reads it: the first-login
      // gate would mean nothing if a half-finished account could reach the
      // registry through this door. An API key is a machine and is never asked.
      enforceOnboarding(request, account);
      request.entitlement = app.enforceEntitlement(account);
      request.account = account;
      return;
    }
    const key = keyFromRequest(request);
    if (!key) throw unauthorized('Provide a session cookie, bearer token, or x-api-key header');
    const scopes = key.scope.split(',').map((s) => s.trim());
    if (!scopes.includes(scope) && !scopes.includes('*')) {
      throw forbidden(`API key lacks the "${scope}" scope`);
    }
    request.apiKey = key;
  });

  app.decorate('requireRole', (...roles) => async (request) => {
    const account = await app.readSession(request);
    if (!account) throw unauthorized();
    if (account.suspended_at) {
      throw paymentRequired('This account is suspended for non-payment. Settling the balance restores access automatically.');
    }
    if (!roles.includes(account.role)) throw forbidden(`Requires one of: ${roles.join(', ')}`);
    enforceOnboarding(request, account);
    const path = String(request.url || '').split('?')[0];
    request.entitlement = isPaidCapability(path) ? app.enforceEntitlement(account) : entitlementFor(account);
    request.account = account;
  });

  app.decorate('sessionFor', (account) =>
    signSession({ sub: account.id, role: account.role, tv: account.token_version })
  );
}
