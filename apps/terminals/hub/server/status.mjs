/**
 * Is each console running, and can each console see its device?
 *
 * Those are two different questions, asked as two different calls:
 *
 *   1. `/api/health` — liveness. No device I/O, so it answers in milliseconds even
 *      while that console is in the middle of a slow read of its hardware.
 *   2. `/api/state`  — the device behind it. Allowed to be slow, because it is a
 *      real read of a real box.
 *
 * A console that is up with a dead device is the interesting failure, so the two
 * answers never collapse into one dot. Kept out of the HTTP server so the whole
 * decision table can be tested without opening a socket.
 */

import { redactToken } from '../../shared/provisioning/url.mjs';

/**
 * The provisioning fields this page publishes.
 *
 * The console builds that object; the page publishes it on an unauthenticated name.
 * Only what the card draws is allowed through, so a console that starts reporting a
 * new secret by accident cannot put it on the internet. A genuinely new field has
 * to be added here, in a diff someone reviews.
 */
const PROVISION_FIELDS = [
  'url', 'path', 'tokenRequired', 'tokenRedacted', 'canFetch',
  'lastFetch', 'repeatMinutes', 'repeatNote', 'hint',
  'serverPath', 'expectedServerPath', 'pointsHere', 'firmwareServerPath',
];

const publicProvision = (provision) => {
  if (!provision || typeof provision !== 'object') return provision ?? null;
  const out = {};
  for (const key of PROVISION_FIELDS) {
    if (provision[key] !== undefined) out[key] = provision[key];
  }
  return out;
};
/**
 * The token in a provisioning URL, wherever a product puts it.
 *
 * This page is published (telno.innotel.site), and a provisioning file carries SIP
 * passwords: printing the URL with its real token hands those to anyone who loads the
 * status JSON. The token is a path segment on the ATA (`/provision/t/<token>/`) and a
 * query parameter on the handsets (`?t=`); the masking rule is shared with the
 * consoles so every surface removes the same string, and every card's provisioning
 * object passes through here on its way to the browser.
 */

/**
 * How long ago a product was fetched, and whether that is overdue.
 *
 * `repeatMinutes` comes from the product itself, because only it knows: the T54W is
 * told to check every 60 minutes, while the ATA and the base fetch at boot and have no
 * timer. A product that reports no interval is never called stale — inventing one
 * would raise a nightly alarm about a device that is behaving as configured.
 *
 * The URL leaves here with its token masked (`tokenRedacted`), because this object is
 * what the browser receives; a token in the page is a token on the internet.
 */
export function withFreshness(provision, now = Date.now()) {
  if (!provision) return provision;
  const at = provision.lastFetch?.at ? Date.parse(provision.lastFetch.at) : NaN;
  const repeat = Number(provision.repeatMinutes);
  const ageMinutes = Number.isFinite(at) ? Math.max(0, Math.round((now - at) / 60000)) : null;
  const stale = ageMinutes !== null && Number.isFinite(repeat) && repeat > 0 && ageMinutes > repeat + 15;
  const url = typeof provision.url === 'string' ? redactToken(provision.url) : provision.url;
  // A console that masks the token itself (the HT802 does) still has to say so,
  // or the card would read "token required" over a URL that no longer contains one.
  // Either proof is enough: this page removed it, or the console already had.
  const tokenRedacted = url !== provision.url || provision.tokenRedacted === true;
  return { ...provision, url, tokenRedacted, ageMinutes, stale };
}

const reasonFor = (error, timeoutMs) => {
  const code = error?.cause?.code ?? error?.code ?? '';
  if (error?.name === 'TimeoutError' || code === 'UND_ERR_CONNECT_TIMEOUT') return `No answer within ${timeoutMs} ms.`;
  if (code === 'ECONNREFUSED') return 'Nothing is listening on that port — this console is not running.';
  if (code === 'ENOTFOUND') return 'That host name does not resolve.';
  return error?.message ?? 'The console did not answer.';
};

