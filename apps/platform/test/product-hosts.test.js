/**
 * The doors the server enforces and the products the app shows are one list.
 *
 * `config.sso.adminHosts` and `config.sso.customerHosts` decide which hostname
 * may stand at which door; `web/src/product.js` decides what that hostname is
 * called. A host added to one and not the other is a door with no name — the
 * page renders as a plain install while the server still sorts it into an
 * administrator's room or a customer's — which is exactly how `estate` was
 * reachable for days before the app knew the name. This test makes that drift a
 * failure instead of a discovery.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-products-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { config } = await import('../src/config.js');
const { productName } = await import('../web/src/product.js');

test('every host the server treats as a door names a product', () => {
  const doors = [...config.sso.adminHosts, ...config.sso.customerHosts];
  assert.ok(doors.length > 0, 'the server names at least one admin or customer door');
  const unnamed = doors.filter((host) => !productName(host));
  assert.deepEqual(
    unnamed,
    [],
    `the server enforces ${unnamed.join(', ')} as a door, but the web app has no product for it. ` +
      'Add the host to PRODUCTS in web/src/product.js.'
  );
});

test('the three doors the estate runs are the ones this build serves', () => {
  assert.ok(config.sso.adminHosts.includes('one.telno.services'), 'Telno One is an administrator door');
  assert.ok(config.sso.adminHosts.includes('estate.telno.services'), 'Telno Estate is an administrator door');
  assert.ok(config.sso.customerHosts.includes('my.telno.services'), 'My Telno is the customer door');
  for (const host of ['one.telno.services', 'estate.telno.services', 'my.telno.services']) {
    assert.ok(productName(host), `${host} has a name in the app`);
  }
});
