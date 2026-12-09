/**
 * Behaviour of the registration diagnostic, against a registrar we control.
 *
 * The diagnostic is the console's only way to explain "not registered", so its
 * verdicts are tested rather than assumed: a fake registrar on loopback answers
 * with each shape a real one produces, and the probe has to reach the same
 * conclusion an operator would.
 *
 * No real registrar, no device, and no privileged port is touched.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import dgram from 'node:dgram';

import { probeRegistration } from '../server/registrar.mjs';

/** A registrar that answers however the test tells it to. */
async function fakeRegistrar(handler) {
  const socket = dgram.createSocket('udp4');
  const seen = [];

  socket.on('message', (message, rinfo) => {
    const request = message.toString('utf8');
    seen.push(request);
    const reply = handler(request, seen.length);
    if (reply) socket.send(Buffer.from(reply), rinfo.port, rinfo.address);
  });

  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return {
    port: socket.address().port,
    seen,
    close: () => new Promise((resolve) => socket.close(resolve)),
  };
}

const header = (request, name) =>
  new RegExp(`^${name}:\\s*(.+)$`, 'im').exec(request)?.[1]?.trim() ?? '';

const CHALLENGE =
  'Digest realm="asterisk",nonce="abc123",opaque="def456",algorithm=MD5,qop="auth"';

/** A SIP answer that echoes the transaction headers the probe sent. */
function respond(request, code, extra = []) {
  const reason = { 200: 'OK', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found' }[code] ?? 'Status';
  const lines = [
    `SIP/2.0 ${code} ${reason}`,
    `Via: ${header(request, 'Via')}`,
    `From: ${header(request, 'From')}`,
    `To: ${header(request, 'To')}`,
    `Call-ID: ${header(request, 'Call-ID')}`,
    `CSeq: ${header(request, 'CSeq')}`,
    ...extra,
    'Content-Length: 0',
    '',
    '',
  ];
  return lines.join('\r\n');
}

const base = (registrar) => ({
  user: '8579901777',
  authId: '8579901777',
  password: 'correct-horse',
  server: '127.0.0.1',
  port: registrar.port,
  timeoutMs: 1500,
});

test('an accepted registration is reported as accepted, with the exchange that showed it', async () => {
  const registrar = await fakeRegistrar((request, round) =>
    round === 1
      ? respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`])
      : respond(request, 200, ['Server: FPBX-17.0.33.2(22.11.0)'])
  );

  try {
    const result = await probeRegistration(base(registrar));
    assert.equal(result.verdict, 'accepted');
    assert.deepEqual(result.attempts, [
      { step: 'unauthenticated', code: 401 },
      { step: 'authenticated', code: 200 },
    ]);
    assert.equal(result.realm, 'asterisk');
    assert.match(result.product, /FPBX/);
  } finally {
    await registrar.close();
  }
});

test('a second 401 is a rejection, and says why it cannot say more', async () => {
  const registrar = await fakeRegistrar((request) =>
    respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`])
  );

  try {
    const result = await probeRegistration(base(registrar));
    assert.equal(result.verdict, 'rejected');
    assert.deepEqual(result.attempts, [
      { step: 'unauthenticated', code: 401 },
      { step: 'authenticated', code: 401 },
    ]);
    // Asterisk hides the difference between unknown user and wrong password.
    assert.match(result.message, /alwaysauthreject/);
  } finally {
    await registrar.close();
  }
});

test('403 is reported as forbidden rather than as a bad password', async () => {
  const registrar = await fakeRegistrar((request, round) =>
    round === 1 ? respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`]) : respond(request, 403)
  );

  try {
    const result = await probeRegistration(base(registrar));
    assert.equal(result.verdict, 'rejected');
    assert.match(result.message, /forbade it \(403\)/i);
  } finally {
    await registrar.close();
  }
});

test('a silent registrar is reported as no answer, not as a bad password', async () => {
  const registrar = await fakeRegistrar(() => null);

  try {
    const result = await probeRegistration({ ...base(registrar), timeoutMs: 250 });
    assert.equal(result.status, 'no_answer');
    assert.match(result.message, /nothing answered/i);
  } finally {
    await registrar.close();
  }
});

test('the probe never creates a binding', async () => {
  // Expires: 0 is what makes it safe to press on a live line: it authenticates and
  // hangs up, so testing a line cannot displace the phone using it.
  const registrar = await fakeRegistrar((request, round) =>
    round === 1 ? respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`]) : respond(request, 200)
  );

  try {
    await probeRegistration(base(registrar));
    assert.equal(registrar.seen.length, 2);
    for (const request of registrar.seen) {
      assert.match(request, /^Expires: 0$/m, 'every REGISTER must ask for zero expiry');
      assert.match(request, /^Contact: .*;expires=0$/m);
    }
  } finally {
    await registrar.close();
  }
});

test('it authenticates as the auth ID, not as the dialled number', async () => {
  // On this firmware the two are separate fields, and registrars match the digest
  // against the auth ID. Probing with the dialled number would report a false
  // rejection for every line that uses a different one.
  const registrar = await fakeRegistrar((request, round) =>
    round === 1 ? respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`]) : respond(request, 200)
  );

  try {
    const result = await probeRegistration({
      ...base(registrar),
      user: '8579901777',
      authId: 'auth-8579901777',
    });
    const authorised = registrar.seen.at(-1);
    assert.match(authorised, /username="auth-8579901777"/);
    assert.equal(result.username, 'auth-8579901777');
  } finally {
    await registrar.close();
  }
});

test('the password never appears in the result', async () => {
  const registrar = await fakeRegistrar((request, round) =>
    round === 1 ? respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`]) : respond(request, 401, [`WWW-Authenticate: ${CHALLENGE}`])
  );

  try {
    const result = await probeRegistration({ ...base(registrar), password: 'super-secret-value' });
    assert.ok(!JSON.stringify(result).includes('super-secret-value'));
  } finally {
    await registrar.close();
  }
});

test('a line with no server is refused before any packet is sent', async () => {
  await assert.rejects(
    () => probeRegistration({ user: '1001', authId: '1001', password: 'x', server: '' }),
    (error) => error.code === 'no_server'
  );
});

test('a line with no auth ID is refused before any packet is sent', async () => {
  await assert.rejects(
    () => probeRegistration({ user: '', authId: '', password: 'x', server: '127.0.0.1' }),
    (error) => error.code === 'no_user'
  );
});

test('a transport it cannot speak is declined instead of silently probed', async () => {
  const result = await probeRegistration({ user: 'u', authId: 'u', password: 'p', server: '127.0.0.1', transport: 'tls' });
  assert.equal(result.status, 'unsupported');
  assert.match(result.message, /UDP only/i);
});
