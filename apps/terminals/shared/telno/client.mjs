/**
 * Telno estate integration, shared by every console.
 *
 * The platform keeps the device inventory: a handset is a row with a MAC, a site,
 * an extension and a last-seen stamp, and a device presents its own token on every
 * check-in. A console reads that row and can keep it alive, which is the difference
 * between "a phone on the LAN" and "a phone the platform knows about".
 *
 * One copy, because three consoles that each parse the inventory their own way is
 * three ways to disagree with the platform about what a device is. The T54W's
 * `server/telno.mjs` re-exports this, so its own imports still read as local.
 *
 * The contract here is the platform's, not an older guess at it:
 *
 *   - Inventory is `GET /api/estate/devices`, and the platform accepts either a
 *     machine key (`x-api-key`, scope `registry:read`) or an **owner session** — a
 *     cookie from `POST /api/auth/login` with `{email, password}`. A console reads
 *     with `TELNO_API_KEY` and never signs in: the password door is closed once
 *     Cerulean Authentik is the estate's sign-in, and the login route is limited to
 *     ten attempts a minute per address, so a console that signs in on a refresh
 *     schedule is refused with `429 rate_limited` by its own retries.
 *   - A device checks in with **its own token** as `Authorization: Bearer …` against
 *     `POST /api/devices/heartbeat`. That is the one call that sets `status = online` and
 *     `last_seen_at`, so it is the heartbeat.
 *
 * Nothing here is required: with no TELNO_URL the console still works against the
 * handset alone, and the UI says the estate is unlinked.
 */

export class TelnoError extends Error {
  constructor(message, { code = 'api', status = 0, retryAfterMs = 0 } = {}) {
    super(message);
    this.name = 'TelnoError';
    this.code = code;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

const hex = (value) => String(value ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();

/** An address is compared as written: only the case and a trailing root dot are noise. */
const addressOf = (value) => String(value ?? '').trim().toLowerCase().replace(/\.$/, '');

/**
 * What to say at startup when the estate is set up without a machine key.
 *
 * The password door is closed now that Cerulean signs people in, and the login
 * route allows ten attempts a minute: a console left on a password spends them on
 * its own refresh and is then refused with `429 rate_limited`. Empty when there is
 * nothing to warn about, so a console with no estate configured stays quiet.
 */
/**
 * Which credential an estate read will use, in words for the startup banner.
 *
 * A console on a key never signs in and one on a password may be refused with
 * 429, so an operator should be able to see which path is live without opening
 * anything. The credential itself is never part of this string.
 */
export function estateAuthPath(cfg = {}) {
  if (!cfg.url) return '';
  if (cfg.apiKey) return 'a machine key (TELNO_API_KEY)';
  if (cfg.username && cfg.password) return 'a password sign-in (TELNO_USERNAME)';
  return '';
}

export function estateKeyWarning(cfg = {}) {
  if (!cfg.url || cfg.apiKey) return '';
  if (cfg.username && cfg.password) {
    return 'TELNO_USERNAME/TELNO_PASSWORD are set but TELNO_API_KEY is not. The platform now signs people in '
      + 'through Cerulean and limits password logins to ten a minute, so this console will be refused with '
      + '429 rate_limited. Set TELNO_API_KEY to a registry:read key.';
  }
  return 'TELNO_URL is set but TELNO_API_KEY is empty, so this console cannot read the estate. '
    + 'Set TELNO_API_KEY to a registry:read key minted on the platform.';
}

export class Telno {
  constructor(config) {
    this.cfg = config;
    this.cache = { at: 0, devices: null, error: null };
    this.lastHeartbeat = { at: 0, ok: null, error: null };
    this.session = { cookie: '', at: 0, user: null };
    // One sign-in at a time, and never inside a window the platform has closed.
    this.sessionRequest = null;
    this.blockedUntil = 0;
  }

  get configured() {
    return Boolean(this.cfg.url && (this.cfg.apiKey || (this.cfg.username && this.cfg.password)));
  }

  /** A machine key reads the inventory; it is not a password sign-in. */
  get keyed() {
    return Boolean(this.cfg.apiKey);
  }

  /** A 429's window: `Retry-After` in seconds or as a date, else the platform's minute. */
  #retryAfterMs(response) {
    const header = String(response.headers?.get?.('retry-after') ?? '').trim();
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.max(1000, seconds * 1000);
      const at = Date.parse(header);
      if (Number.isFinite(at)) return Math.max(1000, at - Date.now());
    }
    // The login route's window is a minute; asking sooner just spends the next
    // attempt on the same bucket.
    return 60_000;
  }

  /** A 429 is a window, not a verdict: say how long it is and stop asking inside it. */
  #rateLimited(waitMs, bodyText = '') {
    this.blockedUntil = Math.max(this.blockedUntil, Date.now() + waitMs);
    const seconds = Math.max(1, Math.ceil(waitMs / 1000));
    let detail = String(bodyText || '').slice(0, 200);
    try {
      const parsed = JSON.parse(bodyText);
      detail = parsed?.error?.message ?? parsed?.message ?? detail;
    } catch {
      /* a non-JSON refusal is still worth quoting */
    }
    const hint = this.keyed
      ? ''
      : ' Set TELNO_API_KEY so this console reads the estate with a machine key instead of signing in.';
    return new TelnoError(
      `The Telno API is rate-limiting this console: ${detail || 'Too many requests'}. Retrying in ${seconds}s.${hint}`,
      { code: 'rate_limited', status: 429, retryAfterMs: waitMs }
    );
  }

