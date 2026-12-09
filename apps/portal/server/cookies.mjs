/**
 * Cookie names do not include the port, so two apps proxied on two ports of one
 * host share a cookie jar. A platform session cookie and a directory session
 * cookie called the same thing would overwrite each other and silently sign one
 * of them out. Every cookie an app sets is therefore renamed with that app's
 * prefix on the way out, and collapsed back to its real name on the way in.
 */

export const cookiePrefix = (id) => `t_${id}_`;

/** `Set-Cookie: PHPSESSID=abc; Path=/; HttpOnly` -> `t_platform_PHPSESSID=abc; Path=/; HttpOnly` */
export function rewriteSetCookie(id, header) {
  const [pair, ...attrs] = String(header).split(';');
  const eq = pair.indexOf('=');
  if (eq < 0) return pair.trim();
  const name = pair.slice(0, eq).trim();
  const value = pair.slice(eq + 1);
  const kept = attrs
    .map((attr) => attr.trim())
    .filter((attr) => attr && !/^domain=/i.test(attr));
  return [`${cookiePrefix(id)}${name}=${value}`, ...kept].join('; ');
}

/** `t_platform_PHPSESSID=abc; other=1` -> `PHPSESSID=abc` (only this app's cookies go upstream) */
export function unprefixCookie(id, header) {
  const prefix = cookiePrefix(id);
  return String(header)
    .split(';')
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const name = pair.split('=')[0].trim();
      return name.startsWith(prefix) ? pair.slice(prefix.length) : null;
    })
    .filter(Boolean)
    .join('; ');
}
