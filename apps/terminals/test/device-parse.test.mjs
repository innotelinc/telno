/**
 * The two habits of this firmware that made a healthy handset look dead.
 *
 * Both were found on the same unit. It writes a doubled status line, which Node's
 * parser refuses outright; and it locks its web login after repeated failures, where
 * every further request restarts the lock. A console that does not know either one
 * reports "web service has stopped running" forever — while curl and a browser are
 * perfectly happy.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { firmwareFromConfig, loginShapeFrom, parseRawResponse, lockInfo } from '../shared/dp750/device.mjs';

test('a doubled status line is read the way curl reads it', () => {
  const raw = 'HTTP/1.0 200 OK\r\nHTTP/1.1 200 OK\nContent-Type: text/html; charset=utf-8\nServer: Grandstream/1.10\n\n\n<html>login</html>';

  const parsed = parseRawResponse(raw);
  assert.equal(parsed.status, 200);
  assert.equal(parsed.headers['content-type'], 'text/html; charset=utf-8');
  assert.equal(parsed.headers.server, 'Grandstream/1.10');
  assert.equal(parsed.text.trim(), '<html>login</html>');
});

test('the second status line is not kept as a header', () => {
  const parsed = parseRawResponse('HTTP/1.0 200 OK\r\nHTTP/1.1 200 OK\nX-Test: 1\n\n{}');
  assert.deepEqual(Object.keys(parsed.headers), ['x-test']);
});

test('a normal response still parses', () => {
  const parsed = parseRawResponse('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{"a":1}');
  assert.equal(parsed.status, 200);
  assert.equal(parsed.text, '{"a":1}');
});

test('a bare status line with no body is a 200 with nothing in it', () => {
  const parsed = parseRawResponse('HTTP/1.0 200 OK\r\n\r\n');
  assert.equal(parsed.status, 200);
  assert.equal(parsed.text, '');
});

test('repeat headers are joined, not lost', () => {
  const parsed = parseRawResponse('HTTP/1.1 200 OK\nSet-Cookie: a=1\nSet-Cookie: b=2\n\n');
  assert.equal(parsed.headers['set-cookie'], 'a=1, b=2');
});

test('a host address on the page is not reported as firmware', () => {
  // The HT802 config page carries the provisioning server's address in P237; the
  // first version-shaped token on it was being read as the firmware.
  const page = '<input name="P237" value="192.168.1.53:8898/provision/t/abc">';
  assert.equal(firmwareFromConfig(page), '');

  const labelled = '<td>Firmware Version:</td><td>1.0.21.4</td><input name="P237" value="192.168.1.53">';
  assert.equal(firmwareFromConfig(labelled), '1.0.21.4');
});

test('the HT802 form is read from the root page, base64 password and gnkey', () => {
  // Measured on the unit at 192.168.1.45: `/cgi-bin/login` is an empty 200, and
  // the form on `/` has no username field at all.
  const html = '<form action="/cgi-bin/dologin" method="post" name="loginForm">'
    + '<input name="P2" type=password>'
    + '<input type="submit" name="Login" value="Login">'
    + '<input name="gnkey" type=hidden value=0b82></form>';
  assert.deepEqual(loginShapeFrom(html), {
    base64Password: true,
    gnkey: '0b82',
    sessionToken: '',
    form: true,
  });
});

test('the newer build still reads as a plain password form', () => {
  const html = '<form action="/cgi-bin/dologin"><input name="username">'
    + '<input name="password" type="password"></form>';
  const shape = loginShapeFrom(html);
  assert.equal(shape.base64Password, false);
  assert.equal(shape.form, true);
});

test('an ordinary page is not mistaken for a login form', () => {
  assert.equal(loginShapeFrom('<html><body>status</body></html>').form, false);
});

test('the lock-out page is recognised, with the wait it states', () => {
  const page = '<p>The device has been locked due to too many login errors...</p>';
  assert.deepEqual(lockInfo(page), { locked: true, remainSec: 900 }, 'the page itself carries no countdown');

  const json = '{"results":[{"locked":"true","remain":"862","accessattempt":"5","invalidattempt":"219"}]}';
  assert.deepEqual(lockInfo(json), { locked: true, remainSec: 862 });
});

test('the base names its lock in one word, with no countdown', () => {
  // Measured on the DP750 base: while locked, dologin answers this and nothing else.
  // Read as a wrong password it costs a retry every fifteen minutes, and a retry is
  // what restarts the lock — so this shape is the one that must never be missed.
  // The wait is longer than the family's 900 s: this base was still refusing after
  // 16 min 13 s of silence and only accepted a login ~20 min after the last refusal,
  // so a 900 s probe lands inside the lock and re-arms it.
  assert.deepEqual(lockInfo('{ "response": "error", "body": "locked" }'), { locked: true, remainSec: 1500 });
  assert.deepEqual(lockInfo('{"response":"error","body":"locked"}'), { locked: true, remainSec: 1500 });
  // A stated countdown still wins over the default for this shape.
  assert.deepEqual(lockInfo('{"response":"error","body":"locked","remain":"120"}'), { locked: true, remainSec: 120 });
  // A body that merely contains the word is not a lock.
  assert.equal(lockInfo('{"body":{"status":"unlocked"}}').locked, false);
});

test('a normal page is not mistaken for a lock', () => {
  assert.equal(lockInfo('<html>Please log in</html>').locked, false);
  assert.equal(lockInfo('{"response":"success","body":{"sid":"x"}}').locked, false);
  assert.equal(lockInfo(undefined).locked, false);
});