  /** The session cookie from the platform's login, re-issued once on a 401. */
  async #login() {
    const waitMs = this.blockedUntil - Date.now();
    if (waitMs > 0) throw this.#rateLimited(waitMs);
    // One sign-in for a burst: a page asks for the inventory and the lines at the
    // same moment, and both start with an empty session.
    if (!this.sessionRequest) {
      this.sessionRequest = this.#signIn().finally(() => {
        this.sessionRequest = null;
      });
    }
    return this.sessionRequest;
  }

  async #signIn() {
    let response;
    try {
      response = await fetch(`${this.cfg.url}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ email: this.cfg.username, password: this.cfg.password }),
        signal: AbortSignal.timeout(12000),
      });
    } catch (error) {
      throw new TelnoError(
        error.name === 'TimeoutError'
          ? 'The Telno API did not answer in time.'
          : `Cannot reach the Telno API at ${this.cfg.url}.`,
        { code: 'unreachable' }
      );
    }
    const text = await response.text();
    const cookies = response.headers.getSetCookie?.() ?? [];
    const cookie = cookies.map((entry) => String(entry).split(';')[0]).join('; ');
    if (response.status === 429) throw this.#rateLimited(this.#retryAfterMs(response), text);
    if (!response.ok) {
      // A refused password is not fixed by asking again a second later: the
      // platform's door is closed by SSO, or the credential is wrong. Waiting out
      // the limiter's minute is what stops the refusal becoming a 429.
      if (response.status === 401 || response.status === 403) {
        this.blockedUntil = Math.max(this.blockedUntil, Date.now() + 60_000);
      }
      const hint = this.keyed
        ? ''
        : ' Set TELNO_API_KEY so this console reads the estate with a machine key instead of signing in.';
      throw new TelnoError(
        `The Telno API refused the console sign-in: ${text.slice(0, 200) || `HTTP ${response.status}`}.${hint}`,
        { code: response.status === 401 ? 'auth' : 'api', status: response.status }
      );
    }
    if (!cookie) {
      throw new TelnoError('The Telno API accepted the sign-in but issued no session cookie.', { code: 'auth' });
    }
    this.session = { cookie, at: Date.now(), user: (() => { try { return JSON.parse(text)?.user ?? null; } catch { return null; } })() };
    return this.session;
  }

  async #ensureSession() {
    if (this.session.cookie) return this.session;
    return this.#login();
  }

  async #api(pathname, { method = 'GET', body, bearer, retry = true } = {}) {
    if (!this.configured && !bearer) throw new TelnoError('Telno is not configured on this console.', { code: 'unconfigured' });
    const keyed = !bearer && this.keyed;
    // While a 429 window is open, every request is a wasted attempt that keeps the
    // refusal alive; the caller gets the wait instead of a network round trip.
    if (!bearer && this.blockedUntil > Date.now()) throw this.#rateLimited(this.blockedUntil - Date.now());
    if (!bearer && !keyed) await this.#ensureSession();

    let response;
    try {
      response = await fetch(`${this.cfg.url}${pathname}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(bearer ? { authorization: `Bearer ${bearer}` } : keyed ? { 'x-api-key': this.cfg.apiKey } : { cookie: this.session.cookie }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(12000),
      });
    } catch (error) {
      throw new TelnoError(
        error.name === 'TimeoutError'
          ? 'The Telno API did not answer in time.'
          : `Cannot reach the Telno API at ${this.cfg.url}.`,
        { code: 'unreachable' }
      );
    }

    // A session expires; a 401 means "sign in again", not "this console is wrong".
    // A key is not a session: a refusal there is final and must not be retried.
    if (response.status === 401 && retry && !bearer && !keyed) {
      this.session = { cookie: '', at: 0, user: null };
      await this.#login();
      return this.#api(pathname, { method, body, bearer, retry: false });
    }

    const text = await response.text();
    let payload = null;
    try {
      payload = text ? JSON.parse(text) : null;
    } catch {
      payload = { raw: text.slice(0, 400) };
    }
    if (response.status === 429) throw this.#rateLimited(this.#retryAfterMs(response), text);
    if (!response.ok) {
      const detail = payload?.error?.message ?? payload?.message ?? payload?.error ?? `HTTP ${response.status}`;
      throw new TelnoError(`The Telno API refused that request: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`, {
        code: response.status === 401 || response.status === 403 ? 'auth' : 'api',
        status: response.status,
      });
    }
    return payload;
  }

  /** Estate devices, cached briefly so a 10 s UI refresh does not hammer the API. */
  async devices({ maxAgeMs = 30000 } = {}) {
    if (!this.configured) return [];
    if (this.cache.devices && Date.now() - this.cache.at < maxAgeMs) return this.cache.devices;
    try {
      const payload = await this.#api('/api/estate/devices');
      // The platform answers `{ items: [...] }`; the other shapes are kept so a
      // gateway in front of it does not read as an empty estate.
      const list = Array.isArray(payload)
        ? payload
        : payload?.devices ?? payload?.items ?? payload?.data ?? [];
      this.cache = { at: Date.now(), devices: list, error: null };
      return list;
    } catch (error) {
      this.cache = { ...this.cache, error };
      // A rate-limited console has not lost its inventory: the last rows it read
      // are still true enough to draw, and re-asking is what holds the 429 open.
      if (error?.code === 'rate_limited' && this.cache.devices) return this.cache.devices;
      throw error;
    }
  }

  /**
   * Live line state: which extensions the switch actually has registered.
   *
   * The estate owns the inventory; the switch owns the registration. An adaptor
   * whose firmware publishes no status page can only answer "unknown", so the
   * honest source is the platform's own view of the switch. Cached for a few
   * seconds so a page refresh does not become an AMI round trip.
   */
  async lines({ maxAgeMs = 5000 } = {}) {
    if (!this.configured) return { configured: false, live: false, byExtension: new Map() };
    if (this.lineCache && Date.now() - this.lineCache.at < maxAgeMs) return this.lineCache.value;
    const payload = await this.#api('/api/lines');
    const byExtension = new Map();
    for (const extension of payload?.extensions ?? []) {
      byExtension.set(String(extension.extension ?? ''), extension.registered);
    }
    const value = { configured: true, live: Boolean(payload?.live), byExtension };
    this.lineCache = { at: Date.now(), value };
    return value;
  }

  /**
   * The estate row for this unit, and which of its MACs matched.
   *
   * `macs` is every interface MAC the unit reports. A T54W on Wi-Fi has two factory
   * MACs — the wired one the phone calls its own and the Wi-Fi one the platform's
   * row was created with — and either is this device. `ip` is the second key for a
   * row that is stale about the MAC but right about the address; `matchedMac` is
   * empty in that case, so the caller can say why it linked.
   */
  async #match(mac, { ip = '', macs = [] } = {}) {
    const keys = [];
    for (const raw of [mac, ...(Array.isArray(macs) ? macs : [])]) {
      const key = hex(raw);
      if (key.length === 12 && !keys.includes(key)) keys.push(key);
    }
    if (!keys.length) return { device: null, matchedMac: '' };

    const list = await this.devices();
    for (const key of keys) {
      const row = list.find((entry) => hex(entry.mac) === key);
      if (row) return { device: row, matchedMac: key };
    }

    const wantedAddress = addressOf(ip);
    if (!wantedAddress) return { device: null, matchedMac: '' };
    const atAddress = list.find((row) => addressOf(row.addr ?? row.ip) === wantedAddress) ?? null;
    return { device: atAddress, matchedMac: '' };
  }

  /** The estate row for one MAC (or any of `macs`), or null when it is not registered. */
  async findDevice(mac, options = {}) {
    return (await this.#match(mac, options)).device;
  }

  /**
   * Check in as the device, with its own token.
   *
   * `POST /api/devices/heartbeat` is what marks a device online and stamps
   * `last_seen_at`. It answers 200 with the device and the schedule it wants; a
   * console that posts to `/prov/v1/report` is talking to nothing, and the
   * estate calls that device silent a day later.
   */
  async heartbeat({ ip, firmware, status = 'online' } = {}) {
    if (!this.cfg.deviceToken) {
      return { ok: false, skipped: true, reason: 'TELNO_DEVICE_TOKEN is not set' };
    }
    try {
      const payload = await this.#api('/api/devices/heartbeat', {
        method: 'POST',
        body: { firmware, status, ip },
        bearer: this.cfg.deviceToken,
      });
      this.lastHeartbeat = { at: Date.now(), ok: true, error: null };
      return { ok: true, device: payload?.device ?? null, checkInSec: payload?.checkInSec ?? null };
    } catch (error) {
      this.lastHeartbeat = { at: Date.now(), ok: false, error: error.message };
      return { ok: false, error: error.message };
    }
  }

  /** Whether this console is allowed to check in at all, as opposed to whether it has. */
  get heartbeatEnabled() {
    return Boolean(this.cfg.heartbeat && this.cfg.deviceToken);
  }

  /** Everything the overview panel needs, without throwing at the caller. */
  async summary(mac, { ip = '', macs = [] } = {}) {
    if (!this.configured) {
      return {
        configured: false,
        linked: false,
        device: null,
        error: null,
        heartbeat: this.lastHeartbeat,
        heartbeatEnabled: this.heartbeatEnabled,
        // Say what is missing, so "not linked" is actionable instead of a mystery.
        reason: this.cfg.url
          ? 'set TELNO_API_KEY (a registry:read key) so this console can read the estate; TELNO_USERNAME and TELNO_PASSWORD only work where the platform still accepts a password sign-in'
          : 'set TELNO_URL to the platform',
      };
    }
    try {
      const { device, matchedMac } = await this.#match(mac, { ip, macs });
      const own = hex(mac);
      // Two fallbacks, two different stories: the address match means the inventory
      // is stale, while another interface MAC is the same unit (a phone on Wi-Fi, its
      // row keyed on the Wi-Fi MAC). Only the first is a warning.
      const byAddress = Boolean(device) && !matchedMac;
      const byInterface = Boolean(device) && Boolean(matchedMac) && matchedMac !== own;
      return {
        configured: true,
        linked: Boolean(device),
        heartbeatEnabled: this.heartbeatEnabled,
        device: device
          ? {
              id: device.id,
              name: device.name,
              site: device.site_name ?? device.site ?? '',
              extension: device.extension ?? '',
              status: device.status ?? 'unknown',
              firmware: device.firmware ?? '',
              ip: device.addr ?? device.ip ?? '',
              // The platform sends camelCase here; snake_case is kept for older rows.
              lastSeenAt: device.last_seen_at ?? device.lastSeenAt ?? '',
              model: device.model ?? '',
              // `via: 'address'` means this row is the terminal at that address but
              // its MAC is not one the phone reports: the platform is out of date.
              // `via: 'interface'` means the row matched the unit's other factory MAC
              // (its Wi-Fi interface), which is the interface it is actually using.
              via: byAddress ? 'address' : byInterface ? 'interface' : 'mac',
              note: byAddress
                ? `Matched by address: the estate row carries MAC ${device.mac || '(none)'}, but this device reports ${mac}.`
                : byInterface
                  ? `Matched on this unit's Wi-Fi interface MAC (${device.mac || matchedMac}); the console reads ${mac} as its hardware MAC.`
                  : '',
            }
          : null,
        error: null,
        heartbeat: this.lastHeartbeat,
      };
    } catch (error) {
      return {
        configured: true,
        linked: false,
        device: null,
        error: error.message,
        heartbeat: this.lastHeartbeat,
        heartbeatEnabled: this.heartbeatEnabled,
      };
    }
  }
}