/**
 * @param {{ key: string, label: string, product: string, describes: string, url: string,
 *   summarise: (body: any) => object }} product
 * @param {{ fetchImpl?: typeof fetch, timeoutMs?: number }} [options]
 * @returns {Promise<{ label: string, url: string, up: boolean, deviceReachable: boolean,
 *   model: string, mac: string, detail: string, error: string, ms: number }>}
 */
export async function probeProduct(product, { fetchImpl = fetch, timeoutMs = 8000 } = {}) {
  const started = Date.now();
  const base = {
    key: product.key,
    label: product.label,
    product: product.product,
    describes: product.describes,
    url: product.url,
    // Where this console can be opened on the page's own origin, when the page
    // relays its pages; empty when this install does not.
    hubPath: product.hubPath ?? '',
    up: false,
    deviceReachable: false,
    model: '',
    // The MAC is what the estate inventory is keyed by, so it travels with the
    // card even when nothing else about the device could be read. `macs` is every
    // interface MAC the unit reports; the estate tries each of them.
    mac: '',
    macs: [],
    // The address the console reached its device at: the estate's second key when
    // the platform's row carries the MAC of the unit that held this address before.
    ip: '',
    detail: '',
    error: '',
    // The provisioning string for a reset unit, and whether a handset can fetch it.
    // Null (not "absent") when that console never reported one.
    provision: null,
  };
  const done = (extra) => ({ ...base, ...extra, ms: Date.now() - started });

  if (!product.url) {
    // No address means that console's own config could not be read. Say that,
    // rather than calling a console "down" when the page does not know where it lives.
    return done({ error: "That console's configuration could not be read, so this page has no address for it." });
  }

  const call = async (path, budget) => {
    const response = await fetchImpl(`${product.url}${path}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(budget),
    });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { response, body };
  };

  // ── 1. liveness ────────────────────────────────────────────────────────────
  const healthBudget = Math.min(timeoutMs, 3000);
  let health;
  try {
    health = await call('/api/health', healthBudget);
  } catch (error) {
    return done({ error: reasonFor(error, healthBudget) });
  }
  // A console built before /api/health existed answers 404 here. That is not a
  // fault: fall through to the device report, which proves liveness just as well
  // and is what this page used to do for every console.
  const legacy = health.response.status === 404;
  if (!legacy && !health.body) {
    return done({
      up: true,
      error: `That port answered HTTP ${health.response.status} with something that is not this console's JSON.`,
    });
  }
  if (!legacy && health.body?.ok === false) {
    return done({ up: true, error: health.body?.error?.message ?? 'The console is running but reports unhealthy.' });
  }

  // ── 2. the device behind it ────────────────────────────────────────────────
  let state;
  try {
    state = await call('/api/state', timeoutMs);
  } catch (error) {
    return done({ up: true, error: `The console is running; its device report failed: ${reasonFor(error, timeoutMs)}` });
  }
  if (!state.body) {
    return done({ up: true, error: 'The console is running but did not answer with a device report.' });
  }
  if (state.body.ok === false) {
    // The console is alive and told us why it cannot read its device.
    return done({ up: true, error: state.body?.error?.message ?? 'The console could not read its device.' });
  }

  const summary = product.summarise(state.body);
  return done({
    up: true,
    deviceReachable: Boolean(summary.deviceReachable),
    model: summary.model ?? '',
    mac: summary.mac ?? '',
    macs: Array.isArray(summary.macs) ? summary.macs : summary.mac ? [summary.mac] : [],
    ip: summary.ip ?? '',
    detail: summary.detail ?? '',
    provision: withFreshness(publicProvision(summary.provision ?? null)),
    error: summary.deviceReachable ? '' : 'The console answered, but its device is not reachable from it.',
  });
}

/** Every console at once. One slow console must not delay the other two. */
export function probeAll(products, options = {}) {
  return Promise.all(products.map((product) => probeProduct(product, options)));
}
