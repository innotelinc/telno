/**
 * The recovery decision table: what a Grandstream unit's answers mean.
 *
 * The case that motivated it is on this LAN right now — `192.168.1.45` serves its
 * 2010-era login page and answers every CGI call with a bare status line. Calling
 * that "wrong password" wastes an afternoon; calling it "web application not running,
 * reload the firmware" ends the investigation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { classify } from '../scripts/lib/grandstream-state.mjs';
import { requestedFile } from '../scripts/lib/tftp.mjs';

test('a login that carries a session means the application is running', () => {
  const verdict = classify({
    host: 'http://h',
    root: { status: 200, bytes: 2094 },
    login: { status: 200, bytes: 0 },
    dologin: { status: 200, bytes: 120, body: '{"response":"success","body":{"sid":"abc"}}', headers: {} },
  });

  assert.equal(verdict.state, 'administrable');
  assert.match(verdict.next, /apply the plan/i);
});

test('a session cookie alone is enough', () => {
  const verdict = classify({
    root: { status: 200, bytes: 2094 },
    login: { status: 200, bytes: 0 },
    dologin: { status: 200, bytes: 90, body: '', headers: { 'set-cookie': 'session-identity=abc; path=/' } },
  });

  assert.equal(verdict.state, 'administrable');
});

test('a page with a CGI that ends after the status line is a dead application', () => {
  // The observed shape: "HTTP/1.0 200 OK" and then nothing — no headers, no body.
  const verdict = classify({
    host: '192.168.1.45',
    root: { status: 200, bytes: 2094 },
    login: { status: 200, bytes: 0 },
    dologin: { status: 200, bytes: 0 },
  });

  assert.equal(verdict.state, 'stub');
  assert.match(verdict.next, /firmware/i);
  assert.match(verdict.summary, /not running/);
});

test('a page that is served while the CGI never answers at all is a dead application', () => {
  // The real shape on this LAN: fetch() cannot even parse /cgi-bin/dologin, so there
  // is no status at all — while `/` answers 2094 bytes. That is a dead web app, not
  // an unreachable unit.
  const verdict = classify({
    host: '192.168.1.45',
    root: { status: 200, bytes: 2094 },
    login: { status: 0, bytes: 0, error: 'Parse Error: Invalid header token' },
    dologin: { status: 0, bytes: 0, error: 'Parse Error: Invalid header token' },
  });

  assert.equal(verdict.state, 'stub');
  assert.ok(verdict.evidence.some((line) => /Invalid header token/.test(line)));
});

test('a directory redirect where the CGI should be is also a dead application', () => {
  const verdict = classify({
    root: { status: 200, bytes: 2094 },
    login: { status: 301, bytes: 401 },
    dologin: { status: 301, bytes: 401 },
  });

  assert.equal(verdict.state, 'stub');
});

test('a unit that does not answer is absent, not broken', () => {
  const verdict = classify({ host: '192.168.1.45', root: { status: 0, bytes: 0 } });

  assert.equal(verdict.state, 'absent');
  assert.match(verdict.next, /address|reboot/i);
});

test('an unrecognised answer is reported as unknown, never guessed at', () => {
  const verdict = classify({
    root: { status: 200, bytes: 500 },
    login: { status: 404, bytes: 382 },
    dologin: { status: 405, bytes: 200, body: 'nope' },
  });

  assert.equal(verdict.state, 'unknown');
  assert.match(verdict.next, /raw/i);
});

test('the evidence carries what was actually seen', () => {
  const verdict = classify({ root: { status: 200, bytes: 2094 }, login: { status: 200, bytes: 0 }, dologin: { status: 200, bytes: 0 } });
  assert.equal(verdict.evidence.length, 3);
  assert.ok(verdict.evidence.some((line) => line.includes('/cgi-bin/dologin')));
});

test('a TFTP request is parsed for its filename, with any path stripped', () => {
  const name = 'firmware/ht802.bin';
  const mode = 'octet';
  const packet = Buffer.alloc(2 + name.length + 1 + mode.length + 1);
  packet.writeUInt16BE(1, 0);
  packet.write(name, 2, 'utf8');
  packet.write(mode, 2 + name.length + 1, 'utf8');

  const request = requestedFile(packet);
  assert.equal(request.opcode, 1);
  assert.equal(request.name, 'ht802.bin');
  assert.equal(request.mode, 'octet');
});

test('a non-request packet is not a request', () => {
  const ack = Buffer.alloc(4);
  ack.writeUInt16BE(4, 0);
  ack.writeUInt16BE(1, 2);
  assert.equal(requestedFile(ack), null);
  assert.equal(requestedFile(Buffer.alloc(0)), null);
});
