import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleApi } from './server/api.js';
import { store } from './server/store.js';
import { resumePending } from './server/engine.js';
import { startInboundSync } from './server/inbound.js';
import { startOutboundSync } from './server/outbound.js';
import { providerStatus } from './server/providers.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.join(ROOT, 'web');
const PORT = Number(process.env.PORT) || 4321;
const HOST = process.env.HOST || '127.0.0.1';
// A fixed mount path, for a deployment that only ever answers one door. Empty
// lets each request say where it is mounted (see mountFor).
const BASE = (process.env.FAXLINE_BASE || '').replace(/\/+$/, '');
// The console's proof that a request came through it and not off the LAN.
// Empty disables the check, for a laptop run with nothing to protect.
const PROXY_TOKEN = process.env.FAXLINE_TOKEN || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'X-Frame-Options': 'SAMEORIGIN',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self' data:; base-uri 'none'; form-action 'self'",
};

function sendStatic(res, filePath, status = 200) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    const ext = path.extname(filePath).toLowerCase();
    const headers = {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[ext] || 'application/octet-stream',
      'Content-Length': stat.size,
      // Source assets revalidate every load so a restarted workspace never serves stale UI.
      'Cache-Control': ['.html', '.js', '.css', '.json'].includes(ext)
        ? 'no-cache'
        : 'public, max-age=300, must-revalidate',
    };
    res.writeHead(status, headers);
    if (res.req?.method === 'HEAD') {
      res.end();
    } else {
      fs.createReadStream(filePath).pipe(res);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Where this request is mounted.
 *
 * One process answers two doors: its own hostname at the root, and the console's
 * `/faxline` proxy, which forwards the prefix instead of stripping it. A mount
 * fixed at boot could only serve one of them — behind the console the page asked
 * for `/js/main.js`, which is the console's own bundle, so the workspace sat on
 * its "Starting…" screen and never booted. So the prefix is read per request:
 * the configured base wins, then the proxy's header, then the path itself.
 */
function mountFor(req) {
  if (BASE) return BASE;
  const forwarded = String(req.headers['x-forwarded-prefix'] || '')
    .trim()
    .replace(/\/+$/, '');
  if (/^\/[A-Za-z0-9._-]+$/.test(forwarded)) return forwarded;
  const first = String(req.url || '').split('?')[0].split('/')[1] || '';
  return first === 'faxline' ? '/faxline' : '';
}

function sendHtml(res, status = 200, base = BASE) {
  let html;
  try {
    html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
  } catch {
    return false;
  }
  const metas = [];
  if (base) {
    // Every asset is absolute in the source page; under a prefix it has to be
    // asked for at the prefixed path or the browser would fetch the console's
    // own /js/main.js. The meta tag is how the client learns its base without
    // an inline script (the CSP allows no inline script, deliberately).
    html = html.replace(/(href|src)="\//g, `$1="${base}/`);
    metas.push(`<meta name="faxline-base" content="${base}" />`);
  }
  // The console proxy says where its own root is. That is the only thing that
  // makes a "Back to Telno" link correct: the workspace cannot know the
  // console's path, and guessing it is what sent people to a 404.
  const returnTo = String(res.req?.headers?.['x-faxline-return'] || '').trim();
  if (/^\/(?!\/)[^\s]*$/.test(returnTo)) {
    metas.push(`<meta name="faxline-return" content="${returnTo}" />`);
  }
  if (metas.length) html = html.replace('</head>', `    ${metas.join('\n    ')}\n  </head>`);
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'Content-Type': MIME['.html'],
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-cache',
  });
  if (res.req?.method === 'HEAD') res.end();
  else res.end(html);
  return true;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  let url;
  try {
    url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain' });
    res.end('Bad request');
    return;
  }

  try {
    // Nothing but the console may talk to this process: the token travels
    // server-side from the proxy, never in a browser.
    if (PROXY_TOKEN && req.headers['x-faxline-token'] !== PROXY_TOKEN) {
      res.writeHead(403, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'This fax workspace is reached through the Telno console.' }));
      return;
    }

    // The mount prefix is not part of anything the workspace routes on. The
    // console forwards `/faxline/...` untouched, so `css/app.css` has to be
    // looked up without it and `/faxline/api/bootstrap` has to reach the api
    // router as `/api/bootstrap`. The prefix used to be stripped after the api
    // check instead, which sent every api call to the static handler: it fell
    // through to the page, so the client got HTML where it expected JSON and
    // died reading `data.settings` — "Telno Faxline cannot start".
    let pathname = decodeURIComponent(url.pathname);
    const base = mountFor(req);
    if (base) {
      if (pathname === base) {
        res.writeHead(308, { Location: `${base}/` });
        res.end();
        return;
      }
      if (pathname.startsWith(`${base}/`)) {
        pathname = pathname.slice(base.length) || '/';
      } else {
        // A request outside the mount only reaches the page or an asset when
        // the path is already the app's own (its hostname), never under a
        // prefix it was not mounted at.
        pathname = '/';
      }
    }

    if (pathname.startsWith('/api/')) {
      url.pathname = pathname;
      await handleApi(req, res, url);
      return;
    }

    if (pathname === '/' || pathname === '') {
      if (sendHtml(res, 200, base)) return;
    }
    const candidate = path.join(WEB_DIR, pathname);
    const normalized = path.resolve(candidate);
    if (!normalized.startsWith(path.resolve(WEB_DIR))) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden');
      return;
    }

    if (fs.existsSync(normalized) && sendStatic(res, normalized)) return;

    if (!path.extname(pathname)) {
      if (sendHtml(res, 200, base)) return;
    }

    res.writeHead(404, { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  } catch (error) {
    console.error(`[http] ${req.method} ${url.pathname} failed:`, error);
    if (!res.headersSent) {
      res.writeHead(500, { ...SECURITY_HEADERS, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unexpected server error.' }));
    } else {
      try {
        res.end();
      } catch {
        /* closed */
      }
    }
  } finally {
    const elapsed = Date.now() - started;
    if (elapsed > 1500) console.warn(`[slow] ${req.method} ${url.pathname} took ${elapsed}ms`);
  }
});

// The 30-day demo workspace exists so a development copy has something to look
// at. A deployment facing real numbers must never open with invented faxes in
// its audit trail, so seeding is opt-in: nothing is invented unless asked for.
if (!store.isSeeded() && process.env.FAXLINE_SEED_DEMO === '1') {
  console.log('[faxline] seeding demo workspace…');
  store.resetDemo();
}

resumePending();
// Inbound faxes are the console's: this copies what the switch received into
// the workspace's own inbox, starting with whatever is already there.
startInboundSync();
// A fax the console sent shows here too: one outbox, two screens.
startOutboundSync();

server.listen(PORT, HOST, () => {
  const provider = providerStatus();
  console.log('');
  console.log('  Telno Faxline is running');
  console.log(`  → http://${HOST}:${PORT}`);
  console.log(`  provider: ${provider.active} (${provider.mode})   database: data/faxline.db`);
  console.log('');
});

function shutdown(signal) {
  console.log(`\n[faxline] ${signal} received, closing listener…`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
