/**
 * Telno — one console, everything in one place.
 *
 * Five things live on five different machines and two of them are not even ours:
 *
 *   the platform             https://platform.telno.services
 *   the system console       https://system.telno.services
 *   the world directory      https://telno.directory
 *   the estate landing page  https://estate.telno.services (framed from its LAN origin:
 *                            the public name carries an SSO login that must not run
 *                            inside the frame)
 *   CHRIST                   https://christ.telno.services
 *
 * This service puts them behind one local URL. It is a proxy, not a page of
 * iframes, because two of the four refuse to be framed (X-Frame-Options and a
 * frame-ancestors directive) and a browser cannot be talked out of that from the
 * outside: the header has to stop being sent.
 *
 * Each app is re-served at the root of its own port, with the path passed through
 * untouched. That is deliberate — an app that asks for /static/app.js keeps
 * working, because /static/app.js still means /static/app.js. Rewriting root
 * paths into a /apps/<id>/ prefix would break every absolute URL the app's own
 * JavaScript builds at runtime.
 *
 * Cookies would collide across ports (a cookie has no port in its scope), so a
 * cookie set by one app is renamed with that app's prefix both on the way out and
 * on the way back. Two apps that both call their session cookie PHPSESSID do not
 * overwrite each other.
 */

import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { rewriteSetCookie, unprefixCookie } from './cookies.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORTAL_PORT || 9000);

// Public panel names (<id>.console.telno.services). Set, the page frames the panels
// over HTTPS; unset, it falls back to http://<this-host>:<port> on the LAN.
const PANEL_DOMAIN = process.env.PORTAL_PANEL_DOMAIN || '';

/**
 * Everything the portal puts on one page, in the order the tab bar shows it:
 * Platform · System · Directory · Estate · CHRIST.
 *
 * The addresses are overridable because the portal runs on more than one machine:
 * on the workstation the estate console is on loopback, on i2 it is a LAN address.
 *
 * `external` means "there is no panel name to frame this through", so the tab is a
 * plain link instead of an iframe. Only apps with a `<id>.console.telno.services`
 * proxy host and certificate in front of the portal's port can be framed; a new
 * app needs both before it can drop the flag.
 */
export const APPS = [
  { id: 'platform', label: 'Platform', port: 9102, target: process.env.PORTAL_PLATFORM || 'https://platform.telno.services', kind: 'platform' },
  { id: 'system', label: 'System', port: 9105, target: process.env.PORTAL_SYSTEM || 'https://system.telno.services', kind: 'system' },
  { id: 'directory', label: 'Directory', port: 9103, target: process.env.PORTAL_DIRECTORY || 'https://telno.directory', kind: 'directory' },
  { id: 'estate', label: 'Estate', port: 9101, target: process.env.PORTAL_ESTATE || 'http://192.168.1.53:8900', kind: 'terminals' },
  { id: 'christ', label: 'CHRIST', port: 9104, target: process.env.PORTAL_CHRIST || 'https://christ.telno.services', kind: 'christ' },
];

const HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
]);

/** A header that only says "do not frame me" — the one thing a portal must drop. */
const stripFraming = (headers) => {
  for (const key of Object.keys(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'x-frame-options') delete headers[key];
    if (lower === 'content-security-policy') {
      // Keep the rest of the policy — it is the app's own protection — and remove
      // only the directive that forbids being framed.
      headers[key] = String(headers[key])
        .split(';')
        .map((part) => part.trim())
        .filter((part) => part && !/^frame-ancestors\b/i.test(part))
        .join('; ');
      if (!headers[key]) delete headers[key];
    }
  }
  return headers;
};


function proxy(app) {
  const target = new URL(app.target);
  const agent = target.protocol === 'https:' ? https : http;

  const server = http.createServer((req, res) => {
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (HOP.has(lower)) continue;
      if (lower === 'cookie') {
        headers.cookie = unprefixCookie(app.id, String(value));
        continue;
      }
      // Say hello as the machine the app expects, not as the portal.
      if (lower === 'host') { headers.host = target.host; continue; }
      if (lower === 'origin' || lower === 'referer') {
        headers[lower] = String(value).replace(/^https?:\/\/[^/]+/, `${target.protocol}//${target.host}`);
        continue;
      }
      headers[key] = value;
    }

    const upstream = agent.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
      // The certificate of a host we are deliberately mirroring is not the point
      // of this page; it is the same trust decision as opening the URL directly.
      rejectUnauthorized: false,
    }, (answer) => {
      const out = stripFraming({ ...answer.headers });
      for (const [key, value] of Object.entries(out)) {
        if (key.toLowerCase() !== 'set-cookie') continue;
        out[key] = (Array.isArray(value) ? value : [value]).map((one) => rewriteSetCookie(app.id, one));
      }
      if (out.location) {
        // Keep a redirect inside the portal: an absolute URL to the upstream would
        // send the browser out of the merge, and a login flow does this constantly.
        out.location = String(out.location)
          .replace(new RegExp(`^${target.protocol}//${target.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i'), '');
      }
      res.writeHead(answer.statusCode || 502, out);
      answer.pipe(res);
    });

    upstream.on('error', (error) => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(502, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<h1>${app.label} did not answer</h1><p>${app.target} — ${error.code || error.message}</p>`);
    });

    req.pipe(upstream);
  });

  // Upgrades are not HTTP once they start: see proxyUpgrade().
  server.on('upgrade', proxyUpgrade(app));

  server.on('error', (error) => {
    console.error(`[portal] ${app.id} on ${app.port}: ${error.message}`);
  });
  server.listen(app.port, '0.0.0.0', () => {
    console.log(`[portal] ${app.label.padEnd(10)} ${app.target} -> http://127.0.0.1:${app.port}`);
  });
  return server;
}

