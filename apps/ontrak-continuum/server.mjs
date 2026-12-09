import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger } from './lib/ledger.js';
import { CALL_HISTORY, DEDUPE, ROADMAP, SECURITY_POSTURE } from './lib/policy.js';

const root = resolve(fileURLToPath(new URL('.', import.meta.url)));
const publicDir = join(root, 'public');
const port = Number(process.env.PORT || 8090);
const dataFile = process.env.CONTINUUM_DATA || join(root, 'data', 'ledger.json');
const adminKey = String(process.env.CONTINUUM_ADMIN_KEY || '').trim();
const ledger = new Ledger({ file: dataFile });

await ledger.load();

if (!ledger.entries.length) {
  await ledger.append({
    kind: 'genesis',
    subject: 'ontrak-continuum',
    summary: 'Evidence ledger initialized for the next OnTrak.',
    actor: 'system',
  });
  await ledger.append({
    kind: 'policy',
    subject: 'call-history',
    summary:
      'Retention enforced: customers, users and staff cannot delete call history. Only the primary administrator may authorize a replacement.',
    actor: 'Darnel Hunter',
  });
  await ledger.append({
    kind: 'evidence',
    subject: 'estate:telno',
    summary: 'Commissioning baseline recorded: sites, devices and install records are evidence, not editable inventory.',
    actor: 'system',
  });
}

const json = (res, status, body) => {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(JSON.stringify(body));
};

const readBody = (req) =>
  new Promise((resolveBody, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolveBody(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });

const requireAdmin = (req) => {
  if (!adminKey) return 'CONTINUUM_ADMIN_KEY is not configured on this prototype';
  const supplied = String(req.headers['x-continuum-key'] || '').trim();
  if (!supplied || supplied !== adminKey) return 'A valid administrator key is required';
  return '';
};

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  try {
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true,
        app: 'Ontrak Continuum',
        version: '2.0.0',
        chain: ledger.verify(),
        entries: ledger.entries.length,
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/ledger') {
      return json(res, 200, {
        chain: ledger.verify(),
        items: ledger.tail(Number(url.searchParams.get('limit') || 50)),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/policy') {
      return json(res, 200, { callHistory: CALL_HISTORY, security: SECURITY_POSTURE });
    }

    if (req.method === 'GET' && url.pathname === '/api/roadmap') {
      return json(res, 200, { roadmap: ROADMAP, dedupe: DEDUPE });
    }

    if (req.method === 'POST' && url.pathname === '/api/retention/authorize') {
      const reason = requireAdmin(req);
      if (reason) return json(res, adminKey ? 403 : 503, { error: reason });
      const body = await readBody(req);
      const subject = String(body.subject || '').trim();
      const explanation = String(body.reason || '').trim();
      if (!subject || !explanation) {
        return json(res, 400, { error: 'subject and reason are required' });
      }
      // Deliberately an authorization record, not a delete. The evidence stays
      // where it is; the exception and its justification become evidence too.
      const entry = await ledger.append({
        kind: 'retention-authorization',
        subject,
        summary: explanation,
        actor: String(body.actor || 'primary administrator').slice(0, 200),
      });
      return json(res, 201, { entry, chain: ledger.verify() });
    }

    if (req.method === 'POST' && url.pathname === '/api/ledger') {
      const reason = requireAdmin(req);
      if (reason) return json(res, adminKey ? 403 : 503, { error: reason });
      const body = await readBody(req);
      if (!body.subject || !body.summary) {
        return json(res, 400, { error: 'subject and summary are required' });
      }
      const entry = await ledger.append({
        kind: body.kind || 'evidence',
        subject: body.subject,
        summary: body.summary,
        actor: body.actor || 'primary administrator',
      });
      return json(res, 201, { entry, chain: ledger.verify() });
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return json(res, 405, { error: 'Method not allowed' });
    }

    const requested = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = join(publicDir, requested.replace(/^\/+/, ''));
    if (!file.startsWith(publicDir)) return json(res, 403, { error: 'Forbidden' });
    const type = {
      '.html': 'text/html; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.json': 'application/json; charset=utf-8',
    }[extname(file)] || 'application/octet-stream';
    const payload = await readFile(file);
    res.writeHead(200, {
      'content-type': type,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'strict-origin-when-cross-origin',
    });
    res.end(req.method === 'HEAD' ? undefined : payload);
  } catch (error) {
    if (error.code === 'ENOENT') return json(res, 404, { error: 'Not found' });
    console.error('[continuum]', error);
    return json(res, 500, { error: 'Continuum could not complete that request' });
  }
});

server.listen(port, () => {
  console.log(`[continuum] http://localhost:${port} — ledger ${ledger.verify().valid ? 'valid' : 'BROKEN'}`);
});
