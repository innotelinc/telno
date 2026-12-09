/**
 * Behaviour of the T54W transport.
 *
 * Each assertion here corresponds to something that bit us on the live handset: a
 * dial refused with no reason because the session token was missing, a login that
 * evicted another administrator, and a configured certificate pin that was never
 * actually checked.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Phone, PhoneError } from '../server/phone.mjs';
import { fakePhone, testCertificate } from '../test-support/fake-phone.mjs';

const certificate = testCertificate();
const skip = certificate ? false : 'openssl is not available to mint a test certificate';

const handset = (fake, overrides = {}) =>
  new Phone({ host: '127.0.0.1', port: fake.port, scheme: 'https', user: 'admin', password: 'phone-pass', timeoutMs: 4000, ...overrides });

test('a login keeps the cookie and picks up the web UI token', { skip }, async () => {
  const fake = await fakePhone(certificate);
  try {
    const phone = handset(fake);
    await phone.login();

    assert.equal(phone.session, 'session=phpsessid123');
    // Without this token the handset refuses state-changing requests with a bare
    // `ret: failed` and no reason — the cause of the refused-dial bug.
    assert.equal(phone.token, 'TOKEN-9f2');

    const login = fake.at('/api/auth/login');
    assert.equal(login.form.get('username'), 'admin');
    assert.equal(login.form.get('pwd'), 'phone-pass');
  } finally {
    await fake.close();
  }
});

test('every state-changing request carries the session token', { skip }, async () => {
  const fake = await fakePhone(certificate);
  try {
    const phone = handset(fake);
    await phone.dial('18005550100', { account: '1' });

    const dial = fake.at('/api/contacts/dial');
    assert.equal(dial.query.token, 'TOKEN-9f2');
    // The vendor's own call-log screen dials with this exact contract.
    assert.equal(dial.query.num, '18005550100');
    assert.equal(dial.query.acc, '1');
    assert.equal(dial.query.type, '1');
    assert.match(dial.cookie, /session=phpsessid123/);
  } finally {
    await fake.close();
  }
});

test('a dial on no registration is refused by the phone and explained', { skip }, async () => {
  const fake = await fakePhone(certificate, {
    '/api/contacts/dial': (req, hits, res) => {
      const payload = Buffer.from(JSON.stringify({ ret: 'failed' }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
      res.end(payload);
      return true;
    },
  });
  try {
    await assert.rejects(
      () => handset(fake).dial('18005550100'),
      (error) =>
        error instanceof PhoneError &&
        error.code === 'api' &&
        /refused that request without saying why/.test(error.message)
    );
  } finally {
    await fake.close();
  }
});

test('a stale session is renewed once and the call still succeeds', { skip }, async () => {
  let reads = 0;
  const fake = await fakePhone(certificate, {
    '/api/common/info/status/talking': (req, hits, res) => {
      reads += 1;
      if (hits > 1) return false; // fall through to the handset's normal answer
      const payload = Buffer.from(JSON.stringify({ ret: 'failed', error: { webStatus: 'noauth' } }));
      res.writeHead(401, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
      res.end(payload);
      return true;
    },
  });
  try {
    const phone = handset(fake);
    const talking = await phone.talking();
    assert.equal(talking, false);
    assert.equal(reads, 2, 'it must retry exactly once');
    assert.equal(fake.hits('/api/auth/login'), 2, 'and re-authenticate');
  } finally {
    await fake.close();
  }
});

test('a locked web interface is reported as a lock, not a wrong password', { skip }, async () => {
  const fake = await fakePhone(certificate, {
    '/api/auth/login': (req, hits, res) => {
      const payload = Buffer.from(JSON.stringify({ ret: 'failed', error: { webStatus: 'lock', lockTime: 5 } }));
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': payload.length });
      res.end(payload);
      return true;
    },
  });
  try {
    await assert.rejects(
      () => handset(fake).login(),
      (error) => error.code === 'locked' && error.status === 423 && /about 5 minutes/.test(error.message)
    );
  } finally {
    await fake.close();
  }
});

test('concurrent callers share one login', { skip }, async () => {
  const fake = await fakePhone(certificate);
  try {
    const phone = handset(fake);
    await Promise.all([phone.talking(), phone.memory(), phone.wifi()]);
    assert.equal(fake.hits('/api/auth/login'), 1);
  } finally {
    await fake.close();
  }
});

test('a pinned certificate that does not match refuses the call', { skip }, async () => {
  // The pin exists because the handset's certificate is self-signed and therefore
  // trusted unverified; if it were not compared, a swapped certificate on the same
  // address would be accepted in silence.
  const fake = await fakePhone(certificate);
  try {
    const phone = handset(fake, { fingerprint: 'deadbeef'.repeat(8) });
    await assert.rejects(
      () => phone.talking(),
      (error) => error.code === 'certificate' && /different certificate/.test(error.message)
    );
  } finally {
    await fake.close();
  }
});

test('a pinned certificate that matches is accepted', { skip }, async () => {
  const fake = await fakePhone(certificate);
  try {
    // The pin is stored without colons, as config.mjs normalises it.
    const phone = handset(fake, { fingerprint: certificate.fingerprint256 });
    assert.equal(await phone.talking(), false);
    assert.equal(phone.certificate.subject.CN, '127.0.0.1');
  } finally {
    await fake.close();
  }
});

test('an empty contact book and call log are shaped, not passed through raw', { skip }, async () => {
  const fake = await fakePhone(certificate);
  try {
    const phone = handset(fake);
    assert.deepEqual(await phone.callLog(), { calls: [], contacts: {} });
    assert.deepEqual(await phone.contacts(), { total: 0, list: [] });
  } finally {
    await fake.close();
  }
});

test('an unreachable phone is unreachable, not a login failure', { skip }, async () => {
  const fake = await fakePhone(certificate);
  const port = fake.port;
  await fake.close();

  await assert.rejects(
    () => new Phone({ host: '127.0.0.1', port, user: 'admin', password: 'x', timeoutMs: 2000 }).login(),
    (error) => error.code === 'unreachable'
  );
});

test('a phone that never answers times out with its own code', { skip }, async () => {
  // Handled, but deliberately unanswered: the socket stays open until the client
  // gives up, which is what a wedged handset does.
  const fake = await fakePhone(certificate, { '/api/auth/login': () => true });
  try {
    await assert.rejects(
      () => handset(fake, { timeoutMs: 250 }).login(),
      (error) => error.code === 'timeout'
    );
  } finally {
    await fake.close();
  }
});
