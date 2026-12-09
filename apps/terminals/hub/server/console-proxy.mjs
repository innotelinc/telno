/**
 * Open a console through this page.
 *
 * Every console listens on its own port — 8787, 8909, 8899 — and the edge publishes
 * only the one this page is served on. A card linking to `host:8909` is therefore a
 * dead link anywhere but the LAN, and over HTTPS it is worse: a mixed-scheme link the
 * browser will not open. So each console is served here instead, under
 * `/console/<key>/`: same origin, same certificate, no extra port to publish.
 *
 * A console is not a status board: it can read the SIP secrets the base reports,
 * rewrite its accounts and reboot it. So this proxy is only safe because of where the
 * page is published: the estate's single name, behind Authentik at the edge, which
 * asks for a session before any of this answers. The page carries no session and no
 * device credential of its own — the credential that opened it belongs to the edge.
 *
 * The console's pages are written for the root of their own origin (`/app.js`,
 * `/api/state`), so what is served under a prefix has to say so. Three rewrites cover
 * every absolute reference these consoles make, and they are asserted in the hub's
 * own tests rather than assumed.
 */
import http from 'node:http';

const PREFIX = '/console/';
const MAX_BODY = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;

const rewritable = (type) => /text\/html|javascript|text\/css/i.test(String(type ?? ''));

/**
 * Point a console's own absolute references at the prefix it is now served under.
 *
 * `prefix` is `/console/<key>` and never contains a `$`, but the replacements are
 * written as functions anyway so a key can never be read as a replacement pattern.
 */
export function rewriteBody(body, type, prefix) {
  if (/text\/html/i.test(type)) {
    return body
      // /app.js, /styles.css, /ui/console.css, /favicon.svg, form actions
      .replace(/\b(src|href|action)=(["'])\//g, (_match, attr, quote) => `${attr}=${quote}${prefix}/`)
      // The sidebar's "All consoles" link is loopback, which is the reader's own
      // computer in a browser: it is this page, at the root of this origin.
      .replace(/\b(src|href|action)=(["'])https?:\/\/127\.0\.0\.1:\d+\2/g, (_match, attr, quote) => `${attr}=${quote}/${quote}`);
  }
  if (/javascript/i.test(type)) {
    return body
      // api('/api/state'), fetch(`/api/...`), href="/api/provisioning/raw"
      .replace(/(["'`])\/api\//g, (_match, quote) => `${quote}${prefix}/api/`)
      .replace(/(["'`])\/ui\//g, (_match, quote) => `${quote}${prefix}/ui/`)
      // A console assigns its hub link from config, whose default is loopback too.
      .replace(/https?:\/\/127\.0\.0\.1:8900/g, '/');
  }
  if (/text\/css/i.test(type)) {
    return body.replace(/url\((['"]?)\//g, (_match, quote) => `url(${quote}${prefix}/`);
  }
  return body;
}

const reply = (res, status, payload, headers = {}) => {
  const body = Buffer.from(typeof payload === 'string' ? payload : `${JSON.stringify(payload)}\n`);
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
};

/**
 * @param {{ products: Array<{key: string, pathKey?: string, url: string}> }} options
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, url: URL) => Promise<void>}
 */
export function createConsoleProxy({ products }) {
  const routes = new Map();
  for (const product of products) {
    if (!product.url) continue;
    try {
      const target = new URL(product.url);
      // The path is the product name, not the internal key: a DP750 is served at
      // /console/dp750/ even though the deployment still calls it dp750.
      const routeKey = product.pathKey || product.key;
      routes.set(routeKey, { hostname: target.hostname, port: target.port, prefix: `${PREFIX}${routeKey}` });
    } catch {
      /* a console whose address is not a URL has no route to serve */
    }
  }

  return async function proxyConsole(req, res, url) {
    const [key, ...rest] = url.pathname.slice(PREFIX.length).split('/');
    const route = routes.get(key);
    if (!route) return reply(res, 404, 'No such console.\n');

    const path = `/${rest.join('/')}${url.search}`;

    const chunks = [];
    let size = 0;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY) return reply(res, 413, 'That request body is too large.\n');
        chunks.push(chunk);
      }
    }
    const payload = Buffer.concat(chunks);

    // The browser's cookies and Authorization belong to the edge, not to the console:
    // forwarding them would hand an SSO session to a device web UI.
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (['host', 'authorization', 'cookie', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding'].includes(name)) continue;
      headers[name] = value;
    }
    headers.host = `${route.hostname}:${route.port}`;
    headers['accept-encoding'] = 'identity';
    if (payload.length) headers['content-length'] = String(payload.length);

    const upstream = await new Promise((resolve) => {
      const request = http.request(
        {
          hostname: route.hostname,
          port: route.port,
          path,
          method: req.method,
          headers,
          timeout: UPSTREAM_TIMEOUT_MS,
        },
        (response) => {
          const parts = [];
          let total = 0;
          let overflow = false;
          response.on('data', (chunk) => {
            total += chunk.length;
            if (total > MAX_BODY) {
              overflow = true;
              response.destroy();
              return;
            }
            parts.push(chunk);
          });
          response.on('end', () => resolve({ response, parts, overflow }));
          response.on('error', () => resolve({ response, parts, overflow: true }));
        }
      );
      request.on('timeout', () => request.destroy(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })));
      request.on('error', (error) => resolve({ error }));
      if (payload.length) request.write(payload);
      request.end();
    });

    if (upstream.error) {
      return reply(res, 502, JSON.stringify({
        ok: false,
        error: { message: `The console did not answer: ${upstream.error.message}`, code: 'console_down' },
      }), { 'Content-Type': 'application/json; charset=utf-8' });
    }

    const { response, parts, overflow } = upstream;
    if (overflow) return reply(res, 502, 'The console answered with more than this page will relay.\n');

    const type = response.headers['content-type'] ?? '';
    let body = Buffer.concat(parts);
    if (rewritable(type) && response.statusCode < 400) {
      body = Buffer.from(rewriteBody(body.toString('utf8'), type, route.prefix), 'utf8');
    }

    const out = { ...response.headers };
    delete out['content-length'];
    delete out['transfer-encoding'];
    delete out.connection;
    delete out.etag;
    // A cached copy would be the console's unrewritten page: its `/app.js` would not
    // exist on this origin.
    if (rewritable(type)) out['cache-control'] = 'no-store';
    if (out.location) {
      out.location = String(out.location).replace(
        new RegExp(`^https?://${route.hostname.replace(/\./g, '\\.')}:${route.port}`),
        route.prefix
      );
    }
    out['content-length'] = String(body.length);

    res.writeHead(response.statusCode, out);
    res.end(body);
  };
}
