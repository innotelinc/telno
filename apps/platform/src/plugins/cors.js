import { APP_ORIGINS, crossSiteOrigin } from './auth.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Credentialed CORS for the origins named in APP_ORIGINS, plus the check that
 * keeps `SameSite=None` from becoming a hole.
 *
 * The console serves its page and API from one origin, where APP_ORIGINS is
 * empty and none of this runs. The iOS app bundles the web build and loads it
 * from `capacitor://localhost`, so that origin has to be answered by name, and
 * its cookie has to come back `SameSite=None; Secure` (see auth.js) or the
 * WebView drops it.
 *
 * `SameSite=None` is why the origin check exists: that attribute makes the
 * cookie travel on cross-site requests too, so the cookie no longer carries the
 * CSRF protection that `Lax` gave it. A state-changing request whose Origin is
 * neither this site nor a named app origin is refused here, before any route
 * (and any body parser that would already have rejected most of it) can act on
 * the cookie.
 */
export function registerCors(app) {
  app.addHook('onRequest', async (request, reply) => {
    const origin = String(request.headers.origin || '');
    const allowed = Boolean(crossSiteOrigin(request));

    if (allowed) {
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Credentials', 'true');
      reply.header('Vary', 'Origin');
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'content-type, x-file-name, x-api-key, authorization, x-csrf');
      return;
    }

    if (SAFE_METHODS.has(request.method) || !origin) return;
    // Compared by host, not by scheme: behind a TLS-terminating proxy Fastify
    // sees http while the browser says https, and a scheme mismatch here would
    // refuse the console's own sign-in. The host is the part an attacker cannot
    // borrow; the cookie is `Secure` either way.
    const ownHost = String(request.headers['x-forwarded-host'] || request.headers.host || '')
      .split(',')[0]
      .trim();
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {
      // A malformed Origin is not this site.
    }
    if (originHost && originHost === ownHost) return;
    return reply.code(403).send({
      error: { code: 'forbidden', message: 'Cross-site request refused' },
    });
  });

  // No route declares OPTIONS, so the preflight gets one of its own: it answers
  // 204 for every origin and the hook above decides which origins may read it.
  app.options('/*', async (request, reply) => reply.code(204).send());
}
