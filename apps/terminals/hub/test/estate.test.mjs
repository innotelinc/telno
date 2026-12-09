/**
 * The estate link, without a platform.
 *
 * The four answers the page has to be able to draw — not linked, unreachable,
 * device not in the inventory, device in the inventory — are separate because an
 * operator acts on them differently. Faking `fetch` keeps all four testable, and
 * keeps the tests honest about what the platform actually sends: MACs punctuated
 * differently, rows nested under `devices`, and refusals with a JSON body.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { attachEstate, EstateLink, macKey } from '../server/estate.mjs';

// The platform has no API key: it issues an owner session cookie instead.
const cfg = { url: 'http://telno.service', username: 'owner', password: 'test-password', refreshMs: 60000, timeoutMs: 500 };
const SESSION = { getSetCookie: () => ['telno_session=abc123; Path=/; HttpOnly'] };

/** A link with a fake platform, counting how often it was asked. */
const link = (responder, options = {}) => {
  const calls = [];
  const instance = new EstateLink(cfg, {
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return responder(url, init);
    },
    ...options,
  });
  return { instance, calls };
};

/** The platform answers `{ items }`; the login before it hands back a session cookie. */
const inventory = (rows) => async (url) => (String(url).endsWith('/api/auth/login')
  ? { ok: true, status: 200, headers: SESSION, text: async () => JSON.stringify({ user: { id: 'u1' } }) }
  : { ok: true, status: 200, text: async () => JSON.stringify({ items: rows }) });

const products = [
  { key: 't54w', up: true, deviceReachable: true, mac: '80:5E:0C:9D:6C:8D' },
  { key: 'ht802', up: true, deviceReachable: true, mac: '805e0c9d6c8e' },
  { key: 'dp750', up: false, deviceReachable: false, mac: '' },
];

test('a MAC is compared as hex digits, whatever punctuates it', () => {
  assert.equal(macKey('80:5e:0c:9d:6c:8d'), '805E0C9D6C8D');
  assert.equal(macKey('80-5E-0C-9D-6C-8D'), macKey('805E0C9D6C8D'));
  assert.equal(macKey(''), '');
});

test('with no sign-in the estate is not linked, and nothing is sent', async () => {
  const { instance, calls } = link(inventory([]), {});
  instance.cfg = { ...cfg, username: '', password: '' };

  const result = await attachEstate(products, instance);
  assert.equal(result.estate.configured, false);
  assert.match(result.estate.reason, /TELNO_USERNAME/);
  assert.deepEqual(result.products.map((product) => product.estate.state), ['unlinked', 'unlinked', 'unlinked']);
  assert.equal(calls.length, 0, 'an unlinked page must not talk to the estate host');
});

test('a device in the inventory is paired to its console by MAC', async () => {
  const { instance } = link(inventory([
    { mac: '80-5e-0c-9d-6c-8d', name: 'Front desk', site_name: 'Austin', extension: '1001', status: 'online', last_seen_at: '2026-10-29T17:04:00.000Z' },
    { mac: '80-5E-0C-9D-6C-8E', site: 'Dallas', extension: '1002', status: 'offline' },
  ]));

  const result = await attachEstate(products, instance);
  assert.equal(result.estate.linked, true);
  assert.equal(result.estate.devices, 2);

  const [t54w, ht802] = result.products;
  assert.equal(t54w.estate.state, 'linked');
  assert.equal(t54w.estate.site, 'Austin');
  assert.equal(t54w.estate.extension, '1001');
  assert.equal(t54w.estate.status, 'online');
  // `site` and `site_name` are both in the wild; the page should not care which.
  assert.equal(ht802.estate.site, 'Dallas');
  assert.equal(ht802.estate.status, 'offline');
});

test('the inventory is read from the platform envelope, not from a guessed one', async () => {
  const { instance } = link(async (url) => (String(url).endsWith('/api/auth/login')
    ? { ok: true, status: 200, headers: SESSION, text: async () => '{}' }
    : { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ mac: '80:5E:0C:9D:6C:8D', site_name: 'Austin HQ', extension: '1001' }] }) }));

  const result = await attachEstate(products, instance);
  assert.equal(result.estate.devices, 1, 'an { items } envelope is the estate, not an empty one');
  assert.equal(result.products[0].estate.state, 'linked');
});

