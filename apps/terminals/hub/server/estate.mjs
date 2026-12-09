/**
 * The estate link — does the platform know the devices behind these consoles?
 *
 * The three consoles each carry their own optional check-in. This is the other
 * half: one read of the platform's device inventory, paired to the MACs the
 * consoles report, so an operator can see on one page whether the estate is
 * tracking the equipment in front of them.
 *
 * One read, not three. Every card would otherwise need its own credentials and
 * its own session against the platform, and the page would have three chances to
 * disagree with itself about which devices exist.
 *
 * Nothing here is required: with no sign-in the page says the estate is not
 * linked and every console keeps working against its device alone.
 */

export class EstateError extends Error {
  constructor(message, { code = 'api' } = {}) {
    super(message);
    this.name = 'EstateError';
    this.code = code;
  }
}

/** A MAC is compared as hex digits: the platform, the phone and the base all punctuate it differently. */
export const macKey = (value) => String(value ?? '').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();

/** An address is compared as written: only the case and a trailing root dot are noise. */
export const addressKey = (value) => String(value ?? '').trim().toLowerCase().replace(/\.$/, '');

/**
 * Every MAC that names this console's device, primary first.
 *
 * A unit can hold two factory MACs — a T54W has one wired interface and one Wi-Fi
 * interface — and the platform's row is keyed on whichever interface the unit was
 * provisioned on. Any of them is this device, not a mismatched row.
 */
const productMacs = (product) => {
  const keys = [product.mac, ...(Array.isArray(product.macs) ? product.macs : [])]
    .map(macKey)
    .filter((key) => key.length === 12);
  return [...new Set(keys)];
};

/** The fields the page shows, from the names the platform actually sends. */
const shape = (row) => ({
  name: row.name ?? '',
  site: row.site_name ?? row.site ?? '',
  extension: row.extension ?? '',
  status: row.status ?? 'unknown',
  lastSeenAt: row.last_seen_at ?? row.lastSeenAt ?? '',
  model: row.model ?? '',
});

const detailOf = (payload, status) => {
  const detail = payload?.error?.message ?? payload?.message ?? payload?.error ?? `HTTP ${status}`;
  return typeof detail === 'string' ? detail : JSON.stringify(detail);
};

export class EstateLink {
  constructor(cfg, { fetchImpl = fetch, now = () => Date.now() } = {}) {
    this.cfg = cfg;
    this.fetch = fetchImpl;
    this.now = now;
    // The platform authenticates a reader with a machine key (`x-api-key`) or an
    // owner session cookie from POST /api/auth/login. The key is what this
    // deployment uses; the session is the fallback, and that login takes the
    // account's *email*, which is what TELNO_USERNAME carries.
    this.session = { cookie: '', at: 0 };
    // Last good inventory, kept so a platform that blinks does not make the
    // estate look empty. `at` is when that read happened, and the page shows it.
    this.cache = { at: 0, rows: [], error: null };
    // A sign-in refusal is worth stating in one sentence, not retrying every refresh.
    this.blockedUntil = 0;
  }

  get configured() {
    if (!this.cfg.url) return false;
    return Boolean(this.cfg.apiKey || (this.cfg.username && this.cfg.password));
  }

  /** What is missing, in the words an operator can act on. */
  get unlinkedReason() {
    if (!this.cfg.url) return 'TELNO_URL is not set.';
    if (!this.cfg.apiKey && (!this.cfg.username || !this.cfg.password)) {
      return 'TELNO_API_KEY is not set (nor TELNO_USERNAME and TELNO_PASSWORD), so this page cannot read the platform.';
    }
    return '';
  }

