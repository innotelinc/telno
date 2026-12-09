/**
 * The estate client every console shares.
 *
 * Three consoles read the same platform, so this is the one place the inventory
 * shape and the check-in contract have to be right. Both were wrong against the real
 * platform, in ways that looked identical from a console: a heartbeat path that does
 * not exist, and a password sign-in that the platform rate-limits (and closes once
 * Cerulean Authentik signs people in). So these tests assert the platform's actual
 * contract — a machine key for the inventory (an owner session where the deployment
 * still has that door open), and a device token as a Bearer credential for the
 * check-in.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { estateAuthPath, estateKeyWarning, Telno } from '../shared/telno/client.mjs';
import * as local from '../server/telno.mjs';

const config = {
  url: 'http://telno.service',
  username: 'owner',
  password: 'test-password',
  deviceToken: 'dv_test',
  heartbeat: true,
  heartbeatSec: 300,
};

const SESSION = { getSetCookie: () => ['telno_session=sess-1; Path=/; HttpOnly'] };

const withFetch = (responder) => {
  const calls = [];
  const client = new Telno(config);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  };
  client.restore = () => {
    globalThis.fetch = original;
  };
  return { client, calls };
};

/** A platform that signs in, then answers the inventory with `{ items }`. */
const platform = (rows) => async (url) => (String(url).endsWith('/api/auth/login')
  ? { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ user: { id: 'u1' } }) }
  : { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ items: rows }) });

test('the T54W console still imports its estate client from its own path', () => {
  assert.equal(local.Telno, Telno);
  assert.equal(typeof local.TelnoError, 'function');
});

test('the inventory is read behind the session the platform issues', async () => {
  const { client, calls } = withFetch(platform([{
    id: 'dev_1',
    name: 'Front desk T54W',
    mac: '80:5E:0C:9D:6C:8D',
    site_name: 'Denovo Credit Corp',
    extension: '1001',
    status: 'online',
    last_seen_at: '2026-10-29T22:44:05.000Z',
  }]));

  try {
    const summary = await client.summary('80:5e:0c:9d:6c:8d');
    assert.equal(summary.configured, true);
    assert.equal(summary.linked, true);
    assert.equal(summary.device.site, 'Denovo Credit Corp');
    assert.equal(summary.device.extension, '1001');
    assert.equal(summary.device.lastSeenAt, '2026-10-29T22:44:05.000Z');
    assert.equal(summary.device.via, 'mac', 'a MAC match is the primary key, not a fallback');

    assert.equal(calls[0].url, 'http://telno.service/api/auth/login');
    assert.equal(JSON.parse(calls[0].init.body).email, 'owner');
    assert.equal(calls[1].url, 'http://telno.service/api/estate/devices');
    assert.match(calls[1].init.headers.cookie, /telno_session=sess-1/);
    assert.equal(calls[1].init.headers['x-api-key'], undefined, 'with no key configured the session is the credential');
  } finally {
    client.restore();
  }
});

test('a row whose MAC differs but whose address matches is this device, and says so', async () => {
  // The platform's row was created for the unit that held 192.168.1.10 before this
  // phone. It is still this terminal's row, and the panel should say so without
  // pretending the MACs agree.
  const { client } = withFetch(platform([{
    id: 'dev_1',
    name: 'T54W desk phone',
    mac: '80:5E:0C:37:0B:51',
    ip: '192.168.1.10',
    extension: '101',
    status: 'online',
  }]));
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D', { ip: '192.168.1.10' });
    assert.equal(summary.linked, true);
    assert.equal(summary.device.via, 'address');
    assert.equal(summary.device.extension, '101');
    assert.match(summary.device.note, /80:5E:0C:37:0B:51/);
  } finally {
    client.restore();
  }
});

test('a phone on Wi-Fi links on its Wi-Fi interface MAC, without calling the row stale', async () => {
  // The T54W is on Wi-Fi: the platform's row carries the Wi-Fi interface's MAC while
  // the phone reports the wired one as its own. Same unit, and not a warning.
  const { client } = withFetch(platform([{
    id: 'dev_1',
    name: 'T54W desk phone',
    mac: '80:5E:0C:37:0B:51',
    extension: '101',
    status: 'online',
  }]));
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D', {
      ip: '192.168.1.10',
      macs: ['80:5E:0C:9D:6C:8D', '80:5E:0C:37:0B:51'],
    });
    assert.equal(summary.linked, true);
    assert.equal(summary.device.via, 'interface');
    assert.equal(summary.device.extension, '101');
    assert.match(summary.device.note, /Wi-Fi interface MAC/);
    assert.match(summary.device.note, /80:5E:0C:9D:6C:8D/);
  } finally {
    client.restore();
  }
});