test('a console whose device the inventory does not have says so', async () => {
  const { instance } = link(inventory([{ mac: '80:5E:0C:9D:6C:8D' }]));
  const result = await attachEstate(products, instance);
  assert.equal(result.products[1].estate.state, 'missing');
  assert.equal(result.products[2].estate.state, 'unknown', 'no MAC read is not the same as unknown to the estate');
});

test('a console that could not read its device is not blamed on the estate', async () => {
  const { instance } = link(inventory([{ mac: '80:5E:0C:9D:6C:8D' }]));
  const result = await attachEstate([{ key: 't54w', up: false, mac: '' }], instance);
  assert.equal(result.products[0].estate.state, 'unknown');
  assert.equal(result.estate.linked, true, 'the platform answered; only the device is unknown');
});

test('an unreachable estate is a state, not an exception', async () => {
  const { instance } = link(async () => {
    const error = new Error('fetch failed');
    error.cause = { code: 'ENOTFOUND' };
    throw error;
  });


  const result = await attachEstate(products, instance);
  assert.equal(result.estate.linked, false);
  assert.match(result.estate.error, /Cannot reach the estate at http:\/\/telno\.service/);
  assert.deepEqual(result.products.map((product) => product.estate.state), ['unavailable', 'unavailable', 'unavailable']);
});

test('a refusal from the platform is reported in its own words', async () => {
  const { instance } = link(async () => ({
    ok: false,
    status: 403,
    headers: { getSetCookie: () => [] },
    text: async () => JSON.stringify({ error: { message: 'That account is not allowed to read the inventory' } }),
  }));

  const result = await attachEstate(products, instance);
  assert.match(result.estate.error, /not allowed to read the inventory/);
});

test('the inventory is read once per refresh window, not once per page refresh', async () => {
  const { instance, calls } = link(inventory([{ mac: '80:5E:0C:9D:6C:8D' }]));
  let now = 1_000_000;
  instance.now = () => now;

  await attachEstate(products, instance);
  await attachEstate(products, instance);
  assert.equal(calls.length, 2, 'one sign-in and one read: a page every 10 s must not become a poll');

  now += cfg.refreshMs + 1;
  await attachEstate(products, instance);
  assert.equal(calls.length, 3, 'the session is reused for the next read');

  // One sign-in, then the inventory read with the session it issued.
  assert.equal(calls[0].url, 'http://telno.service/api/auth/login');
  assert.equal(calls[1].url, 'http://telno.service/api/estate/devices');
  assert.match(calls[1].init.headers.cookie, /telno_session=abc123/);
  assert.equal(calls[1].init.headers['x-api-key'], undefined, 'with no key configured the session is the credential');
});

test('a configured API key reads the inventory without signing in', async () => {
  const calls = [];
  const instance = new EstateLink(
    { ...cfg, username: '', password: '', apiKey: 'key_test' },
    {
      fetchImpl: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 200, text: async () => JSON.stringify({ items: [{ mac: '80:5E:0C:9D:6C:8D' }] }) };
      },
    }
  );

  const result = await attachEstate(products, instance);
  assert.equal(result.estate.linked, true);
  assert.equal(result.estate.devices, 1);
  assert.equal(calls.length, 1, 'the key is the whole of the authentication');
  assert.equal(calls[0].url, 'http://telno.service/api/estate/devices');
  assert.equal(calls[0].init.headers['x-api-key'], 'key_test');
  assert.equal(calls[0].init.headers.cookie, undefined);
});

test('a rate-limited sign-in is reported once and not retried inside the window', async () => {
  let calls = 0;
  const instance = new EstateLink(cfg, {
    fetchImpl: async () => {
      calls += 1;
      return {
        ok: false,
        status: 429,
        headers: { getSetCookie: () => [] },
        text: async () => JSON.stringify({ error: { code: 'rate_limited', message: 'Too many requests' } }),
      };
    },
  });
  let now = 1_000_000;
  instance.now = () => now;

  const first = await attachEstate(products, instance);
  assert.match(first.estate.error, /rate-limiting/);
  assert.match(first.estate.error, /TELNO_API_KEY/, 'the page says how to stop needing the sign-in');

  // A page refresh inside the platform's window must not become another attempt.
  now += 10_000;
  const second = await attachEstate(products, instance, { maxAgeMs: 0 });
  assert.match(second.estate.error, /rate-limiting/);
  assert.equal(calls, 1);
});

