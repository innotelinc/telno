import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTER_MODELS, buildAdapterPanels, isLoopbackHost, normaliseMac, prettyMac } from '../server/adapters.js';

const extensions = [
  { id: 1, extension: '101', name: 'Front desk', secret: 'front-secret', enabled: 1 },
  { id: 2, extension: '102', name: 'Fax machine', secret: 'fax-secret', enabled: 1 },
  { id: 3, extension: '103', name: 'Spare', secret: '', enabled: 0 }
];

const panels = (rows, overrides = {}) =>
  buildAdapterPanels({ rows, extensions, sipHost: 'pbx.example', sipPort: 5060, ...overrides });

test('three models, in the order the panels read', () => {
  assert.deepEqual(ADAPTER_MODELS.map((model) => model.id), ['ht802', 'dp750', 't54w']);
  const { models } = panels([]);
  assert.equal(models.length, 3);
  assert.deepEqual(models.map((model) => model.count), [0, 0, 0]);
});

test('a loopback address is recognised as unusable, a LAN one is not', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', '::1', '[::1]', '0.0.0.0', '']) {
    assert.equal(isLoopbackHost(host), true, `${host || '(empty)'} should be treated as this machine`);
  }
  for (const host of ['192.168.1.53', 'pbx.example.com', '10.1.2.3', '73.68.203.71', '2001:db8::1']) {
    assert.equal(isLoopbackHost(host), false, `${host} is reachable`);
  }
});

test('a loopback address becomes a warning, not a value to copy', () => {
  const { sipHostMissing, sipAddressSetting, models } = buildAdapterPanels({
    rows: [{ id: 1, name: 'Closet', model: 'ht802', mac: 'C074AD123456', line1: 1, enabled: 1 }],
    extensions,
    sipHost: '127.0.0.1',
    sipPort: 5060
  });
  assert.equal(sipHostMissing, true);
  assert.match(sipAddressSetting, /Public address for NAT/);
  const line = models.find((model) => model.id === 'ht802').units[0].slots[0].line;
  assert.equal(line.server, '');
  assert.equal(line.serverMissing, true);
  // The block a technician copies says so instead of naming 127.0.0.1.
  assert.equal(line.fields.find((field) => field.key === 'SIP Server').value, 'NOT SET');
  assert.doesNotMatch(JSON.stringify(line.fields), /127\.0\.0\.1/);
});

test('a real address is written through and not flagged', () => {
  const { sipHostMissing, models } = panels([]);
  assert.equal(sipHostMissing, false);
  const line = panels([{ id: 1, name: 'Closet', model: 'ht802', mac: 'C074AD123456', line1: 1, enabled: 1 }])
    .models.find((model) => model.id === 'ht802').units[0].slots[0].line;
  assert.equal(line.server, 'pbx.example');
  assert.equal(line.serverMissing, false);
  assert.equal(line.fields.find((field) => field.key === 'SIP Server').value, 'pbx.example');
});

test('a MAC survives however it was typed, and nothing else does', () => {
  assert.equal(normaliseMac('c0:74:ad:12:34:56'), 'C074AD123456');
  assert.equal(normaliseMac('c0-74-ad-12-34-56'), 'C074AD123456');
  assert.equal(normaliseMac(' c074ad123456 '), 'C074AD123456');
  assert.equal(normaliseMac('C074AD12345'), '', 'eleven digits is not a MAC');
  assert.equal(normaliseMac('C074AD12345Z'), '', 'a letter past F is not hex');
  assert.equal(prettyMac('c074ad123456'), 'C0:74:AD:12:34:56');
});

test('an HT802 fills both FXS ports from its two line fields', () => {
  const { models } = panels([{ id: 7, name: 'Wiring closet', model: 'ht802', mac: 'C074AD123456', line1: 1, line2: 2, enabled: 1 }]);
  const unit = models.find((model) => model.id === 'ht802').units[0];
  assert.equal(unit.configured, 2);
  assert.deepEqual(unit.slots.map((slot) => slot.label), ['FXS port 1', 'FXS port 2']);
  assert.deepEqual(unit.slots.map((slot) => slot.line.extension), ['101', '102']);
  assert.deepEqual(unit.slots.map((slot) => slot.line.account), ['Account 1', 'Account 2']);
  assert.deepEqual(unit.warnings, []);
});