test('a differing MAC is not linked on an address the console did not report', async () => {
  const { client } = withFetch(platform([{ mac: '80:5E:0C:37:0B:51', ip: '192.168.1.10' }]));
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.linked, false);
    assert.equal(summary.device, null);
  } finally {
    client.restore();
  }
});

test('a device the inventory does not have is unlinked, not an error', async () => {
  const { client } = withFetch(platform([{ mac: 'AA:BB:CC:DD:EE:FF' }]));
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.linked, false);
    assert.equal(summary.device, null);
    assert.equal(summary.error, null);
  } finally {
    client.restore();
  }
});

test('an expired session is renewed once instead of being reported as a refusal', async () => {
  let reads = 0;
  const { client, calls } = withFetch(async (url) => {
    if (String(url).endsWith('/api/auth/login')) {
      return { ok: true, status: 200, headers: { getSetCookie: () => [`telno_session=sess-${calls.length}; Path=/`] }, text: async () => '{}' };
    }
    reads += 1;
    if (reads === 1) return { ok: false, status: 401, headers: { getSetCookie: () => [] }, text: async () => '{"error":"session expired"}' };
    return { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ devices: [{ mac: '80:5E:0C:9D:6C:8D' }] }) };
  });

  try {
    await client.devices();
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.linked, true, 'the second attempt after re-signing in must be used');
    assert.equal(calls.filter((call) => call.url.endsWith('/api/auth/login')).length >= 1, true);
  } finally {
    client.restore();
  }
});

test('a refusal is reported in the platform’s words, not as "not in the estate"', async () => {
  const { client } = withFetch(async () => ({
    ok: false,
    status: 401,
    headers: { getSetCookie: () => [] },
    text: async () => JSON.stringify({ error: { message: 'incorrect username or password' } }),
  }));
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.linked, false);
    assert.match(summary.error, /incorrect username or password/);
  } finally {
    client.restore();
  }
});

test('with no sign-in the client is unlinked, says why, and sends nothing', async () => {
  const client = new Telno({ ...config, username: '', password: '' });
  assert.equal(client.configured, false);

  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    calls.push(url);
    return { ok: true, status: 200, text: async () => '{}' };
  };
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.configured, false);
    assert.match(summary.reason, /TELNO_API_KEY/);
    assert.match(summary.reason, /TELNO_USERNAME and TELNO_PASSWORD/);
    assert.equal(summary.heartbeatEnabled, true, 'a device token alone still enables check-in');
    assert.deepEqual(calls, [], 'an unlinked console must not talk to the platform');
  } finally {
    globalThis.fetch = original;
  }
});

test('with a key the inventory is read with x-api-key, never a password sign-in', async () => {
  const calls = [];
  const original = globalThis.fetch;
  const client = new Telno({ ...config, username: '', password: '', apiKey: 'key_test' });
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ items: [{ mac: '80:5E:0C:9D:6C:8D' }] }) };
  };
  try {
    const summary = await client.summary('80:5E:0C:9D:6C:8D');
    assert.equal(summary.configured, true);
    assert.equal(summary.linked, true);
    assert.equal(calls.length, 1, 'a key needs no session, so nothing signs in');
    assert.equal(calls[0].url, 'http://telno.service/api/estate/devices');
    assert.equal(calls[0].init.headers['x-api-key'], 'key_test');
    assert.equal(calls[0].init.headers.cookie, undefined);
  } finally {
    globalThis.fetch = original;
  }
});

test('reads that start together sign in once, not once each', async () => {
  const original = globalThis.fetch;
  let logins = 0;
  const client = new Telno({ ...config });
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('/api/auth/login')) {
      logins += 1;
      // A real sign-in is a round trip; the next read starts before it answers.
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { ok: true, status: 200, headers: SESSION, text: async () => '{}' };
    }
    return { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ items: [{ mac: '80:5E:0C:9D:6C:8D' }] }) };
  };
  try {
    await Promise.all([
      client.devices(),
      client.devices({ maxAgeMs: 0 }),
      client.devices({ maxAgeMs: 0 }),
    ]);
    assert.equal(logins, 1, 'a burst of reads is one sign-in, not three against the limiter');
  } finally {
    globalThis.fetch = original;
  }
});

