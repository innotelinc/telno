/**
 * A reboot drops the connection before it can answer.
 *
 * Measured on the DP750 base: sending REBOOT makes the unit close the socket while
 * the CGI that received the command is still running, and the console saw
 * ECONNREFUSED. Reporting that as an unreachable base tells an operator to go and
 * repair a unit that is already restarting. The transport now says what it observed
 * instead of calling the reboot a failure — but only for REBOOT, and only for a
 * dropped connection: a PROV that cannot connect is still a real failure.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { Dp750Device, DeviceError } from '../shared/dp750/device.mjs';

/** A base that answers login, then drops the socket on any system operation. */
const droppingBase = () => new Promise((resolve, reject) => {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/cgi-bin/login')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<form action="dologin"><input name="username"><input name="password"></form>');
    }
    if (req.url.startsWith('/cgi-bin/dologin')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ response: 'success', body: { sid: 'sid-1' } }));
    }
    // The unit is restarting: no status line, no body, just a closed socket.
    req.socket.destroy();
  });
  server.on('error', reject);
  server.listen(0, '127.0.0.1', () => resolve(server));
});

const deviceFor = (server) => new Dp750Device({
  host: '127.0.0.1',
  port: server.address().port,
  scheme: 'http',
  user: 'admin',
  password: 'secret',
  noun: 'base',
});

test('a reboot whose connection drops is reported as sent, not as unreachable', async () => {
  const server = await droppingBase();
  try {
    const result = await deviceFor(server).sysOperation('REBOOT');
    assert.equal(result.disconnected, true);
    assert.equal(result.status, 'disconnected');
    assert.equal(result.detail, 'ECONNRESET');
  } finally {
    server.close();
  }
});

test('a dropped connection on any other operation is still a failure', async () => {
  const server = await droppingBase();
  try {
    await assert.rejects(
      () => deviceFor(server).sysOperation('PROV'),
      (error) => error instanceof DeviceError && error.code === 'unreachable',
    );
  } finally {
    server.close();
  }
});
