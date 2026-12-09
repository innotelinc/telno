/**
 * Telno terminals — the family landing page.
 *
 * One URL that answers "which console do I open, and is anything broken?". It is
 * a status board, not a proxy: every card links straight to that console, so this
 * process holds no session, no device password and no state of its own.
 *
 * It reads the three consoles' addresses from their own configuration, so it can
 * never disagree with where they actually listen.
 */
import http from 'node:http';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';

import { allowedHosts, brand, estate, hub, loadProducts, root } from './config.mjs';
import { probeAll } from './status.mjs';
import { attachEstate, EstateLink } from './estate.mjs';
import { estateAuthPath, estateKeyWarning } from '../../shared/telno/client.mjs';
import { createHistory } from './history.mjs';
import { createConsoleProxy } from './console-proxy.mjs';

const webRoot = resolve(root, 'hub', 'web');
const sharedRoot = resolve(root, 'shared', 'ui');

/**
 * Read once: a console's address does not change while this page is running.
 *
 * `hubPath` is where a browser can open that console on this origin. The consoles'
 * own ports are not published at the edge, so their `host:port` links only work from
 * the LAN; the page serves the same console under its own name instead.
 */
const products = (await loadProducts()).map((product) => ({
  ...product,
  hubPath: product.url ? `/console/${product.pathKey}/` : '',
}));

/** Each console under /console/<key>/, so one published port is enough. */
const consoleProxy = createConsoleProxy({ products });

/** How long each console has been the way it is, and whether it keeps changing. */
const history = createHistory();

/**
 * The estate link, shared by every card. One inventory read serves the whole page,
 * and its own cache means a 10 s refresh does not become a 10 s poll of the platform.
 */
const estateLink = new EstateLink(estate);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8',
};

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

const ALLOWED_HOSTS = (() => {
  const allow = new Set(['localhost', '127.0.0.1', '[::1]', '::1', hub.host]);
  for (const host of allowedHosts) allow.add(host);
  return allow;
})();

const isAllowedHost = (header) => {
  if (!header) return true;
  const host = String(header).split(':')[0].toLowerCase();
  return ALLOWED_HOSTS.has(host) || ALLOWED_HOSTS.has(`[${host}]`);
};

async function serveStatic(req, res, pathname) {
  const shared = pathname.startsWith('/ui/');
  const base = shared ? sharedRoot : webRoot;
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '').replace(/^ui\//, '');
  const target = normalize(join(base, relative));
  if (!target.startsWith(base + sep)) return send(res, 403, 'Not allowed.');
  try {
    const info = await stat(target);
    if (!info.isFile()) throw new Error('not a file');
    const etag = `"${info.size.toString(16)}-${info.mtimeMs.toString(16)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': 'no-cache' });
      return res.end();
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target)] ?? 'application/octet-stream',
      'Content-Length': info.size,
      'Cache-Control': 'no-cache',
      ETag: etag,
    });
    createReadStream(target).pipe(res);
  } catch {
    send(res, 404, 'Not found.');
  }
}

const instance = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  if (!isAllowedHost(req.headers.host)) {
    return send(res, 421, {
      ok: false,
      error: { message: 'Host not allowed. Set ALLOWED_HOSTS to serve this page on another name.', code: 'host_rejected' },
    });
  }

  try {
    // The DECT base spent a release published under its internal key,
    // /console/t750/. That key is now `dp750` like the product and the
    // directory, so the old path would 404: keep the day-one bookmarks and the
    // edge redirects working by sending them to the name that exists.
    if (url.pathname === '/console/t750' || url.pathname.startsWith('/console/t750/')) {
      const rest = url.pathname.slice('/console/t750'.length);
      res.writeHead(301, { Location: `/console/dp750${rest || '/'}${url.search}` });
      return res.end();
    }
    if (url.pathname.startsWith('/console/')) {
      return await consoleProxy(req, res, url);
    }
    if (url.pathname === '/api/status' && req.method === 'GET') {
      const probed = await probeAll(products, { timeoutMs: hub.timeoutMs });
      // The estate is asked after the devices, not before: pairing needs the MACs
      // the consoles just reported, and a page with no platform link still has
      // three honest cards to draw.
      const { estate: link, products: paired } = await attachEstate(probed, estateLink);
      // A sample is not a duration: two page loads a minute apart cannot tell a
      // device that just dropped from one that has been down for an hour.
      const tracked = paired.map((product) => history.record(product));
      return send(res, 200, {
        ok: true,
        at: new Date().toISOString(),
        hub: { host: hub.host, port: hub.port, brand },
        estate: link,
        products: tracked.map((product) => ({ ...product, since: new Date(product.since).toISOString() })),
      });
    }
    if (url.pathname === '/api/health') {
      return send(res, 200, { ok: true, products: products.length });
    }
    if (url.pathname.startsWith('/api/')) {
      return send(res, 404, { ok: false, error: { message: 'No such API route.', code: 'not_found' } });
    }
    return await serveStatic(req, res, url.pathname);
  } catch (error) {
    return send(res, 500, { ok: false, error: { message: error?.message ?? 'Unexpected error', code: 'error' } });
  }
});

instance.listen(hub.port, hub.host, () => {
  console.log(`${brand.name} terminals  http://${hub.host}:${hub.port}`);
  for (const product of products) console.log(`  ${product.label.padEnd(6)} ${product.url}`);
  console.log(`  estate ${estate.url}${estateLink.configured ? `, reads with ${estateAuthPath(estate)}` : ` (not linked — ${estateLink.unlinkedReason})`}`);
  // A page that would sign in is one the closed, rate-limited password door will
  // refuse; say so at startup instead of on the first 429 the operator sees.
  const estateWarning = estateKeyWarning(estate);
  if (estateWarning) console.warn(`  estate ${estateWarning}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    instance.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  });
}