test('a rate-limited sign-in is waited out, not retried on the next read', async () => {
  const original = globalThis.fetch;
  let attempts = 0;
  const client = new Telno({ ...config });
  globalThis.fetch = async () => {
    attempts += 1;
    return {
      ok: false,
      status: 429,
      headers: { getSetCookie: () => [], get: (name) => (String(name).toLowerCase() === 'retry-after' ? '30' : null) },
      text: async () => JSON.stringify({ error: { code: 'rate_limited', message: 'Too many requests' } }),
    };
  };
  try {
    await assert.rejects(() => client.devices(), (error) => {
      assert.equal(error.code, 'rate_limited');
      assert.match(error.message, /Too many requests/);
      assert.match(error.message, /Retrying in 30s/);
      assert.match(error.message, /TELNO_API_KEY/, 'the message names the way out');
      return true;
    });
    // The window is open: the next read must not spend another attempt on it.
    await assert.rejects(() => client.devices({ maxAgeMs: 0 }), (error) => error.code === 'rate_limited');
    assert.equal(attempts, 1, 'a rate-limited console must not keep asking');
  } finally {
    globalThis.fetch = original;
  }
});

test('a key the platform refuses is reported, not turned into a sign-in', async () => {
  const original = globalThis.fetch;
  const calls = [];
  const client = new Telno({ ...config, apiKey: 'bad_key' });
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return { ok: false, status: 401, headers: { getSetCookie: () => [] }, text: async () => JSON.stringify({ error: { message: 'Authentication required' } }) };
  };
  try {
    await assert.rejects(() => client.devices(), (error) => error.code === 'auth');
    assert.deepEqual(calls, ['http://telno.service/api/estate/devices'], 'a key refusal is final');
  } finally {
    globalThis.fetch = original;
  }
});

test('a check-in is the platform’s heartbeat, with the device token as the bearer', async () => {
  const { client, calls } = withFetch(async () => ({
    ok: true,
    status: 200,
    headers: SESSION,
    text: async () => JSON.stringify({ ok: true, configVersion: 3 }),
  }));

  try {
    const result = await client.heartbeat({ firmware: '1.0.7.6', ip: '192.168.1.45' });
    assert.equal(result.ok, true);
    assert.equal(calls[0].url, 'http://telno.service/api/devices/heartbeat');
    assert.equal(calls[0].init.headers.authorization, 'Bearer dv_test');
    assert.equal(calls[0].init.headers.cookie, undefined, 'a device check-in is not an owner session');
  } finally {
    client.restore();
  }
});

test('a configured estate without a machine key says what to set, and is quiet with one', () => {
  // The incident this guards: a password configured, no key, and the console's own
  // refresh spent the login route's ten attempts a minute until it was 429ed.
  const password = estateKeyWarning({ url: 'http://telno.service', username: 'owner', password: 'pw' });
  assert.match(password, /TELNO_API_KEY/);
  assert.match(password, /429 rate_limited/);

  const bare = estateKeyWarning({ url: 'http://telno.service' });
  assert.match(bare, /cannot read the estate/);

  assert.equal(estateKeyWarning({ url: 'http://telno.service', apiKey: 'tk_x' }), '', 'a key is the whole answer');
  assert.equal(estateKeyWarning({ url: '' }), '', 'an unconfigured console does not warn');
});

test('the startup banner names the credential path, never the credential', () => {
  const keyed = estateAuthPath({ url: 'http://telno.service', apiKey: 'tk_secret_value' });
  assert.match(keyed, /machine key/);
  assert.ok(!keyed.includes('tk_secret_value'), 'the key itself must not be printable');

  const password = estateAuthPath({ url: 'http://telno.service', username: 'owner', password: 'hunter2' });
  assert.match(password, /password sign-in/);
  assert.ok(!password.includes('hunter2'), 'the password itself must not be printable');

  // A key wins over a password when both are present, because that is the path read() takes.
  assert.match(estateAuthPath({ url: 'http://telno.service', apiKey: 'tk', username: 'u', password: 'p' }), /machine key/);
  assert.equal(estateAuthPath({ url: 'http://telno.service' }), '', 'nothing configured, nothing to say');
  assert.equal(estateAuthPath({ url: '', apiKey: 'tk' }), '', 'no URL, no estate read');
});

test('a rejected device token is reported as the platform’s refusal, not as a success', async () => {
  const { client } = withFetch(async () => ({
    ok: false,
    status: 401,
    headers: { getSetCookie: () => [] },
    text: async () => JSON.stringify({ error: 'device token is not recognised' }),
  }));
  try {
    const result = await client.heartbeat({ firmware: '1.0.7.6' });
    assert.equal(result.ok, false);
    assert.match(result.error, /not recognised/);
  } finally {
    client.restore();
  }
});
