/**
 * Credentialed CORS for the origins named in APP_ORIGINS.
 *
 * The console serves its page and its API from one origin, where this list is
 * empty and every request falls straight through to the routes. The iOS app
 * bundles the web build and runs from `capacitor://localhost`, so that origin
 * has to be answered by name; it also gets the cookie back with
 * `SameSite=None; Secure` (see auth.js) and the CSRF token in the login and
 * session bodies, because it cannot read this origin's cookies.
 *
 * `Vary: Origin` is set on every response, including ones from origins that are
 * not allowed, so no cache can hand an allowed origin's headers to somebody else
 * or the other way round.
 */
export function corsFor(origins) {
  const allowed = new Set(origins);
  return function cors(req, res, next) {
    res.setHeader('Vary', 'Origin');
    const origin = req.headers.origin;
    if (!origin || !allowed.has(origin)) return next();
    req.crossSite = origin;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, x-csrf, x-name, x-filename, authorization');
    // The preflight ends here: it carries no body and no session, and answering
    // it before the body parsers keeps a 2 MB JSON limit out of the way.
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  };
}

/** `APP_ORIGINS=https://a,capacitor://localhost` → the two origins, trimmed. */
export function parseOrigins(raw) {
  return String(raw || '')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}
