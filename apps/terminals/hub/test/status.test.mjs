/**
 * What the landing page says about each console.
 *
 * The decision table is the whole product here: a console that is down, a console
 * that answers but cannot see its device, and a port held by something that is not
 * one of ours all have to come out differently, because an operator acts on them
 * differently. Faking `fetch` keeps that table testable without three live consoles.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { loadProducts } from '../server/config.mjs';
import { probeAll, probeProduct, withFreshness } from '../server/status.mjs';

const products = await loadProducts();
const product = (key) => products.find((entry) => entry.key === key);

/** A fetch that answers with one body, or throws one error. */
const responder = (spec) => async () => {
  if (spec instanceof Error) throw spec;
  const text = typeof spec.body === 'string' ? spec.body : JSON.stringify(spec.body);
  return {
    status: spec.status ?? 200,
    text: async () => text,
  };
};

test('a running console reports its device state', async () => {
  const result = await probeProduct(product('ht802'), {
    fetchImpl: responder({
      body: {
        ok: true,
        state: {
          device: { reachable: true, model: 'HT802' },
          ports: [{ registered: true }, { registered: false }],
        },
      },
    }),
  });

  assert.equal(result.up, true);
  assert.equal(result.deviceReachable, true);
  assert.equal(result.model, 'HT802');
  assert.equal(result.detail, '1 of 2 ports registered');
  assert.equal(result.error, '');
  assert.equal(result.label, 'HT802');
  assert.equal(result.url, product('ht802').url);
});

test('each product is translated from its own state shape', async () => {
  const t54w = await probeProduct(product('t54w'), {
    fetchImpl: responder({
      body: {
        ok: true,
        device: { model: 'T54W', mac: '80:5E:0C:9D:6C:8D', macs: ['805E0C9D6C8D', '805E0C370B51'] },
        network: { ip: '192.168.1.10' },
        lines: { active: [{}, {}, {}], registered: 2 },
      },
    }),
  });
  assert.equal(t54w.detail, '2 of 3 lines registered');
  assert.equal(t54w.deviceReachable, true, 'the T54W console answering is its own reachability');
  // The address travels with the MAC: the estate's row may be keyed by the previous
  // unit's MAC, and the address is what still identifies the terminal.
  assert.equal(t54w.ip, '192.168.1.10');
  // Both interface MACs travel with the card: the estate tries each of them.
  assert.deepEqual(t54w.macs, ['805E0C9D6C8D', '805E0C370B51']);

  const dp750 = await probeProduct(product('dp750'), {
    fetchImpl: responder({
      body: { ok: true, state: { device: { reachable: true, model: 'DP750', ip: '192.168.1.5' }, accounts: [{ configured: true }, {}] } },
    }),
  });
  assert.equal(dp750.detail, '1 of 2 accounts configured');
  assert.equal(dp750.model, 'DP750');
  assert.equal(dp750.ip, '192.168.1.5');
});

test('a console that is not running is reported as down, with the reason', async () => {
  const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8787'), { code: 'ECONNREFUSED' });
  const result = await probeProduct(product('t54w'), { fetchImpl: responder(refused) });

  assert.equal(result.up, false);
  assert.equal(result.deviceReachable, false);
  assert.match(result.error, /Nothing is listening/);
});

test('a console that hangs is reported as a timeout, not as down-and-silent', async () => {
  const timeout = Object.assign(new Error('The operation was aborted'), { name: 'TimeoutError' });
  const result = await probeProduct(product('t54w'), { fetchImpl: responder(timeout), timeoutMs: 25 });

  assert.equal(result.up, false);
  assert.match(result.error, /No answer within 25 ms/);
});

