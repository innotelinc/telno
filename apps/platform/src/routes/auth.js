import { createHash, randomBytes } from 'node:crypto';
import { config } from '../config.js';
import { db_, now } from '../db/index.js';
import { hashPassword, verifyPassword, signSession } from '../lib/security.js';
import { unauthorized, badRequest, forbidden, paymentRequired } from '../lib/errors.js';
import { loginSuspension } from '../lib/escalation.js';
import { money } from '../lib/mail.js';
import { appOrigin, cookieOptionsFor, ssoIdentity, SESSION_COOKIE } from '../plugins/auth.js';
import * as v from '../lib/validate.js';
import { logEvent } from '../lib/audit.js';
import { clearFirstRunPassword, firstRunPasswordFile, firstRunPasswordPending } from '../lib/firstRun.js';
import { onboardingState } from '../lib/onboarding.js';

/**
 * Authorization-code state for the app's sign-in: minutes old, worthless after
 * one use, and not worth a table. A container restart only costs the sign-in in
 * progress, which is a tap away from starting again.
 */
const ssoStates = new Map();
const SSO_STATE_MS = 10 * 60 * 1000;

const view = (account) => ({
  id: account.id,
  email: account.email,
  name: account.name,
  role: account.role,
  // 'staff' or 'customer'. The SPA needs it to tell a console user from a
  // subscriber, whose access depends on a paid subscription.
  kind: account.account_kind || 'staff',
  createdAt: account.created_at,
  lastLoginAt: account.last_login_at,
});

/** The host the browser used, as the proxy passed it through. */
function requestHost(request) {
  return String(request.headers['x-forwarded-host'] || request.headers.host || request.hostname || '')
    .split(',')[0]
    .split(':')[0]
    .trim()
    .toLowerCase();
}

/**
 * Is this one of the hosts the edge already gates?
 *
 * Those accept no password at all: Authentik proved the browser before the
 * request arrived, so a form there would only ever answer "forbidden". The
 * public front door (telno.services) is not behind that gate, so it keeps its
 * own password form for the accounts this platform holds.
 */
function edgeGated(request) {
  const host = requestHost(request);
  return [...config.sso.adminHosts, ...config.sso.customerHosts].includes(host);
}

/**
 * The walk out.
 *
 * Signing out is not one cookie. This platform holds a session, oauth2-proxy
 * holds one per console host, and Authentik holds the identity all of them
 * share. Clearing the first is what makes the next request ask the proxy, and
 * the proxy hands back the identity it still has — which is why a sign-out that
 * stops here looks like nothing happened.
 *
 * So the browser is walked through every gate in turn, starting with the host it
 * is on, then Authentik's invalidation flow. Each hop is a top-level navigation:
 * the proxy clears its own cookie and answers with the next host. The flow's
 * redirect stage is the end of it, and it lands on the public front door — the
 * page that proves the session is gone.
 */
function signOutWalk(from) {
  const hosts = [from, ...config.sso.signOutHosts.filter((host) => host !== from)];
  const endSession = `${config.authentik.url}/application/o/${config.sso.edgeClientId}/end-session/`;
  return hosts.reduceRight(
    (next, host) => `https://${host}/oauth2/sign_out?rd=${encodeURIComponent(next)}`,
    endSession
  );
}

