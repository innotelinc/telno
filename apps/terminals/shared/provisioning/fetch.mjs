/**
 * Was this request for a provisioning file a monitoring probe?
 *
 * Each console records every request for its file, because that record is the only
 * proof a device actually pulled its configuration rather than merely accepting a
 * "fetch now" command. The estate's health timer asks for the same file on a
 * schedule to prove it is still being served, and that request reaches the console
 * looking exactly like a device's — measured on i3, the DP750 probe reverted the
 * base's real fetch to the probe's own address within a minute, and the T54W probe
 * even sends a Yealink user agent so the console cannot tell it apart by product.
 *
 * So a probe names itself with `X-Telno-Probe`, and a known generic HTTP client is
 * treated as one too. A real device is never either: both handset families identify
 * their product in the user agent (`Grandstream Model HW DP750 …`,
 * `Yealink SIP-T54W …`). Anything unrecognised is still recorded, because losing a
 * real fetch is worse than recording one extra.
 */

const PROBE_AGENTS = /^(?:curl|wget|python-requests|python-urllib|go-http-client|undici|node|axios|httpie|libwww-perl|powershell|java|okhttp|postmanruntime|insomnia)\b/i;

export function isProbeFetch(req) {
  const headers = req?.headers ?? {};
  // Presence, not truthiness: the probe's intent is the header itself.
  if (headers['x-telno-probe'] !== undefined) return true;
  return PROBE_AGENTS.test(String(headers['user-agent'] ?? '').trim());
}
