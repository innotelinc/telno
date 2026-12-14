/**
 * Which wire a send takes.
 *
 * The internal switch is the platform's own fax path, so a workspace whose
 * console bridge is configured must not sit on the simulator and quietly mark
 * rows delivered. These tests pin that preference, and that a requested adapter
 * without credentials is refused rather than simulated.
 */
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

const { getProvider, providerStatus } = await import('../server/providers.js');

const KEYS = [
  'FAX_PROVIDER',
  'TELNO_URL',
  'FAXLINE_TOKEN',
  'TELNYX_API_KEY',
  'TELNYX_CONNECTION_ID',
  'FAX_SEND_URL',
  'FAXLINE_DEV_TOOLS',
];

beforeEach(() => {
  for (const key of KEYS) delete process.env[key];
});

test('with nothing configured the workspace refuses instead of simulating', () => {
  const status = providerStatus();
  assert.equal(status.active, 'unavailable');
  assert.equal(status.mode, 'unconfigured');
  assert.equal(status.configured, false);
  assert.equal(status.requested, 'telno');
  assert.equal(status.fallback, true);
  assert.ok(!status.available.some((adapter) => adapter.id === 'simulator'));
});

test('the simulator is registered only for the test suite', () => {
  process.env.FAXLINE_DEV_TOOLS = '1';
  process.env.FAX_PROVIDER = 'simulator';
  assert.equal(getProvider().id, 'simulator');
  assert.ok(providerStatus().available.some((adapter) => adapter.id === 'simulator'));
});

test('the internal switch is used whenever its console bridge is configured', () => {
  process.env.TELNO_URL = 'http://127.0.0.1:8080';
  process.env.FAXLINE_TOKEN = 'test-token';

  for (const requested of [undefined, '', 'simulator']) {
    if (requested === undefined) delete process.env.FAX_PROVIDER;
    else process.env.FAX_PROVIDER = requested;

    assert.equal(getProvider().id, 'telno');
    const status = providerStatus();
    assert.equal(status.active, 'telno');
    assert.equal(status.requested, 'telno');
    assert.equal(status.mode, 'live');
    assert.equal(status.configured, true);
    assert.equal(status.fallback, false);
  }
});

test('an external carrier can still be chosen over the internal switch', () => {
  process.env.TELNO_URL = 'http://127.0.0.1:8080';
  process.env.FAXLINE_TOKEN = 'test-token';
  process.env.FAX_PROVIDER = 'webhook';
  process.env.FAX_SEND_URL = 'http://gateway.example/fax';

  assert.equal(getProvider().id, 'webhook');
  assert.equal(providerStatus().requested, 'webhook');
});

test('a requested adapter with no credentials refuses instead of simulating', () => {
  process.env.FAX_PROVIDER = 'telnyx';
  const status = providerStatus();
  assert.equal(status.active, 'unavailable');
  assert.equal(status.mode, 'unconfigured');
  assert.equal(status.configured, false);
  assert.equal(status.fallback, true);
  assert.match(status.description, /no credentials/i);
});

test('half a bridge is not a bridge: one missing credential is not configured', () => {
  process.env.TELNO_URL = 'http://127.0.0.1:8080';
  process.env.FAX_PROVIDER = 'telno';
  assert.equal(getProvider().id, 'unavailable');
  assert.equal(providerStatus().configured, false);
});
