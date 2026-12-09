/**
 * Telno DP750-family transport — used by the HT8022026 console and the DP7502026
 * console, which front the same firmware from two different product shapes.
 *
 * The unit runs lighttpd in front of a GWT web application. Everything here was
 * recovered from a live unit (firmware 1.0.21.33) rather than from a datasheet:
 *
 *   POST /cgi-bin/dologin          username=&password=  -> { body: { sid, role } }
 *                                  sets `session-identity` and `session-role` cookies
 *   POST /cgi-bin/api.values.get   request=P1:P2:P3     -> { body: { P1: "…" } }
 *   POST /cgi-bin/api.values.post  P47=value&sid=…      -> { body: { status: "right" } }
 *   GET  /cgi-bin/api-get_device_status                 -> core/subscription flags
 *   GET  /cgi-bin/callhistories?action=page&hs=all
 *   GET  /cgi-bin/dologout
 *
 * Two behaviours matter and are handled here, not left to every caller:
 *
 *   1. Every request carries `sid=<session id>` in addition to the cookie. A `sid`
 *      is short-lived: a write with a stale one answers `session-expired`, so writes
 *      re-authenticate and retry once instead of surfacing a mystery failure.
 *   2. `api.values.get` only returns values that are *explicitly set*. An absent or
 *      empty string is "this device is on its default", not "the field is broken".
 */
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export class DeviceError extends Error {
  constructor(message, { code = 'device', status = 502, detail = '' } = {}) {
    super(message);
    this.name = 'DeviceError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

const MESSAGES = {
  'session-expired': 'The device session expired before the change was applied.',
  'MSG_ADMIN_ERROR': 'The device rejected the login.',
};

/**
 * Read an HTTP response the way curl does, not the way a strict parser does.
 *
 * One HT802 on this estate writes a **doubled status line**:
 *
 *     HTTP/1.0 200 OK\r\n
 *     HTTP/1.1 200 OK\n
 *     Content-Type: text/html; charset=utf-8\n
 *     ...
 *
 * The second status line is not a legal header, so Node's parser refuses the entire
 * reply (`HPE_INVALID_HEADER_TOKEN`) and this console reported a working handset as
 * having "stopped running". A browser ignores it. So does this: the first status line
 * wins, any later one is dropped, and the body is whatever follows the header block.
 */
export function parseRawResponse(raw) {
  const text = String(raw ?? '');
  const status = Number((text.match(/^HTTP\/1\.[01] (\d{3})/) ?? [])[1] ?? 0);
  const at = text.search(/\r?\n\r?\n/);
  const head = at === -1 ? text : text.slice(0, at);
  const body = at === -1 ? '' : text.slice(at).replace(/^(\r?\n)+/, '');
  const headers = {};
  for (const line of head.split(/\r?\n/).slice(1)) {
    if (/^HTTP\//.test(line)) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers[key] = headers[key] === undefined ? value : `${headers[key]}, ${value}`;
  }
  return { status, headers, text: body };
}

/**
 * The firmware a page states, if it states one.
 *
 * It cannot be "the first version-shaped token on the page": the HT802's config
 * page now contains the provisioning server's own address, and taking
 * 192.168.1.53 for a version is worse than reporting nothing. Only a value that
 * follows a firmware/software/program label is accepted.
 */
export function firmwareFromConfig(html) {
  const match = String(html ?? '').match(/(?:firmware|software|program)[^0-9]{0,120}?(\d+\.\d+\.\d+\.\d+)/i);
  return match ? match[1] : '';
}

/**
 * Which login form a page carries.
 *
 * The DP750 family's newer build serves its form at `/cgi-bin/login` and posts a
 * plain `password`; the HT802's older mini_httpd build serves it at `/` and posts
 * only `P2` (the password, base64, as its own `onsubmit` rewrites it) plus a
 * per-visit `gnkey`. Reading the wrong page and guessing the shape is what locked
 * a healthy HT802's web login: four plain-shaped attempts are enough.
 */
export function loginShapeFrom(html) {
  const text = String(html ?? '');
  const hasP2 = /name="P2"/i.test(text);
  const hasPlain = /name="password"/i.test(text);
  const gnkey = (text.match(/name="gnkey"[^>]*value="?([^"\s>]+)/i) ?? [])[1] ?? '';
  // The form carries a per-visit token; posting without it is refused.
  const sessionToken = (text.match(/name="session_token"[^>]*value="([^"]*)"/i) ?? [])[1] ?? '';
  const form = /action=["']?\/?cgi-bin\/dologin/i.test(text) || hasP2 || hasPlain;
  return { base64Password: hasP2 && !hasPlain, gnkey, sessionToken, form };
}

/**
 * Is the reply the unit's own lock-out page?
 *
 * This firmware locks its web login after repeated failures, and **each request
 * while locked restarts the timer**. A console that keeps polling therefore keeps a
 * healthy handset locked out forever — which is exactly what happened here: the hub
 * asks every 10 seconds, so the lock never expired. Reading the state is what lets a
 * console stop asking.
 */
/**
 * How long to stay quiet when the unit says "locked" with no countdown.
 *
 * 900 s is this family's factory lock, and it is too short for the DP750 base:
 * measured on 1.0.21.33, 16 min 13 s of total silence still answered `locked`, and
 * the login only succeeded about 20 min after the last refusal. Waiting the factory
 * 900 s therefore probes *inside* the window, and a probe while locked restarts the
 * lock — the cycle that made a healthy base look permanently broken. 1500 s is the
 * first wait comfortably past the measured window.
 */
const LOCKED_NO_COUNTDOWN_SEC = 1500;

export function lockInfo(raw) {
  const text = String(raw ?? '');
  // Two shapes say the same thing: the page a browser gets, and the JSON the unit's
  // own lock-status endpoint returns.
  const pageLocked = /has been locked|locked due to too many/i.test(text)
    || /"locked"\s*:\s*"?true"?/i.test(text);
  // The base answers a refused login *while locked* as
  // `{"response":"error","body":"locked"}` — no countdown, no page wording.
  // Missing this shape is not a cosmetic misread: the console then treats the
  // lock as a wrong password, backs off, and tries again, and every attempt
  // restarts the lock, so the base never unlocks at all.
  const wordLocked = /"body"\s*:\s*"locked"/i.test(text);
  if (!pageLocked && !wordLocked) return { locked: false, remainSec: 0 };
  // The page's countdown is filled in by script, so the only synchronous statement
  // of the wait is the lock-out endpoint's JSON. A stated countdown is always
  // believed; only the shapes that state nothing fall back to a default.
  const remain = text.match(/"remain"\s*:\s*"?(\d+)/);
  if (remain) return { locked: true, remainSec: Number(remain[1]) };
  return { locked: true, remainSec: wordLocked ? LOCKED_NO_COUNTDOWN_SEC : 900 };
}

export class Dp750Device {
  constructor({ host, user, password, port = 443, scheme = 'https', timeoutMs = 12000, noun = 'handset' }) {
    this.host = host;
    // What an error calls this device. One firmware, two products: the HT802
    // console fronts a handset-shaped ATA, the DP750 console fronts a base, and
    // an operator should not be told to look for a "handset" when the box is a base.
    this.noun = noun;
    this.port = port;
    this.scheme = scheme;
    this.user = user;
    this.password = password;
    this.timeoutMs = timeoutMs;
    // Only an https unit has a certificate worth skipping. An older base serves
    // its web interface over plain http, and a TLS agent there fails at connect.
    this.agent = scheme === 'http'
      ? undefined
      : new https.Agent({
        rejectUnauthorized: false, // the factory certificate is self-signed
        keepAlive: true,
        maxSockets: 4,
      });
    this.session = null;      // { sid, cookies }
    this.rawOnly = false;     // this unit's replies need the tolerant reader
    this.valuesUnsupported = false;  // this unit has no values API to ask
    this.legacyCache = null;  // { at, value } — this unit answers its pages slowly
    this.certificate = null;  // observed peer certificate, for the overview
    this.loginInFlight = null;
    // When the unit has locked its login, this is the instant it said it would
    // accept another. Until then nothing is sent: asking extends the lock.
    this.lockedUntil = 0;
    // A rejected login is not a lock, but five of them become one. After a refusal
    // this console waits before trying again, so a 10-second status board cannot
    // walk a working unit into its own lockout.
    this.authBackoffUntil = 0;
    this.authFailures = 0;
    // The handset keeps ONE web session per administrator. Two in-flight logins
    // evict each other, and the loser then reads empty values instead of an
    // error, so every request is serialised through this chain.
    this.queue = Promise.resolve();
  }

  get base() {
    return `${this.scheme}://${this.host}:${this.port}`;
  }

  #send(pathname, { method = 'POST', body, cookie, timeoutMs } = {}) {
    const payload = body === undefined ? null : Buffer.from(
      typeof body === 'string' ? body : new URLSearchParams(body).toString()
    );
    const headers = { Accept: 'application/json, text/plain, */*' };
    if (payload) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      headers['Content-Length'] = payload.length;
    }
    if (cookie) headers.Cookie = cookie;
    // Once a unit has shown it writes a doubled status line, every later request
    // goes straight to the raw reader. Offering it to the strict parser first costs
    // a wait for a reply that parser will only throw away, and this console's whole
    // state read then takes longer than the hub is willing to wait for it.
    if (this.rawOnly) {
      return this.#sendRaw(pathname, { method, body: payload, headers, timeoutMs });
    }
    return new Promise((resolve, reject) => {

      const secure = this.scheme !== 'http';
      const req = (secure ? https : http).request(
        {
          hostname: this.host,
          port: this.port,
          path: pathname,
          method,
          headers,
          ...(secure ? { agent: this.agent, rejectUnauthorized: false } : {}),
          // An older base sends `Content-Type: text/html; charset=%s` on its CGI
          // replies, which is not a legal header. The strict parser throws the
          // whole response away as a parse error; a lenient one keeps the status,
          // so the console can report what the base actually answered.
          insecureHTTPParser: true,
          timeout: timeoutMs ?? this.timeoutMs,
        },
        (res) => {
          if (secure && !this.certificate) {
            const peer = res.socket?.getPeerCertificate?.();
            this.certificate = {
              fingerprint256: peer?.fingerprint256 ?? '',
              subject: peer?.subject ?? null,
              validTo: peer?.valid_to ?? '',
            };
          }
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let json;
            try {
              json = text ? JSON.parse(text) : null;
            } catch {
              json = { raw: text };
            }
            resolve({ status: res.statusCode, headers: res.headers, body: json, text });
          });
        }
      );
      req.on('timeout', () => req.destroy(new DeviceError(`The ${this.noun} did not answer in time.`, { code: 'timeout', status: 504 })));
      req.on('error', (error) => {
        // destroy() with a reason re-emits it as 'error', so the timeout error would
        // otherwise be rewrapped as "unreachable" and the console would report a
        // dead network for a handset that is merely slow.
        if (error instanceof DeviceError) return reject(error);
        // A protocol fault is the unit answering badly, not the network failing.
        // A base whose web service has stopped sends a bare status line or a
        // header the parser cannot accept; calling that "unreachable" sends an
        // operator to the switch when the answer is at the unit.
        // A doubled status line is this firmware's own habit, not a dead service:
        // re-read the same request over a raw socket before calling the unit broken.
        if (String(error.code ?? '').startsWith('HPE_')) {
          this.rawOnly = true;
          return this.#sendRaw(pathname, { method, body: payload, headers, timeoutMs }).then(resolve, reject);
        }
        const hint = error.code === 'ECONNREFUSED'
          ? 'Nothing is listening on that address and port.'
          : error.code === 'ENOTFOUND'
            ? 'That host name does not resolve.'
            : error.code === 'EHOSTUNREACH' || error.code === 'ETIMEDOUT'
              ? `The ${this.noun} is unreachable from this machine.`
              : error.message;
        reject(new DeviceError(`Cannot reach the ${this.noun} at ${this.base}: ${hint}`, { code: 'unreachable', detail: error.code ?? '' }));
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  /**
   * The same request over a raw socket, for a reply the HTTP parser refuses.
   *
   * This firmware writes a doubled status line (`HTTP/1.0 200 OK` followed by
   * `HTTP/1.1 200 OK`) on some CGI pages, over HTTPS as well as HTTP. A browser
   * ignores the second line; Node's parser refuses the whole reply, so the
   * tolerant reader has to speak TLS itself when the unit is an https one.
   */
  #sendRaw(pathname, { method = 'POST', body = null, headers = {}, timeoutMs } = {}) {
    return new Promise((resolve, reject) => {
      const secure = this.scheme !== 'http';
      const socket = secure
        // SNI is for names; the units here are normally addressed by IP, and an
        // IP in servername is not just a warning — a strict server can reset it.
        ? tls.connect({
          port: this.port,
          host: this.host,
          ...(net.isIP(this.host) ? {} : { servername: this.host }),
          rejectUnauthorized: false,
        })
        : net.connect(this.port, this.host);
      const chunks = [];
      let done = false;
      let sent = false;
      const finish = (error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        // A unit that resets the connection after its last byte (this firmware does
        // it after a 301) has still answered: use the reply before blaming the
        // network. Only an error with nothing read is a transport failure.
        if (error && chunks.length === 0) return reject(error instanceof DeviceError ? error : new DeviceError(
          `Cannot reach the ${this.noun} at ${this.base}: ${error.message}`,
          { code: 'unreachable', detail: error.code ?? '' },
        ));
        const parsed = parseRawResponse(Buffer.concat(chunks).toString('utf8'));
        let json;
        try {
          json = parsed.text ? JSON.parse(parsed.text) : null;
        } catch {
          json = { raw: parsed.text };
        }
        resolve({ status: parsed.status, headers: parsed.headers, body: json, text: parsed.text });
      };
      const timer = setTimeout(() => finish(new DeviceError(
        `The ${this.noun} did not answer in time.`,
        { code: 'timeout', status: 504 },
      )), timeoutMs ?? this.timeoutMs);
      const send = () => {
        if (sent) return;
        sent = true;
        const lines = [
          `${method} ${pathname} HTTP/1.0`,
          `Host: ${this.host}:${this.port}`,
          ...Object.entries(headers).map(([key, value]) => `${key}: ${value}`),
          '',
          '',
        ].join('\r\n');
        socket.write(lines);
        if (body) socket.write(body);
      };
      // A plain socket connects; a TLS one finishes its handshake after that.
      socket.on(secure ? 'secureConnect' : 'connect', send);
      socket.on('data', (chunk) => chunks.push(chunk));
      // HTTP/1.0 with no content length: the close is the end of the message.
      socket.on('end', () => finish());
      socket.on('close', () => finish());
      socket.on('error', (error) => finish(error));
    });
  }

  /** Locked means locked: nothing is sent until the unit says it will listen. */
  #refuseWhileLocked() {
    const waitMs = this.lockedUntil - Date.now();
    if (waitMs <= 0) return;
    const seconds = Math.ceil(waitMs / 1000);
    throw new DeviceError(
      `The ${this.noun} locked its web login after too many failed attempts. It will accept one in about ${seconds} s; `
        + 'every request while locked restarts that timer, so this console sends nothing until it expires.',
      { code: 'locked', status: 423, detail: String(seconds) },
    );
  }

  /**
   * A refused login backs off instead of being retried by every poll.
   *
   * Five refusals lock this firmware for fifteen minutes, and the lock is the thing
   * an operator cannot clear without walking to the unit. One refusal therefore costs
   * this console a minute of silence, not another attempt.
   */
  #refuseWhileBackedOff() {
    const waitMs = this.authBackoffUntil - Date.now();
    if (waitMs <= 0) return;
    const seconds = Math.ceil(waitMs / 1000);
    throw new DeviceError(
      `The ${this.noun} rejected the last login, so this console is waiting ${seconds} s before trying again `
        + '(five refusals lock the unit for fifteen minutes).',
      { code: 'auth', status: 401, detail: String(seconds) },
    );
  }

  /**
   * Which login shape this firmware wants.
   *
   * Two builds of the same product family disagree: one posts `username` and
   * `password`, the other posts `username`, `P2` (the password, base64) and an
   * anti-CSRF `gnkey`, exactly as its own form's `onsubmit` does. Guessing costs a
   * failed attempt, and five of those lock the unit for fifteen minutes — so the
   * shape is read from the form instead of tried.
   */
  async #loginShape() {
    let shape = { base64Password: false, gnkey: '', sessionToken: '', form: false };
    try {
      const page = await this.#send('/cgi-bin/login', { method: 'GET' });
      shape = loginShapeFrom(page.text);
    } catch {
      /* no page to read: try the other place a form is served */
    }
    // The HT802 build answers `/cgi-bin/login` with an empty 200 and puts the form
    // on the site root instead. Reading only the CGI left this console posting
    // `username`/`password` at a unit that only accepts `P2`/`gnkey` — a refusal
    // that, five times over, is a fifteen-minute lock.
    if (!shape.form) {
      try {
        const root = await this.#send('/', { method: 'GET' });
        const alt = loginShapeFrom(root.text);
        if (alt.form) shape = alt;
      } catch {
        /* still no form: the plain shape is the last resort */
      }
    }
    return shape;
  }

  /** Establish a session. Concurrent callers share one login. */
  async login() {
    this.#refuseWhileLocked();
    this.#refuseWhileBackedOff();
    if (this.loginInFlight) return this.loginInFlight;
    this.loginInFlight = (async () => {
      const shape = await this.#loginShape();
      const credentials = shape.base64Password
        ? {
          username: this.user,
          // The form's own onsubmit replaces the field with `btoa(value)`.
          P2: Buffer.from(this.password, 'utf8').toString('base64'),
          Login: 'Login',
          session_token: shape.sessionToken,
          ...(shape.gnkey ? { gnkey: shape.gnkey } : {}),
        }
        : { username: this.user, password: this.password };
      const res = await this.#send('/cgi-bin/dologin', {
        method: 'POST',
        body: credentials,
      });
      const lock = lockInfo(res.text);
      if (lock.locked) {
        this.lockedUntil = Date.now() + lock.remainSec * 1000;
        throw new DeviceError(
          `The ${this.noun} has locked its web login after too many failed attempts. It will accept one in about ${lock.remainSec} s; `
            + 'nothing is wrong with the unit, and asking again before then only restarts the timer.',
          { code: 'locked', status: 423, detail: String(lock.remainSec) },
        );
      }
      const cookies = [res.headers['set-cookie'] ?? []]
        .flat()
        .map((line) => String(line).split(';')[0])
        .filter((part) => part.includes('='))
        .join('; ');
      const body = res.body ?? {};
      const sid = body?.body?.sid;
      if (body?.response === 'success' && sid) {
        this.session = { sid, cookies };
        return this.session;
      }
      // The HT802 build of this family does not answer with JSON at all: a good
      // login sets `session_id` and returns the configuration page. Reading the
      // cookie as a session is the difference between "login refused" and a
      // console that can see the unit.
      const cookieSid = (cookies.match(/(?:^|;\s*)session_id=([^;\s]+)/i) ?? [])[1];
      const loginForm = /name="P2"/i.test(String(res.text ?? ''));
      if (!sid && cookieSid && !loginForm) {
        this.session = { sid: cookieSid, cookies };
        return this.session;
      }
      const reason = body?.body?.status ?? body?.status ?? '';
      // A base whose web service has stopped answering its CGI still serves its
      // login page, so every configuration request comes back as a bare 301 or an
      // empty 200 — no session, no error text. That is neither a wrong password
      // nor a network fault, and it can only be cleared at the unit itself.
      const noService = res.status === 301
        || res.status === 404
        || (res.status === 200 && !String(res.text ?? '').trim());
      if (noService) {
        throw new DeviceError(
          `The ${this.noun} answers its login page but refuses every configuration request (HTTP ${res.status}), `
            + `so its web service has stopped running. Power-cycle the ${this.noun} to restart it.`,
          { code: 'no_service', status: 502, detail: `http-${res.status}` },
        );
      }
      // Five refusals are a lock, so each one doubles how long this console stays
      // quiet: an operator with the wrong password never walks the unit into it.
      this.authFailures = (this.authFailures ?? 0) + 1;
      this.authBackoffUntil = Date.now()
        + (this.authFailures === 1 ? 60_000 : this.authFailures === 2 ? 300_000 : 900_000);
      throw new DeviceError(MESSAGES[reason] ?? (reason || `Login failed with HTTP ${res.status}.`), {
        code: reason === 'session-expired' ? 'session' : 'auth',
        status: reason ? 502 : res.status,
        detail: reason,
      });
    })().finally(() => {
      this.loginInFlight = null;
    });
    return this.loginInFlight;
  }

  /**
   * One authenticated call. `sid` rides in the query string for GETs and in the
   * body for POSTs, matching what the handset's own web application sends.
   */
  async #call(pathname, options = {}) {
    const run = () => this.#callOnce(pathname, options);
    const next = this.queue.then(run, run);
    // Keep the chain alive even when a request rejects.
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  async #callOnce(pathname, { method = 'POST', params = {}, body = null, retry = true } = {}) {
    this.#refuseWhileLocked();
    this.#refuseWhileBackedOff();
    const session = this.session ?? (await this.login());
    const query = new URLSearchParams({ ...params, sid: session.sid }).toString();
    const payload = body === null ? null : {
      ...body,
      sid: session.sid,
    };
    const res = await this.#send(`${pathname}?${query}`, {
      method,
      body: method === 'GET' ? undefined : payload,
      cookie: session.cookies,
    });

    const status = res.body?.body?.status;
    // A redirect to the login page is the web layer's own way of saying the session
    // is gone — the HT802 build answers authenticated paths that way once its session
    // lapses. Only a 301 that names a destination counts: the same web layer answers
    // a 301 with no `Location` for a path it simply does not have (the values API on
    // the HT802 build), and treating that as an expired session hides the real cause.
    const expired = status === 'session-expired'
      || res.body?.status === 'session-expired'
      || (res.status === 301 && Boolean(res.headers?.location));
    if (expired && retry) {
      this.session = null;
      return this.#callOnce(pathname, { method, params, body, retry: false });
    }
    if (expired) {
      throw new DeviceError(MESSAGES['session-expired'], { code: 'session', status: 409, detail: 'session-expired' });
    }
    if (res.body?.response === 'error') {
      const detail = typeof res.body.body === 'string' ? res.body.body : JSON.stringify(res.body.body ?? {});
      throw new DeviceError(MESSAGES[detail] ?? `The ${this.noun} refused that request (${detail}).`, {
        code: 'api',
        status: 502,
        detail,
      });
    }
    if (res.status >= 400) {
      throw new DeviceError(`The ${this.noun} answered HTTP ${res.status} for ${pathname}.`, {
        code: 'api',
        status: res.status,
      });
    }
    return res.body;
  }

  /** Read parameters. Accepts pvalues (`P47`) or the device's symbolic names. */
  async getValues(names) {
    const list = (Array.isArray(names) ? names : [names]).filter(Boolean);
    if (!list.length) return {};
    // Asked once, then remembered: every probe of a path this unit does not have
    // costs it a round trip of several seconds before the answer comes back.
    if (this.valuesUnsupported) throw this.#noValuesApi();
    // The handset caps the request length, so read in chunks.
    const out = {};
    for (let i = 0; i < list.length; i += 400) {
      const chunk = list.slice(i, i + 400);
      let res;
      try {
        res = await this.#call('/cgi-bin/api.values.get', {
          method: 'POST',
          body: { request: chunk.join(':') },
        });
      } catch (error) {
        // The HT802 build has no values API: the path is simply not there, so the
        // CGI answers 301/404. That is not a broken unit — it means the values live
        // in the pages it serves instead, so say so with a code the console can act on.
        if (error.status === 301 || error.status === 404) {
          this.valuesUnsupported = true;
          throw this.#noValuesApi(`http-${error.status}`);
        }
        throw error;
      }
      // A values API that answers with a page (rather than JSON) does not have one:
      // the CGI on this build returns its configuration HTML for that path.
      if (res && typeof res.raw === 'string') {
        this.valuesUnsupported = true;
        throw this.#noValuesApi('html-instead-of-values');
      }
      Object.assign(out, res.body ?? {});
    }
    return out;
  }

  /**
   * What this unit is and how its two analogue ports are set, read from the pages
   * its own web interface uses.
   *
   * The HT802 build of this firmware (`Server: Grandstream/1.10`, mini_httpd) keeps
   * the FXS settings on `/cgi-bin/config_a1` and `_a2` and the model on the shared
   * config page. Same firmware family as the DP750 base, different web layer — so a
   * console that only knows the values API sees a healthy ATA as "unreachable".
   */
  #noValuesApi(detail = '') {
    return new DeviceError(
      `The ${this.noun} does not serve the values API this console reads; `
        + 'its settings are on its own configuration pages instead.',
      { code: 'legacy', status: 502, detail },
    );
  }

  /**
   * One of this firmware's configuration pages, with the session handled.
   *
   * Saving settings on the unit ends its web session, and the next page request is
   * then answered with the login form *as a 200* rather than an error. Reading that
   * as content is how a configured port turns into "0 of 2 configured": every field
   * is simply absent. So a login page in place of real content costs one re-login.
   */
  async #legacyPage(pathname) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await this.#call(pathname, { method: 'GET' });
      const html = typeof res?.raw === 'string' ? res.raw : '';
      // Not by field name: the real configuration page carries its own `P2` (the
      // administrator password), so that test reads a good page as a login page.
      // The login form's action and the lock page's wording are the reliable tells.
      const isLoginPage = /action="?dologin/i.test(html)
        || /relogin in/i.test(html)
        || /name="password"/i.test(html);
      if (html && !isLoginPage) return html;
      this.session = null;
      await this.login();
    }
    throw new DeviceError(
      `The ${this.noun} kept answering ${pathname} with a login page, so its settings could not be read.`,
      { code: 'legacy', status: 502 },
    );
  }

  /** The raw configuration page for one analogue port, session handled. */
  async legacyPortPage(port) {
    return this.#legacyPage(port === 1 ? '/cgi-bin/config_a1' : '/cgi-bin/config_a2');
  }

  /** Read named fields from a port's own configuration page. */
  async legacyPortFields(port, names) {
    return this.legacyFields(port === 1 ? '/cgi-bin/config_a1' : '/cgi-bin/config_a2', names);
  }

  /**
   * Read named fields from any of this firmware's own configuration forms.
   *
   * The provisioning parameters (`P237`, `P212`, `P145`, `P1414`) live on
   * `/cgi-bin/config`, not on a port page, so reading a write back needs the same
   * parser with a different page.
   */
  async legacyFields(pathname, names) {
    const html = await this.#legacyPage(pathname);
    const wanted = new Set(names);
    const out = Object.fromEntries(names.map((name) => [name, '']));
    // Compared as a whole name. A prefix match reads `P3` as `P35` — the caller ID
    // field — which turned a no-op save into a "name changed" confirmation prompt.
    for (const tag of html.match(/<input[^>]*>/gi) ?? []) {
      const name = (tag.match(/\bname=["']?([^"'\s>]+)/i) ?? [])[1];
      if (!wanted.has(name)) continue;
      out[name] = (tag.match(/\bvalue="([^"]*)"/i) ?? [])[1] ?? '';
    }
    return out;
  }

  /**
   * Save fields through one of this firmware's own configuration forms.
   *
   * Only the named fields are posted, never a replayed page: the port pages carry
   * the SIP password as a blank input, and resubmitting the whole form would send
   * that blank back to the unit. The form's `session_token` and its `update` submit
   * button travel with them, because that is what the unit's CGI checks.
   */
  async legacyUpdate(pathname, fields) {
    const html = await this.#legacyPage(pathname);
    const token = (html.match(/name=["']?session_token["']?[^>]*value=["']?([^"'\s>]+)/i) ?? [])[1] ?? '';
    const session = this.session ?? (await this.login());
    const body = new URLSearchParams({ ...fields, session_token: token, update: 'Update' }).toString();
    const res = await this.#send(pathname.replace(/[^/]+$/, 'update'), {
      method: 'POST', body, cookie: session.cookies,
    });
    // A save ends the web session; the next page request re-logs in on its own.
    this.session = null;
    this.legacyCache = null;
    return { status: res.status, text: String(res.text ?? '') };
  }

  async legacySnapshot() {
    // This unit takes seconds per page. A status board asks far more often than the
    // pages change, so a short cache keeps the console inside the hub's patience.
    if (this.legacyCache && Date.now() - this.legacyCache.at < 30_000) {
      return this.legacyCache.value;
    }
    const page = (pathname) => this.#legacyPage(pathname);

    const config = await page('/cgi-bin/config');
    const model = (config.match(/var\s+model\s*=\s*"([^"]+)"/i) ?? [])[1] ?? '';
    const mac = (config.match(/\b([0-9a-f]{2}[:\-]){5}[0-9a-f]{2}\b/i) ?? [])[0] ?? '';
    const firmware = firmwareFromConfig(config);

    /** The value of the input that follows a field's label on these pages. */
    const field = (html, label) => {
      const at = html.indexOf(label);
      if (at < 0) return '';
      const input = html.slice(at).match(/<input[^>]*>/i);
      return input ? (input[0].match(/value="([^"]*)"/i) ?? [])[1] ?? '' : '';
    };

    const ports = [];
    for (const [port, pathname] of [[1, '/cgi-bin/config_a1'], [2, '/cgi-bin/config_a2']]) {
      const html = await page(pathname);
      ports.push({
        port,
        name: field(html, 'Name:'),
        sipUser: field(html, 'SIP User ID:'),
        authId: field(html, 'Authenticate ID:'),
        server: field(html, 'SIP Server:'),
        proxy: field(html, 'Outbound Proxy:'),
      });
    }
    const value = { model, mac, firmware, ports };
    this.legacyCache = { at: Date.now(), value };
    return value;
  }

  /** Write parameters. Only pvalues persist; symbolic names are display-only. */
  async setValues(values) {
    const body = Object.fromEntries(
      Object.entries(values).filter(([, value]) => value !== undefined && value !== null)
    );
    if (!Object.keys(body).length) return { changed: [] };
    const res = await this.#call('/cgi-bin/api.values.post', { method: 'POST', body });
    const status = res?.body?.status;
    if (status && status !== 'right') {
      throw new DeviceError(`The ${this.noun} did not accept the change (${status}).`, { code: 'api', detail: status });
    }
    return { changed: Object.keys(body) };
  }

  /**
   * System operations the handset accepts by name.
   * `REBOOT` restarts it; `PROV` makes it re-fetch its provisioning file now.
   *
   * A reboot is the one operation whose reply cannot arrive: the unit closes the
   * socket while the CGI that received the command is still running (measured on
   * the DP750 base, where a reboot surfaced as ECONNREFUSED). That is the command
   * taking effect, not the base being unreachable, and reporting it as a failure
   * sends an operator to repair a unit that is already restarting. The result says
   * exactly how far the evidence goes — sent, connection dropped, no reply read —
   * instead of claiming a successful restart nobody observed.
   */
  async sysOperation(request) {
    try {
      const res = await this.#call('/cgi-bin/api-sys_operation', { method: 'POST', body: { request } });
      return res?.body ?? res;
    } catch (error) {
      const dropped = error?.code === 'unreachable'
        && ['ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(String(error.detail ?? ''));
      if (String(request).toUpperCase() !== 'REBOOT' || !dropped) throw error;
      return { status: 'disconnected', disconnected: true, detail: String(error.detail) };
    }
  }

  async deviceStatus() {
    // A unit with no values API has no device-status endpoint either; asking costs a
    // multi-second round trip for a 301.
    if (this.valuesUnsupported) return {};
    const res = await this.#call('/cgi-bin/api-get_device_status', { method: 'GET' });
    return res.body ?? {};
  }

  async callHistory() {
    try {
      const res = await this.#call('/cgi-bin/callhistories', {
        method: 'GET',
        params: { action: 'page', hs: 'all' },
      });
      return res.body ?? res.raw ?? null;
    } catch (error) {
      if (error.code === 'api') return null;
      throw error;
    }
  }

  async logout() {
    try {
      await this.#call('/cgi-bin/dologout', { method: 'GET' });
    } catch {
      /* a failed logout is not worth reporting */
    }
    this.session = null;
  }
}

/**
 * The name the HT802 console knows this transport by. Same class: one firmware,
 * one implementation, two product names.
 */
export { Dp750Device as Ht802 };