test('a row whose MAC differs but whose address matches links, and says which MAC it has', async () => {
  // The platform's T54W row was created for the unit that held 192.168.1.10 before
  // this one, so its MAC is stale while its address is right. Reading that as
  // "not in the inventory" hides the inventory fault behind a working phone.
  const { instance } = link(inventory([
    { mac: '80:5E:0C:37:0B:51', ip: '192.168.1.10', name: 'T54W desk phone', extension: '101', status: 'online' },
  ]));

  const result = await attachEstate([
    { key: 't54w', mac: '80:5E:0C:9D:6C:8D', ip: '192.168.1.10' },
  ], instance);

  const [t54w] = result.products;
  assert.equal(t54w.estate.state, 'linked');
  assert.equal(t54w.estate.via, 'address');
  assert.equal(t54w.estate.extension, '101');
  assert.match(t54w.estate.note, /80:5E:0C:37:0B:51/);
  assert.match(t54w.estate.note, /192\.168\.1\.10/);
});

test('a row keyed on the unit’s Wi-Fi MAC links as this unit, not as a stale row', async () => {
  // A T54W on Wi-Fi has two factory MACs. The row was created with the Wi-Fi one;
  // the phone reports the wired one as its own. That is the same terminal, and the
  // card must not call the inventory wrong for following the interface in use.
  const { instance } = link(inventory([
    { mac: '80:5E:0C:37:0B:51', ip: '192.168.1.10', name: 'T54W desk phone', extension: '101', status: 'online' },
  ]));

  const result = await attachEstate([{
    key: 't54w',
    mac: '80:5E:0C:9D:6C:8D',
    macs: ['805E0C9D6C8D', '805E0C370B51'],
    ip: '192.168.1.10',
  }], instance);

  const [t54w] = result.products;
  assert.equal(t54w.estate.state, 'linked');
  assert.equal(t54w.estate.via, 'interface');
  assert.equal(t54w.estate.extension, '101');
  assert.match(t54w.estate.note, /Wi-Fi interface MAC/);
  assert.match(t54w.estate.note, /80:5E:0C:37:0B:51/);
});

test('a differing MAC is not linked on an address the console did not report', async () => {
  const { instance } = link(inventory([{ mac: '80:5E:0C:37:0B:51', ip: '192.168.1.10' }]));
  const result = await attachEstate([{ key: 't54w', mac: '80:5E:0C:9D:6C:8D' }], instance);
  assert.equal(result.products[0].estate.state, 'missing');
});

test('a matching MAC wins over an address that points at another row', async () => {
  const { instance } = link(inventory([
    { mac: '80:5E:0C:9D:6C:8D', ip: '192.168.1.99', extension: '101' },
    { mac: 'AA:BB:CC:DD:EE:FF', ip: '192.168.1.10', extension: '999' },
  ]));

  const result = await attachEstate([{ key: 't54w', mac: '80:5E:0C:9D:6C:8D', ip: '192.168.1.10' }], instance);
  assert.equal(result.products[0].estate.extension, '101');
  assert.equal(result.products[0].estate.via, undefined);
});

test('a platform that blinks keeps the last inventory it gave', async () => {
  let fail = false;
  const { instance } = link(async (url) => {
    if (fail) throw new Error('fetch failed');
    if (String(url).endsWith('/api/auth/login')) return { ok: true, status: 200, headers: SESSION, text: async () => '{}' };
    return { ok: true, status: 200, text: async () => JSON.stringify({ devices: [{ mac: '80:5E:0C:9D:6C:8D' }] }) };
  });
  let now = 1_000_000;
  instance.now = () => now;

  await attachEstate(products, instance);
  fail = true;
  now += cfg.refreshMs + 1;

  const result = await attachEstate(products, instance);
  assert.equal(result.estate.linked, false);
  assert.match(result.estate.error, /Cannot reach/);
  // Stale inventory plus a visible error beats an estate that looks empty.
  assert.equal(result.products[0].estate.state, 'unavailable');
});