test('a T54W gets the Yealink keys, an HT802 gets its own field names', () => {
  const { models } = panels([
    { id: 1, name: 'Desk', model: 't54w', mac: '001565A1B2C3', line1: 1, enabled: 1 },
    { id: 2, name: 'Closet', model: 'ht802', mac: 'C074AD123456', line1: 1, enabled: 1 }
  ]);
  const phone = models.find((model) => model.id === 't54w').units[0].slots[0].line;
  const ata = models.find((model) => model.id === 'ht802').units[0].slots[0].line;

  const phoneKeys = phone.fields.map((field) => field.key);
  assert.ok(phoneKeys.includes('account.1.user_name'));
  assert.ok(phoneKeys.includes('account.1.sip_server.1.address'));
  assert.equal(phone.fields.find((field) => field.key === 'account.1.password').value, 'front-secret');
  assert.equal(phone.fields.find((field) => field.key === 'account.1.sip_server.1.address').value, 'pbx.example');
  assert.equal(phone.fields.find((field) => field.key === 'account.1.sip_server.1.port').value, '5060');

  const ataUser = ata.fields.find((field) => field.key === 'SIP User ID');
  assert.equal(ataUser.value, '101');
  assert.equal(ata.fields.find((field) => field.key === 'Authenticate Password').value, 'front-secret');
  assert.equal(ata.fields.find((field) => field.key === 'SIP Server').value, 'pbx.example');
});

test('a read-only session sees the line but never the password', () => {
  const { models } = panels([{ id: 1, name: 'Desk', model: 't54w', mac: '001565A1B2C3', line1: 1, enabled: 1 }], {
    includeSecrets: false
  });
  const line = models.find((model) => model.id === 't54w').units[0].slots[0].line;
  assert.equal(line.secret, '');
  assert.equal(line.extension, '101');
  assert.equal(line.fields.find((field) => field.key === 'account.1.password').value, '');
});

test('a second line on a one-line model is ignored and said out loud', () => {
  const { models } = panels([{ id: 1, name: 'Desk', model: 't54w', mac: '001565A1B2C3', line1: 1, line2: 2, enabled: 1 }]);
  const unit = models.find((model) => model.id === 't54w').units[0];
  assert.equal(unit.slots.length, 1);
  assert.equal(unit.slots[0].line.extension, '101');
  assert.match(unit.warnings.join(' '), /one line/i);
});

test('the same extension on both FXS ports is flagged, not silently allowed', () => {
  const { models } = panels([{ id: 1, name: 'Closet', model: 'ht802', mac: 'C074AD123456', line1: 1, line2: 1, enabled: 1 }]);
  const unit = models.find((model) => model.id === 'ht802').units[0];
  assert.match(unit.warnings.join(' '), /fight/i);
});

test('a bad MAC and an empty unit are reported', () => {
  const { models } = panels([{ id: 1, name: 'Mystery', model: 'dp750', mac: 'nope', enabled: 1 }]);
  const unit = models.find((model) => model.id === 'dp750').units[0];
  assert.equal(unit.mac, '');
  assert.equal(unit.displayMac, 'nope');
  assert.equal(unit.configured, 0);
  assert.match(unit.warnings.join(' '), /twelve hex digits/i);
  assert.match(unit.warnings.join(' '), /no extension/i);
});

test('a disabled extension still shows, marked disabled', () => {
  const { models } = panels([{ id: 1, name: 'Spare', model: 't54w', mac: '001565A1B2C3', line1: 3, enabled: 1 }]);
  const line = models.find((model) => model.id === 't54w').units[0].slots[0].line;
  assert.equal(line.extension, '103');
  assert.equal(line.enabled, false);
});

test('rows of an unknown model are counted, not shown in a panel', () => {
  const result = panels([
    { id: 1, name: 'Old thing', model: 'spa112', mac: 'C074AD123456', line1: 1, enabled: 1 },
    { id: 2, name: 'Desk', model: 't54w', mac: '001565A1B2C3', line1: 1, enabled: 1 }
  ]);
  assert.equal(result.units, 1);
  assert.equal(result.unrecognisedModels, 1);
});