export default async function authRoutes(app) {
  app.post(
    '/login',
    {
      config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    },
    async (request, reply) => {
      // At the edge Authentik proves the person and no password is accepted
      // here at all. The public front door is not behind that gate, so its own
      // form still signs in with the password on the account.
      if (config.sso.enabled && edgeGated(request)) {
        throw forbidden(`Sign-in is handled by ${config.sso.provider}. Open the portal and sign in there.`);
      }
      const body = request.body || {};
      const email = v.email(body.email);
      const password = v.str(body.password, { name: 'password', max: 200 });
      const account = db_.get('SELECT * FROM accounts WHERE email = ?', [email]);
      // Same response for unknown user and wrong password.
      if (!account || !verifyPassword(password, account.password_hash)) {
        logEvent({ actor: email, action: 'auth.login_failed', ip: request.ip });
        throw unauthorized('Email or password is incorrect');
      }
      // A correct password is not enough when billing has switched the account
      // off: the customer is told exactly what is owed, in dollars.
      if (account.suspended_at) {
        const suspended = loginSuspension(account.email);
        const amount = suspended?.overdueCents ? money(suspended.overdueCents, suspended.currency) : '';
        logEvent({ actor: account.email, action: 'auth.login_suspended', subject: account.id, ip: request.ip });
        throw paymentRequired(
          amount
            ? `This account is suspended for non-payment. ${amount} is past due; paying restores access automatically.`
            : 'This account is suspended for non-payment. Settling the balance restores access automatically.'
        );
      }
      db_.run('UPDATE accounts SET last_login_at = ? WHERE id = ?', [now(), account.id]);
      const token = signSession({ sub: account.id, role: account.role, tv: account.token_version });
      reply.setCookie(SESSION_COOKIE, token, cookieOptionsFor(request));
      logEvent({ actor: account.email, action: 'auth.login', subject: account.id, ip: request.ip });
      return { token, user: view(account) };
    }
  );

  // The iOS app signs in against Authentik itself. Its WebView loads from
  // capacitor://localhost and cannot follow the edge's oauth2-proxy redirect, so
  // the app opens the authorize URL in ASWebAuthenticationSession (PKCE, no
  // secret in the binary) and posts the code back here, where the session cookie
  // can be minted for the app origin. Only a named app origin may call either
  // route: a browser is already behind the proxy and needs neither.
  app.post('/sso/start', async (request) => {
    if (!appOrigin(request)) throw forbidden('Only the app signs in this way.');
    if (!config.sso.native.clientId) throw badRequest('App sign-in is not configured on this server.');
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    for (const [key, entry] of ssoStates) if (entry.expires < Date.now()) ssoStates.delete(key);
    ssoStates.set(state, { verifier, expires: Date.now() + SSO_STATE_MS });
    const url = new URL(`${config.authentik.url}/application/o/authorize/`);
    url.searchParams.set('client_id', config.sso.native.clientId);
    url.searchParams.set('redirect_uri', config.sso.native.redirectUri);
    url.searchParams.set('response_type', 'code');
    url.searchParams.set('scope', config.sso.native.scope);
    url.searchParams.set('state', state);
    url.searchParams.set('code_challenge', createHash('sha256').update(verifier).digest('base64url'));
    url.searchParams.set('code_challenge_method', 'S256');
    return { authorizeUrl: url.toString(), redirectUri: config.sso.native.redirectUri };
  });

  app.post('/sso/finish', async (request, reply) => {
    if (!appOrigin(request)) throw forbidden('Only the app signs in this way.');
    const body = request.body || {};
    const code = v.str(body.code, { name: 'code', max: 4000 });
    const state = v.str(body.state, { name: 'state', max: 200 });
    const entry = ssoStates.get(state);
    // One code, one attempt: a replayed callback must not mint a second session.
    ssoStates.delete(state);
    if (!entry || entry.expires < Date.now()) throw badRequest('That sign-in expired. Try again.');

    let tokens = {};
    let status = 0;
    try {
      const exchange = await fetch(`${config.authentik.url}/application/o/token/`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: config.sso.native.redirectUri,
          client_id: config.sso.native.clientId,
          code_verifier: entry.verifier,
        }),
      });
      status = exchange.status;
      tokens = await exchange.json();
    } catch (err) {
      logEvent({ actor: 'app', action: 'auth.sso_failed', ip: request.ip });
      throw unauthorized(`Cerulean could not be reached: ${err.message}`);
    }
    if (status !== 200 || !tokens.access_token) {
      logEvent({ actor: 'app', action: 'auth.sso_failed', ip: request.ip });
      throw unauthorized(`Cerulean refused the sign-in (${status}).`);
    }

    const info = await fetch(`${config.authentik.url}/application/o/userinfo/`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    })
      .then((answer) => (answer.ok ? answer.json() : {}))
      .catch(() => ({}));
    const email = String(info.email || info.preferred_username || '').trim().toLowerCase();
    if (!email) throw unauthorized('Cerulean returned no email address for this identity.');
    const account = db_.get('SELECT * FROM accounts WHERE lower(email) = ?', [email]);
    if (!account) throw forbidden(`${email} has no Telno account. Ask an administrator to add it.`);
    if (account.suspended_at) {
      const suspended = loginSuspension(account.email);
      const amount = suspended?.overdueCents ? money(suspended.overdueCents, suspended.currency) : '';
      logEvent({ actor: account.email, action: 'auth.login_suspended', subject: account.id, ip: request.ip });
      throw paymentRequired(
        amount
          ? `This account is suspended for non-payment. ${amount} is past due; paying restores access automatically.`
          : 'This account is suspended for non-payment. Settling the balance restores access automatically.'
      );
    }
    db_.run('UPDATE accounts SET last_login_at = ? WHERE id = ?', [now(), account.id]);
    const token = signSession({ sub: account.id, role: account.role, tv: account.token_version });
    reply.setCookie(SESSION_COOKIE, token, cookieOptionsFor(request));
    logEvent({ actor: account.email, action: 'auth.sso', subject: account.id, ip: request.ip });
    return { token, user: view(account) };
  });

  /**
   * Signing out as one navigation.
   *
   * A fetch() followed by a redirect used to lose to this console's own render:
   * the moment the session was dropped the sign-in page appeared and bounced the
   * browser to /oauth2/start, which the live Authentik session answered, so the
   * person was signed back in before the sign-out had gone anywhere. Leaving in
   * a single document navigation removes that race: this route drops the session
   * and answers with the walk, and no screen renders in between.
   *
   * Only a navigating browser is answered. A GET that would end somebody's
   * session from an <img> on another site is not a sign-out, it is a nuisance.
   */
  app.get('/signout', async (request, reply) => {
    const mode = String(request.headers['sec-fetch-mode'] || '');
    if (mode && mode !== 'navigate') throw forbidden('Signing out is a page, not a request.');
    const account = await app.readSession(request);
    if (account) {
      db_.run('UPDATE accounts SET token_version = token_version + 1 WHERE id = ?', [account.id]);
      logEvent({ actor: account.email, action: 'auth.logout', ip: request.ip });
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    const gatedHosts = [...config.sso.signOutHosts, ...config.sso.adminHosts, ...config.sso.customerHosts];
    // A console that cannot answer this route on its own host names the gate it
    // is behind instead. The Voice Agent GUI is one: its /api belongs to Dograh,
    // so its sign-out is a navigation here, and without `from` the walk would
    // start at the public front door and leave the GUI's proxy cookie alive.
    const asked = String(request.query?.from || '').trim().toLowerCase();
    const host = gatedHosts.includes(asked) ? asked : requestHost(request);
    const gated = !config.sso.enabled ? false : gatedHosts.includes(host);
    return reply.redirect(gated ? signOutWalk(host) : config.sso.frontDoor, 302);
  });

  app.post('/logout', async (request, reply) => {
    const account = await app.readSession(request);
    if (account) {
      // Invalidates every issued token for this account, not just this browser.
      db_.run('UPDATE accounts SET token_version = token_version + 1 WHERE id = ?', [account.id]);
      logEvent({ actor: account.email, action: 'auth.logout', ip: request.ip });
    }
    reply.clearCookie(SESSION_COOKIE, { path: '/' });
    return { ok: true };
  });

  // The session payload carries one thing beyond the account view: whether this
  // install still has the credential it generated at first boot sitting on the
  // volume. Only an owner has one to retire, so nobody else is told about it —
  // and the password itself is never part of this answer, only its existence
  // and where it lives.
  // `/me` answers three different "no" cases, and they are not the same
  // problem: 401 means no session at all (sign in again), 402 a suspended
  // account, and 403 an identity the edge has vouched for whose address has no
  // row here. Only the last one is fixed by an administrator, so it is the one
  // that says which address is missing — a generic "no account" sentence sent
  // people looking for a row that already existed.
  const meSession = async (request) => {
    try {
      await app.authenticate(request);
    } catch (err) {
      if (err.status === 401 && config.sso.enabled) {
        const identity = await ssoIdentity(request);
        if (identity?.email) throw forbidden(
          `${identity.email} is signed in at the edge, but has no Telno account yet. Ask an administrator to add it.`
        );
      }
      throw err;
    }
  };

  app.get('/me', { preHandler: meSession }, async (request) => ({
    user: view(request.account),
    // Whether the first-login steps are done, carried on the session bootstrap so
    // the console knows before it renders anything: a screen full of panels the
    // API then refuses is not what "required" is supposed to look like.
    onboarding: onboardingState(request.account),
    firstRun:
      request.account.role === 'owner'
        ? { pending: firstRunPasswordPending(), file: firstRunPasswordFile() }
        : null,
  }));

  app.post('/password', { preHandler: app.authenticate }, async (request, reply) => {
    if (config.sso.enabled && edgeGated(request)) {
      throw forbidden(`Passwords are managed by ${config.sso.provider}, not here.`);
    }
    const body = request.body || {};
    const current = v.str(body.currentPassword, { name: 'currentPassword', max: 200 });
    const next = v.str(body.newPassword, { name: 'newPassword', min: 10, max: 200 });
    if (!verifyPassword(current, request.account.password_hash)) throw unauthorized('Current password is incorrect');
    if (next === current) throw badRequest('New password must differ from the current one');
    db_.run('UPDATE accounts SET password_hash = ?, token_version = token_version + 1 WHERE id = ?', [
      hashPassword(next),
      request.account.id,
    ]);
    const fresh = db_.get('SELECT * FROM accounts WHERE id = ?', [request.account.id]);
    const token = signSession({ sub: fresh.id, role: fresh.role, tv: fresh.token_version });
    reply.setCookie(SESSION_COOKIE, token, cookieOptionsFor(request));
    logEvent({ actor: fresh.email, action: 'auth.password_changed', ip: request.ip });
    // The generated first-run password is dead from here, so the file holding
    // it is not left lying on the volume.
    const removed = clearFirstRunPassword();
    return { ok: true, token, user: view(fresh), firstRunCredentialRemoved: removed };
  });
}
