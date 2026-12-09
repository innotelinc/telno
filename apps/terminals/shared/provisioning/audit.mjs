/**
 * Does a payload that leaves a console still carry a credential?
 *
 * Every console has its own `/api/state`, and every one of them is opened through
 * the same published hub. The hub masks what it republishes, but that says nothing
 * about the console's own answer — a page opened directly, or a new field added by
 * a later change, reaches the browser before the hub ever sees it. So the consoles
 * themselves are audited, against the secrets their process actually holds.
 *
 * This is deliberately a test helper, not a runtime filter: masking belongs where
 * the value is built (see `url.mjs`), and a filter here would hide a leak from the
 * audit instead of failing it.
 *
 * A value shorter than six characters is not treated as a secret: it would match
 * ordinary text (a port number, a state name) and turn the audit into noise. Every
 * credential these products hold is longer than that.
 */

const textOf = (payload) => (typeof payload === 'string' ? payload : JSON.stringify(payload ?? ''));

/** Names of the supplied secrets that appear anywhere in `payload`. */
export function leakedSecrets(payload, secrets) {
  const text = textOf(payload);
  return Object.entries(secrets)
    .filter(([, value]) => typeof value === 'string' && value.length >= 6 && text.includes(value))
    .map(([name]) => name);
}

/**
 * Provisioning URLs in `payload` that still contain a token.
 *
 * Both shapes count: the ATA's path segment (`/provision/t/<token>/…`) and the
 * handsets' query parameter (`?t=<token>`). A masked URL (`<token>`) is not
 * reported, which is what makes this usable as a pass/fail audit.
 */
export function unmaskedProvisionUrls(payload) {
  const text = textOf(payload);
  const found = [];
  for (const match of text.matchAll(/https?:\/\/[^"'\s\\]*\/provision\/[^"'\s\\]*/g)) {
    const url = match[0];
    if (/\/t\/(?!<token>)[^/]+/i.test(url) || /[?&]t=(?!<token>)[^&#"'\s]+/i.test(url)) {
      if (!found.includes(url)) found.push(url);
    }
  }
  return found;
}
