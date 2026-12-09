/**
 * A T54W that answers like the real handset, for tests.
 *
 * Lives outside `test/` so the runner does not treat it as a test file. It serves
 * HTTPS with a certificate minted per run — a checked-in private key would be the
 * one thing the credential guard exists to catch.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';

/** Mint a throwaway certificate, or return null when openssl is unavailable. */
export function testCertificate() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
  } catch {
    return null;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't54w-test-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  try {
    execFileSync(
      'openssl',
      ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath,
        '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'],
      { stdio: 'ignore' }
    );
  } catch {
    return null;
  }
  return {
    key: fs.readFileSync(keyPath),
    cert: fs.readFileSync(certPath),
    fingerprint256: execFileSync('openssl', ['x509', '-noout', '-fingerprint', '-sha256', '-in', certPath])
      .toString()
      .replace(/^.*=/, '')
      .replace(/:/g, '')
      .trim()
      .toLowerCase(),
  };
}

/** 16 account slots, as the handset reports them: one registered, one failing. */
export const ACCOUNT_INFO = [
  { id: '1', label: 'Denovo Credit Corp', displayName: 'Denovo Credit Corp', userName: '7745057135', sipServer: '192.168.1.30', status: '2', type: 'sip' },
  { id: '2', label: 'US Agents Inc', displayName: 'US Agents Inc', userName: '8579901777', sipServer: '192.168.1.30', status: '3', type: 'sip' },
  ...Array.from({ length: 14 }, (_, i) => ({ id: String(i + 3), label: '', displayName: '', userName: '', sipServer: '', status: '0', type: 'sip' })),
];

const json = (res, status, body, headers = {}) => {
  const payload = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': payload.length, ...headers });
  res.end(payload);
};

/**
 * Start the fake handset.
 *
 * `overrides` maps a pathname to `(request, hits, res) => boolean`. Returning true
 * means "this override answered, or deliberately did not" — the default route is
 * skipped. Returning false falls through to the normal handset behaviour.
 */
export async function fakePhone(certificate, overrides = {}) {
  const requests = [];
  const server = https.createServer({ key: certificate.key, cert: certificate.cert }, (req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const url = new URL(req.url, 'https://127.0.0.1');
      const entry = {
        path: url.pathname,
        method: req.method,
        query: Object.fromEntries(url.searchParams),
        json: (() => {
          try {
            return JSON.parse(body);
          } catch {
            return null;
          }
        })(),
        form: new URLSearchParams(body),
        raw: body,
        cookie: req.headers.cookie ?? '',
      };
      requests.push(entry);

      const custom = overrides[entry.path];
      if (custom && custom(entry, requests.filter((r) => r.path === entry.path).length, res) === true) return;

      const idlist = entry.json?.idlist ?? [];
      if (entry.path === '/api/auth/login') {
        return json(res, 200, { ret: 'ok' }, { 'Set-Cookie': 'session=phpsessid123; path=/' });
      }
      if (entry.path === '/api/common/info') {
        const data = {};
        if (idlist.includes('wui')) {
          Object.assign(data, {
            'wui.common.token': 'TOKEN-9f2',
            'wui.device.phoneName': 'T54W',
            'wui.device.firmware': '96.86.0.85',
            'wui.device.hardware': '96.0.0.1',
            'wui.device.mac': 'C074AD390706',
          });
        }
        if (idlist.includes('system')) Object.assign(data, { 'system.version.firmware': '96.86.0.85' });
        if (idlist.includes('network')) Object.assign(data, { 'network.ip.address': '192.168.1.10' });
        if (idlist.includes('account')) Object.assign(data, { 'account.info': ACCOUNT_INFO });
        return json(res, 200, { ret: 'ok', data });
      }
      if (entry.path === '/api/common/info/status/talking') return json(res, 200, { ret: 'ok', data: 0 });
      if (entry.path === '/api/device/wifiinfo') return json(res, 200, { ret: 'ok', data: { ssid: 'lan' } });
      if (entry.path === '/api/common/getmemoryinfo') {
        return json(res, 200, { ret: 'ok', data: 'Mem: 20480K used, 40960K free\nCPU: 2.0% usr 1.0% sys 0.0% nic 97.0% idle' });
      }
      if (entry.path === '/api/contacts/calllog') return json(res, 200, { ret: 'ok', data: { calls: [], contacts: {} } });
      if (entry.path === '/api/contacts/localcontacts') return json(res, 200, { ret: 'ok', data: { total: 0, list: [] } });
      if (entry.path === '/api/contacts/dial') return json(res, 200, { ret: 'ok' });
      if (entry.path === '/api/contacts/hangup') return json(res, 200, { ret: 'ok' });
      if (entry.path === '/api/system/reboot') return json(res, 200, { ret: 'ok' });
      if (entry.path === '/api/auth/logout') return json(res, 200, { ret: 'ok' });
      return json(res, 404, { ret: 'failed' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    requests,
    hits: (pathname) => requests.filter((r) => r.path === pathname).length,
    at: (pathname) => requests.filter((r) => r.path === pathname).at(-1),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
