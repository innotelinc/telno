/**
 * The transport against a real TLS socket.
 *
 * `parseRawResponse` is tested on its own string, but the fault that made a healthy
 * HT802 look dead was in the wiring: Node's HTTPS client refuses the doubled status
 * line before any parser can see it, so the tolerant reader has to speak TLS itself.
 * A unit stubbed at the `#send` level would never prove that, so these tests open a
 * real `https` server and write the doubled reply straight to the socket.
 *
 * The second habit is the reset: this firmware sometimes drops the connection right
 * after its last byte, and a reply that has already arrived is not a network fault.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';

import { Dp750Device } from '../shared/dp750/device.mjs';

// A throwaway certificate for 127.0.0.1. The console skips verification for these
// factory units, so only the transport, not the trust chain, is under test here.
const KEY = `-----BEGIN EC PRIVATE KEY-----
MHcCAQEEIGMguDA5zAEc0mwO+dgmERDh54fl0yrud9mJlqr7kuEboAoGCCqGSM49
AwEHoUQDQgAEU/TEoIYJvYp5kJbBGoNFqRyKULz9dggKELk1cTI1pm7Q3swD83jO
4OIyWRSt+s5VGoyHBTXha5rq3PMJJpyP+g==
-----END EC PRIVATE KEY-----`;

const CERT = `-----BEGIN CERTIFICATE-----
MIIBgjCCASmgAwIBAgIUPzenrfEKcvfyl/JK9ihUsU5atA4wCgYIKoZIzj0EAwIw
FzEVMBMGA1UEAwwMQzA3NEFEM0VEODIwMB4XDTI2MTIwMjAwMjgwN1oXDTM2MTEy
OTAwMjgwN1owFzEVMBMGA1UEAwwMQzA3NEFEM0VEODIwMFkwEwYHKoZIzj0CAQYI
KoZIzj0DAQcDQgAEU/TEoIYJvYp5kJbBGoNFqRyKULz9dggKELk1cTI1pm7Q3swD
83jO4OIyWRSt+s5VGoyHBTXha5rq3PMJJpyP+qNTMFEwHQYDVR0OBBYEFLY2ODPn
DTufcn3+tPU7KEQ6OC+3MB8GA1UdIwQYMBaAFLY2ODPnDTufcn3+tPU7KEQ6OC+3
MA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDRwAwRAIgYSP9gX9e2b55U4dZ
4qowBD+RkNBmLB0i30ATROg6y7UCIHc4lY6NBCGvA9rrmJ8THhYOgPXPzzFKOf73
fmomDhoa
-----END CERTIFICATE-----`;

/**
 * A TLS unit that answers every request with the doubled status line.
 *
 * Node's own `ServerResponse` cannot produce that reply, so it is written to the
 * socket by hand. `reset` drops the connection just after the last byte, which is
 * what this firmware does after some CGI replies.
 */
async function doubledUnit({ reset = false } = {}) {
  const server = https.createServer({ key: KEY, cert: CERT }, (req, res) => {
    req.resume();
    req.on('end', () => {
      const pathname = String(req.url ?? '').split('?')[0];
      const payload = pathname === '/cgi-bin/api.values.get'
        ? JSON.stringify({ body: { P1: 'hello' } })
        : JSON.stringify({ response: 'success', body: { sid: 'raw-session' } });
      res.socket.write(
        'HTTP/1.0 200 OK\r\n'
        + 'HTTP/1.1 200 OK\r\n'
        + 'Content-Type: application/json\r\n'
        + `Content-Length: ${Buffer.byteLength(payload)}\r\n`
        + `\r\n${payload}`
      );
      if (reset) setTimeout(() => res.socket.destroy(), 25);
      else res.socket.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}

const deviceAt = (port) => new Dp750Device({
  host: '127.0.0.1',
  port,
  user: 'admin',
  password: '12345',
  scheme: 'https',
  timeoutMs: 5000,
});

test('an HTTPS unit that writes a doubled status line is read over TLS', async () => {
  const unit = await doubledUnit();
  try {
    const device = deviceAt(unit.port);
    const session = await device.login();
    assert.equal(session.sid, 'raw-session');
    assert.equal(device.rawOnly, true, 'the unit is remembered as needing the tolerant reader');

    // The same unit's values API is read through the same TLS raw path.
    const values = await device.getValues(['P1']);
    assert.deepEqual(values, { P1: 'hello' });
  } finally {
    await unit.close();
  }
});

test('an HTTPS unit that drops the connection after its last byte still answers', async () => {
  const unit = await doubledUnit({ reset: true });
  try {
    const device = deviceAt(unit.port);
    const session = await device.login();
    assert.equal(session.sid, 'raw-session', 'a complete reply is used, even when the socket then resets');
  } finally {
    await unit.close();
  }
});