  /**
   * Sign in as the owner and keep the session cookie.
   *
   * Kept off `rows()` so a 401 mid-life can re-sign-in once instead of the page
   * showing "the estate refused the inventory" for a session that simply expired.
   */
  async #signIn() {
    const response = await this.fetch(`${this.cfg.url}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ email: this.cfg.username, password: this.cfg.password }),
      signal: AbortSignal.timeout(this.cfg.timeoutMs),
    });
    const cookie = (response.headers?.getSetCookie?.() ?? []).map((entry) => String(entry).split(';')[0]).join('; ');
    if (response.status === 429) {
      throw new EstateError(
        'The platform is rate-limiting this page\'s sign-in (429). Set TELNO_API_KEY so it reads the estate with a machine key instead of signing in.',
        { code: 'rate_limited' }
      );
    }
    if (!response.ok || !cookie) {
      let detail = null;
      try {
        detail = JSON.parse(await response.text());
      } catch {
        detail = null;
      }
      throw new EstateError(`The estate refused this page's sign-in: ${detailOf(detail, response.status)}`, { code: 'auth' });
    }
    this.session = { cookie, at: this.now() };
    return cookie;
  }

  /**
   * The platform's device rows, cached for the refresh window so a page that
   * reloads every 10 s does not become a load test on the estate. Never throws:
   * an unreachable platform is a state this page has to be able to draw.
   */
  async rows({ maxAgeMs = this.cfg.refreshMs } = {}) {
    if (!this.configured) return { at: 0, rows: [], error: null };
    if (this.now() - this.cache.at < maxAgeMs) return this.cache;
    // A rate-limited platform has already been asked; another request inside its
    // window only keeps the refusal up. The cached answer (and its error) stands.
    if (this.now() < this.blockedUntil) return this.cache;

    const at = this.now();
    try {
      // A key is the whole of the authentication, and it is what this deployment
      // uses: the platform's password door is closed now that Cerulean signs
      // people in, so POST /api/auth/login answers 403 and a login-based reader
      // has nothing left to do. The session path stays for platforms that still
      // take a password.
      const authHeaders = () =>
        this.cfg.apiKey ? { 'x-api-key': this.cfg.apiKey } : { cookie: this.session.cookie };
      if (!this.cfg.apiKey && !this.session.cookie) await this.#signIn();
      const read = () => this.fetch(`${this.cfg.url}/api/estate/devices`, {
        headers: { ...authHeaders(), accept: 'application/json' },
        signal: AbortSignal.timeout(this.cfg.timeoutMs),
      });
      let response = await read();
      // A session has a life; a 401 means "sign in again", not "this page is wrong".
      if (response.status === 401 && !this.cfg.apiKey) {
        this.session = { cookie: '', at: 0 };
        await this.#signIn();
        response = await read();
      }
      const text = await response.text();
      let payload = null;
      try {
        payload = text ? JSON.parse(text) : null;
      } catch {
        payload = null;
      }
      if (response.status === 429) {
        throw new EstateError(
          `The platform is rate-limiting this page: ${detailOf(payload, 429)}. Set TELNO_API_KEY so it reads the estate with a machine key instead of signing in.`,
          { code: 'rate_limited' }
        );
      }
      if (!response.ok) {
        const code = response.status === 401 || response.status === 403 ? 'auth' : 'api';
        throw new EstateError(`The estate refused the inventory request: ${detailOf(payload, response.status)}`, { code });
      }
      // The platform answers `{ items: [...] }`; the other shapes are kept so a
      // gateway or a stub in front of it does not read as an empty estate.
      const list = Array.isArray(payload)
        ? payload
        : payload?.devices ?? payload?.items ?? payload?.data ?? [];
      this.cache = { at, rows: Array.isArray(list) ? list : [], error: null };
    } catch (error) {
      const isTimeout = error?.name === 'TimeoutError';
      const message = isTimeout
        ? `The estate at ${this.cfg.url} did not answer in time.`
        : error instanceof EstateError
          ? error.message
          : `Cannot reach the estate at ${this.cfg.url}.`;
      // Keep the last good rows, and remember when they were read: stale
      // inventory plus a visible error beats an empty estate.
      if (error?.code === 'rate_limited') this.blockedUntil = this.now() + 60_000;
      this.cache = { at, rows: this.cache.rows, error: message };
    }
    return this.cache;
  }
}

/**
 * Pair each console's device to its estate row.
 *
 * The four answers are deliberately separate, because an operator acts on them
 * differently: the platform is not linked, the platform is unreachable, the
 * device is not in the inventory, or the device is there.
 *
 * @param {Array<{ mac?: string, ip?: string }>} products
 * @param {EstateLink} link
 */
export async function attachEstate(products, link, options = {}) {
  if (!link.configured) {
    return {
      estate: {
        configured: false,
        url: link.cfg.url,
        linked: false,
        devices: 0,
        at: null,
        error: null,
        reason: link.unlinkedReason,
      },
      products: products.map((product) => ({ ...product, estate: { state: 'unlinked' } })),
    };
  }

  const { rows, at, error } = await link.rows(options);
  const byMac = new Map();
  for (const row of rows) {
    const key = macKey(row?.mac);
    if (key && !byMac.has(key)) byMac.set(key, row);
  }
  // The address is the second key. A platform row keeps the MAC it was created
  // with, and that unit is often not the one holding the address now — so a row
  // whose MAC does not match can still be this terminal. Matching on the address
  // is reported as such, never silently, because the inventory is what is wrong.
  const byAddress = new Map();
  for (const row of rows) {
    const address = addressKey(row?.ip ?? row?.addr);
    if (address && !byAddress.has(address)) byAddress.set(address, row);
  }

  const paired = products.map((product) => {
    if (error) return { ...product, estate: { state: 'unavailable', error } };
    const keys = productMacs(product);
    // No MAC means the console could not read its own device; that is not the
    // same as the platform not knowing it.
    if (!keys.length) return { ...product, estate: { state: 'unknown' } };
    const [key, ...otherKeys] = keys;
    const row = byMac.get(key);
    if (row) return { ...product, estate: { state: 'linked', ...shape(row) } };

    // The unit's other interface (its Wi-Fi MAC) is still the same unit. The link is
    // normal — it is the interface in use — so it is not shown as an inventory fault.
    const otherKey = otherKeys.find((candidate) => byMac.has(candidate));
    if (otherKey) {
      const otherRow = byMac.get(otherKey);
      return {
        ...product,
        estate: {
          state: 'linked',
          ...shape(otherRow),
          via: 'interface',
          note: `Matched on this unit's Wi-Fi interface MAC (${otherRow.mac ?? otherKey}); the console reads ${product.mac} as its hardware MAC.`,
        },
      };
    }

    const address = addressKey(product.ip);
    const sameAddress = address ? byAddress.get(address) : null;
    if (!sameAddress) return { ...product, estate: { state: 'missing' } };
    return {
      ...product,
      estate: {
        state: 'linked',
        ...shape(sameAddress),
        via: 'address',
        note: `Matched by address: the estate row at ${product.ip} carries MAC ${sameAddress.mac ?? '(none)'}, but the device reports ${product.mac}.`,
      },
    };
  });

  return {
    estate: {
      configured: true,
      url: link.cfg.url,
      linked: !error,
      devices: byMac.size,
      at: at ? new Date(at).toISOString() : null,
      error: error ?? null,
      reason: '',
    },
    products: paired,
  };
}