test('a port held by something else is not called a console', async () => {
  const result = await probeProduct(product('dp750'), {
    fetchImpl: responder({ status: 200, body: '<html>some other service</html>' }),
  });

  assert.equal(result.up, true, 'something answered, so the port is in use');
  assert.match(result.error, /not this console's JSON/);
  assert.equal(result.deviceReachable, false);
});

test('a console that cannot read its device says so instead of looking healthy', async () => {
  const result = await probeProduct(product('ht802'), {
    fetchImpl: responder({ status: 502, body: { ok: false, error: { message: 'Cannot reach the handset at 192.168.1.5.' } } }),
  });

  assert.equal(result.up, true);
  assert.equal(result.deviceReachable, false);
  assert.match(result.error, /Cannot reach the handset/);
});

test('a device that is not reachable is a warning, not a console failure', async () => {
  const result = await probeProduct(product('dp750'), {
    fetchImpl: responder({ body: { ok: true, state: { device: { reachable: false }, accounts: [] } } }),
  });

  assert.equal(result.up, true);
  assert.equal(result.deviceReachable, false);
  assert.match(result.error, /device is not reachable/);
});

test('a console without /api/health is still judged by its device report', async () => {
  const result = await probeProduct(product('dp750'), {
    fetchImpl: async (url) => {
      if (url.endsWith('/api/health')) return { status: 404, text: async () => 'Not found.' };
      return {
        status: 200,
        text: async () => JSON.stringify({
          ok: true,
          state: { device: { reachable: true, model: 'DP750' }, accounts: [{ configured: true }] },
        }),
      };
    },
  });

  assert.equal(result.up, true);
  assert.equal(result.deviceReachable, true);
  assert.equal(result.detail, '1 of 1 accounts configured');
});

test('a console whose own config cannot be read is not called "down" without explanation', async () => {
  const result = await probeProduct({ key: 'x', label: 'X', url: '', summarise: () => ({}) }, {
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
  });

  assert.equal(result.up, false);
  assert.match(result.error, /configuration could not be read/);
});

test('the provisioning URL for a reset unit travels with the card', async () => {
  const result = await probeProduct(product('ht802'), {
    fetchImpl: responder({
      body: {
        ok: true,
        state: {
          device: { reachable: false, error: 'The handset stopped answering.' },
          ports: [],
          provisioning: {
            url: 'http://192.168.1.17:8898/provision/c074ad3ed820.xml',
            path: '/provision/c074ad3ed820.xml',
            tokenRequired: true,
            canFetch: true,
          },
        },
      },
    }),
  });

  // A device that is down is exactly when someone needs the string, so it survives
  // a failed device read instead of vanishing with it.
  assert.equal(result.up, true);
  assert.equal(result.deviceReachable, false);
  assert.equal(result.provision.url, 'http://192.168.1.17:8898/provision/c074ad3ed820.xml');
  assert.equal(result.provision.tokenRequired, true);
  assert.equal(result.provision.canFetch, true);
});

test('the fetch proof travels with the card, whichever shape the console uses', async () => {
  const dp750 = await probeProduct(product('dp750'), {
    fetchImpl: responder({
      body: {
        ok: true,
        state: {
          device: { reachable: true, model: 'DP750' },
          accounts: [],
          provisioning: {
            path: '/provision/c074ad390706.xml',
            url: 'http://192.168.1.53:8909/provision/c074ad390706.xml',
            canFetch: true,
            lastFetch: { at: '2026-11-24T10:00:00.000Z', remote: '192.168.1.5' },
          },
        },
      },
    }),
  });
  assert.equal(dp750.provision.lastFetch.remote, '192.168.1.5');

  const t54w = await probeProduct(product('t54w'), {
    fetchImpl: responder({
      body: {
        ok: true,
        device: { model: 'T54W' },
        lines: { active: [{}], registered: 1 },
        provision: {
          path: '/provision/805e0c9d6c8d.cfg',
          url: 'http://192.168.1.53:8787/provision/805e0c9d6c8d.cfg',
          canFetch: true,
          lastFetch: null,
        },
      },
    }),
  });
  assert.equal(t54w.provision.path, '/provision/805e0c9d6c8d.cfg');
  // Never fetched is null, not an invented time: the page says so in words.
  assert.equal(t54w.provision.lastFetch, null);
});

test('a provisioning token never travels to the page with the URL', () => {
  const now = Date.parse('2026-11-25T12:00:00.000Z');

  // The ATA carries its token as a path segment, because its Config Server Path is a
  // directory it appends cfg<mac>.xml to.
  const path = withFreshness({
    url: 'http://192.168.1.53:8898/provision/t/2f2b98d52bdfaf8e4f863573e2e64e0c6e27d7c3/c074ad3ed820.xml',
    tokenRequired: true,
  }, now);
  assert.equal(path.url, 'http://192.168.1.53:8898/provision/t/<token>/c074ad3ed820.xml');
  assert.equal(path.tokenRedacted, true);
  assert.equal(path.tokenRequired, true);

  // The handsets accept it as a query parameter.
  const query = withFreshness({ url: 'http://192.168.1.53:8787/provision/805e0c9d6c8d.cfg?t=deadbeef' }, now);
  assert.equal(query.url, 'http://192.168.1.53:8787/provision/805e0c9d6c8d.cfg?t=<token>');
  assert.equal(query.tokenRedacted, true);

  // An untokened URL is left exactly as the console reported it.
  const open = withFreshness({ url: 'http://192.168.1.53:8909/provision/c074ad390706.xml', tokenRequired: false }, now);
  assert.equal(open.url, 'http://192.168.1.53:8909/provision/c074ad390706.xml');
  assert.equal(open.tokenRedacted, false);

  // A console that masked the token before sending it keeps saying so; the card
  // would otherwise read "token required" over a URL with no token in it.
  const atSource = withFreshness({
    url: 'http://192.168.1.53:8898/provision/t/<token>/c074ad3ed820.xml',
    tokenRequired: true,
    tokenRedacted: true,
  }, now);
  assert.equal(atSource.tokenRedacted, true);
  assert.equal(atSource.url, 'http://192.168.1.53:8898/provision/t/<token>/c074ad3ed820.xml');
});

test('a card carries the identifiers the board draws, and no credential', async () => {
  const result = await probeProduct(product('ht802'), {
    fetchImpl: responder({
      body: {
        ok: true,
        state: {
          device: { reachable: true, model: 'HT802', mac: 'C074AD3ED820', password: 'device-secret' },
          ports: [{ registered: true, sipUser: '15000', password: 'sip-secret', authId: 'auth-secret' }],
          provisioning: {
            url: 'http://192.168.1.53:8898/provision/t/page-token/c074ad3ed820.xml',
            path: '/provision/c074ad3ed820.xml',
            token: 'page-token',
            tokenRequired: true,
            canFetch: true,
          },
        },
      },
    }),
  });

  const published = JSON.stringify(result);
  for (const secret of ['device-secret', 'sip-secret', 'auth-secret', 'page-token']) {
    assert.ok(!published.includes(secret), `${secret} must not reach the page`);
  }

  // The identifiers the board draws stay: MAC is how a card is tied to the terminal
  // in front of an operator (and how the estate pairs a row), and the LAN address is
  // private, not routable from the internet.
  assert.equal(result.mac, 'C074AD3ED820');
  assert.equal(result.provision.url, 'http://192.168.1.53:8898/provision/t/<token>/c074ad3ed820.xml');
  assert.equal(result.provision.tokenRedacted, true);
});

test('a fetch older than the interval the product reports is marked overdue', () => {
  const now = Date.parse('2026-11-25T12:00:00.000Z');
  const fetchAt = (minutes) => ({ lastFetch: { at: new Date(now - minutes * 60000).toISOString(), remote: '192.168.1.10' }, repeatMinutes: 60 });

  const fresh = withFreshness(fetchAt(30), now);
  assert.equal(fresh.ageMinutes, 30);
  assert.equal(fresh.stale, false);

  const missed = withFreshness(fetchAt(30 + 60 + 16), now);
  assert.equal(missed.stale, true);

  // A product with no timer (the ATA and the base fetch at boot) is never "overdue".
  const bootOnly = withFreshness({ ...fetchAt(60 * 24 * 30), repeatMinutes: null }, now);
  assert.equal(bootOnly.stale, false);
  assert.equal(bootOnly.repeatMinutes, null);
});

test('a product with no provisioning route leaves the card without one', async () => {
  const result = await probeProduct(product('t54w'), {
    fetchImpl: responder({ body: { ok: true, device: { model: 'T54W' }, lines: { active: [{}], registered: 1 } } }),
  });

  assert.equal(result.provision, null);
});

test('one slow console does not delay a report on the others', async () => {
  const results = await probeAll(products.slice(0, 2), {
    fetchImpl: async (url) => {
      if (url.includes(':8787') || url.endsWith(`${product('t54w').url}/api/state`)) {
        return { status: 200, text: async () => JSON.stringify({ ok: true, device: { model: 'T54W' }, lines: { active: [] } }) };
      }
      return { status: 200, text: async () => JSON.stringify({ ok: true, state: { device: { reachable: true }, ports: [] } }) };
    },
  });

  assert.equal(results.length, 2);
  assert.equal(results.filter((entry) => entry.up).length, 2);
});
