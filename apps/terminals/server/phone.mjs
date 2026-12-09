/**
 * Transport for the handset's own web API.
 *
 * The phone (firmware 96.x) exposes a JSON API under /api: a form-encoded
 * login sets a JSESSIONID cookie, and every other call rides that cookie.
 * Two behaviours are deliberate here:
 *
 *  - the session is transparent. A call that comes back `noauth` re-logs in
 *    once and retries, so an idle console does not start failing at 30 minutes;
 *  - TLS is not silently trusted. The phone ships a self-signed certificate, so
 *    `rejectUnauthorized` is off by design, but PHONE_FINGERPRINT can pin the
 *    exact certificate and a pin that changed is reported as an error rather
 *    than ignored.
 */

import https from 'node:https';
import { phone as phoneConfig } from './config.mjs';

const MESSAGES = {
  error_username_or_password_is_wrong: 'The phone rejected the console login. Check PHONE_USER / PHONE_PASS.',
  error_not_found: 'The phone does not expose that setting.',
  error_invalid_request_body_info: 'The phone rejected the request body.',
  error_invalid_cfg_info: 'The phone does not know that configuration key.',
  error_contacts_list_is_changed: 'The phone\'s contact list changed while this was rendering. Reload.',
};

export class PhoneError extends Error {
  constructor(message, { code = 'api', status = 0, detail = '' } = {}) {
    super(message);
    this.name = 'PhoneError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

const agent = new https.Agent({ keepAlive: true, maxSockets: 4, rejectUnauthorized: false });

export class Phone {
  constructor(options = {}) {
    this.cfg = { ...phoneConfig, ...options };
    this.session = null;
    this.loginInFlight = null;
    this.lastLoginAt = 0;
    this.certificate = null;
    // State-changing requests must carry the token the phone hands out with its
    // own web UI (`wui.common.token`). The vendor SPA appends it to every POST;
    // without it the handset answers `ret: failed` with no reason at all, which
    // is exactly how a dial request was being refused.
    this.token = '';
  }

  get base() {
    return `${this.cfg.scheme}://${this.cfg.host}:${this.cfg.port}`;
  }

  /** One request, no session logic. Resolves with the parsed JSON body. */
  #send(pathname, { method = 'GET', json, form, cookie } = {}) {
    return new Promise((resolve, reject) => {
      const url = new URL(pathname, this.base);
      if (method !== 'GET' && this.token) url.searchParams.set('token', this.token);
      let payload = null;
      const headers = { Accept: 'application/json' };
      if (json !== undefined) {
        payload = Buffer.from(JSON.stringify(json));
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = payload.length;
      } else if (form !== undefined) {
        payload = Buffer.from(new URLSearchParams(form).toString());
        headers['Content-Type'] = 'application/x-www-form-urlencoded';
        headers['Content-Length'] = payload.length;
      }
      if (cookie) headers.Cookie = cookie;

      // A URL spread is empty (its parts are prototype getters), so the request
      // options are built explicitly — spreading would dial localhost.
      const req = https.request(
        {
          protocol: url.protocol,
          hostname: url.hostname,
          port: url.port || 443,
          path: `${url.pathname}${url.search}`,
          method,
          headers,
          agent,
          timeout: this.cfg.timeoutMs,
        },
        (res) => {
          const peer = res.socket?.getPeerCertificate?.();
          if (!this.certificate) {
            this.certificate = {
              fingerprint256: peer?.fingerprint256 ?? '',
              subject: peer?.subject ?? null,
              validTo: peer?.valid_to ?? '',
            };
          }

          // A pin is only worth having if it is checked. The handset's certificate
          // is self-signed and therefore trusted unverified, so without this a
          // swapped certificate on the same address would be accepted in silence.
          if (this.cfg.fingerprint) {
            const observed = String(peer?.fingerprint256 ?? '').replace(/:/g, '').toLowerCase();
            if (observed !== this.cfg.fingerprint) {
              res.destroy();
              return reject(
                new PhoneError(
                  observed
                    ? `The phone presented a different certificate (${observed.slice(0, 16)}…) than the pinned one. Nothing was sent; check whether the handset was replaced or re-flashed, then update PHONE_FINGERPRINT.`
                    : 'The phone presented no certificate this console could read, and a pinned certificate is configured.',
                  { code: 'certificate', status: 502, detail: observed.slice(0, 16) }
                )
              );
            }
          }
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body;
            try {
              body = text ? JSON.parse(text) : null;
            } catch {
              body = { ret: 'ok', data: text };
            }
            resolve({ status: res.statusCode, headers: res.headers, body, text });
          });
        }
      );
      req.on('timeout', () => req.destroy(new PhoneError(`The phone did not answer within ${this.cfg.timeoutMs} ms.`, { code: 'timeout' })));
      req.on('error', (error) => {
        if (error instanceof PhoneError) return reject(error);
        const hint = error.code === 'ECONNREFUSED'
          ? 'Nothing is listening on that address and port.'
          : error.code === 'ENOTFOUND'
            ? 'That host name does not resolve.'
            : error.code === 'EHOSTUNREACH' || error.code === 'ETIMEDOUT'
              ? 'The phone is unreachable from this machine.'
              : error.message;
        reject(new PhoneError(`Cannot reach the phone at ${this.base}: ${hint}`, { code: 'unreachable', detail: error.code ?? '' }));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  /** Establish a session. Concurrent callers share one login. */
  async login() {
    if (this.loginInFlight) return this.loginInFlight;
    this.loginInFlight = (async () => {
      const res = await this.#send('/api/auth/login', {
        method: 'POST',
        form: { username: this.cfg.user, pwd: this.cfg.password },
      });
      const cookie = [res.headers['set-cookie'] ?? []]
        .flat()
        .map((line) => String(line).split(';')[0])
        .filter((part) => part.includes('='))
        .join('; ');
      const body = res.body ?? {};
      if (body.ret === 'ok' && cookie) {
        this.session = cookie;
        this.lastLoginAt = Date.now();
        // The token is issued per session; a stale one is worse than none, so
        // fetch it here and keep it for the life of the session.
        this.token = '';
        try {
          const wui = await this.#send('/api/common/info', { method: 'POST', json: { idlist: ['wui'] }, cookie });
          this.token = String(wui.body?.data?.['wui.common.token'] ?? '');
        } catch {
          this.token = '';
        }
        return { ok: true };
      }
      const key = body?.error?.msg ?? '';
      // Too many attempts puts the handset's web interface into a timed lock:
      // login itself is refused with `webStatus: lock` until it expires, and
      // reads/actions are blocked meanwhile. Say that instead of "auth failed".
      const webStatus = body?.error?.webStatus ?? body?.webStatus ?? '';
      if (webStatus === 'lock') {
        const mins = body?.error?.lockTime ?? body?.lockTime ?? '';
        throw new PhoneError(
          `The handset has locked its web interface after too many attempts${mins ? ` (about ${mins} minutes)` : ''}. Wait for the lock to clear, then try again.`,
          { code: 'locked', status: 423, detail: String(mins) }
        );
      }
      throw new PhoneError(MESSAGES[key] ?? (key || `Login failed with HTTP ${res.status}.`), {
        code: 'auth',
        status: res.status,
        detail: key,
      });
    })().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  /**
   * A request that owns the session: log in if needed, and retry exactly once
   * when the phone answers `noauth` (session expired or phone rebooted).
   */
  async call(pathname, options = {}) {
    if (!this.session) await this.login();
    const attempt = async () =>
      this.#send(pathname, { ...options, cookie: this.session ?? undefined });

    let res = await attempt();
    const expired = res.status === 401 || res.body?.error?.webStatus === 'noauth' || res.body?.webStatus === 'noauth';
    if (expired) {
      this.session = null;
      this.token = '';
      await this.login();
      res = await attempt();
    }

    const body = res.body ?? {};
    if (body.ret === 'failed') {
      const key = body?.error?.msg ?? '';
      const code = key === 'error_username_or_password_is_wrong' ? 'auth' : 'api';
      // Some refusals carry no message at all (a dial on a line with no
      // registration is one), so do not claim an HTTP status that did not cause it.
      const fallback = key ? `The phone refused that request (${key}).` : 'The handset refused that request without saying why.';
      throw new PhoneError(MESSAGES[key] ?? fallback, {
        code,
        status: res.status,
        detail: key,
      });
    }
    if (res.status >= 400) {
      throw new PhoneError(`The phone answered HTTP ${res.status}.`, { code: 'api', status: res.status });
    }
    return body;
  }

  /** Raw config groups, e.g. ['wui','system','network','account']. */
  async info(ids) {
    const body = await this.call('/api/common/info', { method: 'POST', json: { idlist: ids } });
    return body.data ?? {};
  }

  async talking() {
    const body = await this.call('/api/common/info/status/talking');
    return Boolean(body.data);
  }

  async wifi() {
    try {
      const body = await this.call('/api/device/wifiinfo');
      return body.data ?? null;
    } catch {
      return null;
    }
  }

  async memory() {
    try {
      const body = await this.call('/api/common/getmemoryinfo');
      return typeof body.data === 'string' ? body.data : '';
    } catch {
      return '';
    }
  }

  async callLog() {
    const body = await this.call('/api/contacts/calllog');
    const data = body.data ?? {};
    return { calls: Array.isArray(data.calls) ? data.calls : [], contacts: data.contacts ?? {} };
  }

  async contacts() {
    const body = await this.call('/api/contacts/localcontacts');
    const data = body.data ?? {};
    return { total: Number(data.total ?? 0), list: Array.isArray(data.list) ? data.list : [] };
  }

  /**
   * Place a call. `type` is the list the number came from and `acc` the account
   * id, exactly as the vendor's own web UI sends it:
   *   POST /api/contacts/dial?type=1&acc=1&num=<number>
   */
  async dial(number, { account = '1', type = '1' } = {}) {
    const query = new URLSearchParams({ type: String(type), acc: String(account), num: String(number) });
    const body = await this.call(`/api/contacts/dial?${query}`, { method: 'POST' });
    return body.ret === 'ok';
  }

  async hangup() {
    const body = await this.call('/api/contacts/hangup', { method: 'POST' });
    return body.ret === 'ok';
  }

  /**
   * Stage configuration changes on the handset.
   *
   * The vendor web UI never writes a setting directly: it posts the whole edited page
   * to `writeconfig`, which answers `data: "change"` and only *caches* the change,
   * then commits the cache with `applycacheconfig`. Both halves are here for that
   * reason — a staged value the phone has not applied would read back unchanged.
   */
  async writeConfig(changes) {
    const body = await this.call('/api/inner/writeconfig', { method: 'POST', json: { formData: changes } });
    return { accepted: body.ret === 'ok', result: body.data ?? null };
  }

  /** Commit what `writeConfig` staged. */
  async applyConfig() {
    const body = await this.call('/api/common/applycacheconfig', { method: 'POST', json: {} });
    return { applied: body.ret === 'ok' && body.data !== false, result: body.data ?? null };
  }

  /** The handset's exported configuration file, when this firmware offers one. */
  async exportConfig() {
    const body = await this.call('/api/diagnosis/cfg/file', { method: 'POST', json: {} });
    return body;
  }

  async reboot() {
    const body = await this.call('/api/system/reboot', { method: 'POST' });
    return body.ret === 'ok';
  }

  async logout() {
    try {
      await this.call('/api/auth/logout', { method: 'POST' });
    } finally {
      this.session = null;
    }
  }
}

export const phone = new Phone();