/**
 * WebSocket upgrades, which the request handler above cannot carry.
 *
 * A proxied upgrade is not an HTTP exchange: the app answers 101 and from then on
 * both directions are a raw stream, which `http.request` never hands back through
 * `res`. The plain proxy also has to drop the `upgrade` hop header, so every
 * `wss://` connection through this page arrived as an ordinary GET — and the
 * platform's softphone, whose signalling is a WebSocket on the panel's own origin,
 * answered "no secure WebSocket answered" while the app behind the portal was
 * perfectly healthy.
 *
 * Same hop, done once, for the connections that stop being HTTP: the request is
 * forwarded with its headers intact (host, cookie and origin rewritten exactly as
 * above, so the app's own same-origin check still passes), and after the 101 the
 * two sockets are piped together.
 */
function proxyUpgrade(app) {
  const target = new URL(app.target);
  const agent = target.protocol === 'https:' ? https : http;

  return (req, clientSocket, head) => {
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      const lower = key.toLowerCase();
      if (lower === 'cookie') {
        headers.cookie = unprefixCookie(app.id, String(value));
        continue;
      }
      if (lower === 'host') { headers.host = target.host; continue; }
      if (lower === 'origin' || lower === 'referer') {
        headers[lower] = String(value).replace(/^https?:\/\/[^/]+/, `${target.protocol}//${target.host}`);
        continue;
      }
      // `connection` and `upgrade` are kept on purpose: they are the request.
      if (['proxy-connection', 'keep-alive', 'te', 'trailer', 'transfer-encoding'].includes(lower)) continue;
      headers[key] = value;
    }

    const upstream = agent.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
      rejectUnauthorized: false,
      agent: false,
    });

    upstream.on('upgrade', (answer, upstreamSocket, upstreamHead) => {
      const lines = [`HTTP/1.1 101 ${answer.statusMessage || 'Switching Protocols'}`];
      for (let i = 0; i < answer.rawHeaders.length; i += 2) {
        lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
      }
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upstreamHead && upstreamHead.length) clientSocket.write(upstreamHead);
      if (head && head.length) upstreamSocket.write(head);

      upstreamSocket.setNoDelay(true);
      clientSocket.setNoDelay(true);
      upstreamSocket.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstreamSocket.destroy());
      upstreamSocket.pipe(clientSocket).pipe(upstreamSocket);
    });

    // No upgrade: relay what the app said. A 404 here is the app saying it does
    // not know the path, which is exactly the answer a client needs.
    upstream.on('response', (answer) => {
      const out = stripFraming({ ...answer.headers });
      const lines = [`HTTP/1.1 ${answer.statusCode} ${answer.statusMessage}`];
      for (const [key, value] of Object.entries(out)) {
        for (const one of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${one}`);
      }
      clientSocket.write(`${lines.join('\r\n')}\r\n\r\n`);
      answer.pipe(clientSocket);
    });

    upstream.on('error', () => {
      if (!clientSocket.destroyed) {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n');
        clientSocket.destroy();
      }
    });

    clientSocket.on('error', () => upstream.destroy());
    upstream.end();
  };
}

const shell = async () => {
  const html = await readFile(path.join(HERE, '..', 'web', 'index.html'), 'utf8');
  return html.replace('__APPS__', JSON.stringify(APPS.map(({ id, label, port, kind, target, external }) => ({
    id, label, port, kind, external: Boolean(external),
    // An external app is linked by its own address; a framed one by its panel name.
    url: external ? target : PANEL_DOMAIN ? `https://${id}.${PANEL_DOMAIN}/` : '',
  }))));
};

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://portal');
  if (url.pathname === '/favicon.ico') { res.writeHead(204).end(); return; }
  if (url.pathname !== '/' && url.pathname !== '/index.html') {
    res.writeHead(404, { 'content-type': 'text/plain' }).end('not here');
    return;
  }
  try {
    const html = await shell();
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain' }).end(error.message);
  }
}).listen(PORT, '0.0.0.0', () => {
  console.log(`[portal] one console on http://127.0.0.1:${PORT}`);
  for (const app of APPS) {
    if (app.external) {
      console.log(`[portal] ${app.label.padEnd(10)} ${app.target} -> linked, not framed`);
      continue;
    }
    proxy(app);
  }
});
