/**
 * What state is a Grandstream unit's web application in?
 *
 * A factory unit and a broken unit can both answer HTTP 200 on port 80 and both
 * show "Grandstream Device Configuration", so the page proves nothing. What tells
 * them apart is the CGI behind the form: a working unit answers a login POST with
 * JSON and a session cookie, while a unit whose web application is not running
 * answers a bare status line and closes the connection.
 *
 * Pure on purpose — it takes the three responses and returns a verdict, so the
 * decision table can be tested without a handset on the bench.
 */

/** @typedef {{ status: number, bytes: number, body?: string, headers?: Record<string,string> }} Response */

const hasSessionCookie = (headers = {}) => {
  const cookies = String(headers['set-cookie'] ?? '');
  return /session-(identity|role)=/i.test(cookies);
};

const looksLikeLoginJson = (body = '') => /"sid"\s*:/.test(body) || /"response"\s*:\s*"success"/.test(body);

/**
 * @param {{ host?: string, root?: Response, login?: Response, dologin?: Response }} probe
 * @returns {{ state: 'administrable'|'stub'|'absent'|'unknown', summary: string,
 *   next: string, evidence: string[] }}
 */
export function classify({ host = '', root, login, dologin } = {}) {
  const evidence = [];
  const r = root ?? { status: 0, bytes: 0 };
  const cgi = login ?? { status: 0, bytes: 0 };
  const post = dologin ?? { status: 0, bytes: 0 };

  const describe = (response) => (response.status
    ? `HTTP ${response.status} (${response.bytes} bytes)`
    : `no complete response${response.error ? `: ${response.error}` : ''}`);
  evidence.push(`GET /                 -> ${describe(r)}`);
  evidence.push(`GET /cgi-bin/login    -> ${describe(cgi)}`);
  evidence.push(`POST /cgi-bin/dologin -> ${describe(post)}`);

  if (!r.status) {
    return {
      state: 'absent',
      summary: `${host || 'The unit'} did not answer on port 80.`,
      next: 'Check the address, the link light and the ARP entry; a unit that is rebooting does this for about a minute.',
      evidence,
    };
  }

  // A login that carries a session is the only proof the application itself ran.
  if (hasSessionCookie(post.headers) || looksLikeLoginJson(post.body ?? '')) {
    return {
      state: 'administrable',
      summary: `${host || 'The unit'} answered a login with a session: its web application is running.`,
      next: 'Point this console at it and apply the plan.',
      evidence,
    };
  }

  // Static page, and a CGI that answers with no headers and no body: the status
  // line is the whole reply. That is not a refused password — a refusal is a page.
  const truncated = post.status > 0 && post.bytes === 0;
  const cgiBroken = (cgi.bytes === 0 && cgi.status > 0) || (cgi.status === 301 && cgi.bytes > 0 && cgi.bytes < 1000);
  // The server is up — it served the page — but the CGI never produces a complete
  // response. A browser reads that as a failed login; it is a dead application.
  const cgiSilent = r.status > 0 && (cgi.status === 0 || post.status === 0);

  if (truncated || cgiBroken || cgiSilent) {
    return {
      state: 'stub',
      summary: `${host || 'The unit'} serves its login page but its web application is not running: a CGI call ends after the status line, or fails before any response arrives.`,
      next: 'Reload the firmware (TFTP/HTTP recovery), then apply the plan. A power cycle and a password change cannot fix this.',
      evidence,
    };
  }

  return {
    state: 'unknown',
    summary: `${host || 'The unit'} answered, but not in a shape this tool recognises.`,
    next: 'Read the raw responses with --raw, then decide.',
    evidence,
  };
}

/**
 * Probe one unit: three requests, nothing written, no credential used beyond the
 * one supplied on the command line.
 */
export async function probeUnit(host, { password = '', timeoutMs = 6000 } = {}) {
  const base = /^https?:\/\//.test(host) ? host.replace(/\/+$/, '') : `http://${host}`;
  const call = async (path, init) => {
    try {
      const response = await fetch(`${base}${path}`, { ...init, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
      const body = await response.text();
      const headers = {};
      for (const [key, value] of response.headers.entries()) headers[key.toLowerCase()] = value;
      return { status: response.status, bytes: Buffer.byteLength(body), body: body.slice(0, 4000), headers };
    } catch (error) {
      // A truncated HTTP response is not a connection failure, and the difference is
      // the whole diagnosis: the socket answered, the CGI did not.
      return { status: 0, bytes: 0, body: '', headers: {}, error: error?.message ?? 'no response' };
    }
  };

  const root = await call('/', { headers: { accept: 'text/html' } });
  const login = await call('/cgi-bin/login', { headers: { accept: 'text/html' } });
  const form = new URLSearchParams();
  if (password) {
    // This firmware family has posted both shapes over the years; send both so the
    // probe says "the CGI is dead" rather than "the password is wrong".
    form.set('username', 'admin');
    form.set('password', password);
    form.set('P2', Buffer.from(password, 'utf8').toString('base64'));
    form.set('Login', 'Login');
  }
  const dologin = await call('/cgi-bin/dologin', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });

  return { host: base, root, login, dologin, verdict: classify({ host: base, root, login, dologin }) };
}
