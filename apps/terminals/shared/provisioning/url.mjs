/**
 * A provisioning URL with its token masked.
 *
 * Two products put the same secret in different places: the ATA carries it as a
 * path segment (`/provision/t/<token>/<mac>.xml`) because its Config Server Path
 * is a directory and it has nowhere to put a query string, while the T54W and the
 * base accept `?t=<token>`.
 *
 * A provisioning file carries the SIP passwords, so a URL printed in a page is a
 * credential in whatever that page is served to. Both the published status board
 * and the consoles' own browsers use this one function, so there is a single
 * answer to "was the token removed" rather than one per product.
 */
const TOKEN_IN_PATH = /(\/t\/)[^/?#]+/i;
const TOKEN_IN_QUERY = /([?&]t=)[^&#]*/i;

export const redactToken = (url) => String(url ?? '')
  .replace(TOKEN_IN_PATH, '$1<token>')
  .replace(TOKEN_IN_QUERY, '$1<token>');
