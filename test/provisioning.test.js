import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildProvisioningFile, macFromFilename } from '../server/provisioning.js';

const extensions = [
  { id: 1, extension: '101', name: 'Front desk', secret: 'front-secret', enabled: 1 },
  { id: 2, extension: '102', name: 'Fax & scan', secret: 'fax-secret', enabled: 1 }
];

const build = (row, overrides = {}) =>
  buildProvisioningFile({ row, extensions, sipHost: 'pbx.example', sipPort: 5060, ...overrides });

const ht802 = { id: 1, name: 'Wiring closet', model: 'ht802', mac: 'c0:74:ad:12:34:56', line1: 1, line2: 2, enabled: 1 };

test('HT802 port 1 uses the P271 family, port 2 the P401 family', () => {
  const file = build(ht802);
  assert.equal(file.ok, true);
  assert.equal(file.filename, 'cfgc074ad123456.xml');
  assert.equal(file.contentType, 'application/xml');

  const body = file.body;
  // Port 1
  assert.match(body, /<P271>1<\/P271>/);
  // P270 is the account name: the extension's name, not the adapter's location.
  assert.match(body, /<P270>Front desk<\/P270>/);
  assert.match(body, /<P47>pbx\.example:5060<\/P47>/);
  assert.match(body, /<P35>101<\/P35>/);
  assert.match(body, /<P36>101<\/P36>/);
  assert.match(body, /<P34>front-secret<\/P34>/);
  assert.match(body, /<P3>Front desk<\/P3>/);
  // Port 2 — the ones that are not simply port 1 with a higher number.
  assert.match(body, /<P401>1<\/P401>/);
  assert.match(body, /<P747>pbx\.example:5060<\/P747>/);
  assert.match(body, /<P735>102<\/P735>/);
  assert.match(body, /<P736>102<\/P736>/);
  assert.match(body, /<P734>fax-secret<\/P734>/);
  assert.match(body, /<P703>Fax &amp; scan<\/P703>/);
});

test('an HT802 port with no extension is switched off, not left as it was', () => {
  const file = build({ ...ht802, line2: null });
  assert.match(file.body, /<P401>0<\/P401>/);
  assert.doesNotMatch(file.body, /<P735>/);
});

test('the XML envelope carries the MAC the unit validates against', () => {
  const file = build(ht802);
  assert.ok(file.body.startsWith('<?xml version="1.0" encoding="UTF-8" ?>'));
  assert.match(file.body, /<gs_provision version="1">/);
  assert.match(file.body, /<mac>C074AD123456<\/mac>/);
  assert.match(file.body, /<config version="1">/);
  assert.ok(file.body.trimEnd().endsWith('</gs_provision>'));
});

test('DP750 writes a profile for the server and a DECT account for the credentials', () => {
  const file = build({ id: 2, name: 'Reception', model: 'dp750', mac: 'C074ADAAAAAA', line1: 1, enabled: 1 });
  assert.equal(file.ok, true);
  assert.equal(file.filename, 'cfgc074adaaaaaa.xml');

  assert.match(file.body, /<P27001>Reception<\/P27001>/);
  assert.match(file.body, /<P271>1<\/P271>/);
  assert.match(file.body, /<P47>pbx\.example:5060<\/P47>/);
  // The DECT account block — DP750 does not use P35/P36/P34/P3.
  assert.match(file.body, /<P4060>101<\/P4060>/);
  assert.match(file.body, /<P4090>101<\/P4090>/);
  assert.match(file.body, /<P4120>front-secret<\/P4120>/);
  assert.match(file.body, /<P4180>Front desk<\/P4180>/);
  assert.match(file.body, /<P4595>1<\/P4595>/);
  assert.match(file.body, /<P27020>Front desk<\/P27020>/);
  assert.doesNotMatch(file.body, /<P35>/);
  assert.doesNotMatch(file.body, /<P34>/);
});

test('a DP750 with no extension leaves profile 1 inactive', () => {
  const file = build({ id: 3, name: 'Spare base', model: 'dp750', mac: 'C074ADBBBBBB', enabled: 1 });
  assert.match(file.body, /<P271>0<\/P271>/);
  assert.doesNotMatch(file.body, /<P4060>/);
});

test('T54W writes the Yealink MAC-oriented CFG, header first', () => {
  const file = build({ id: 4, name: 'Desk', model: 't54w', mac: '001565A1B2C3', line1: 1, enabled: 1 });
  assert.equal(file.ok, true);
  assert.equal(file.filename, '001565a1b2c3.cfg');
  assert.equal(file.contentType, 'text/plain');
  assert.equal(file.body.split('\n')[0], '#!version:1.0.0.1');
  assert.match(file.body, /^account\.1\.enable = 1$/m);
  assert.match(file.body, /^account\.1\.label = 101$/m);
  assert.match(file.body, /^account\.1\.display_name = Front desk$/m);
  assert.match(file.body, /^account\.1\.user_name = 101$/m);
  assert.match(file.body, /^account\.1\.auth_name = 101$/m);
  assert.match(file.body, /^account\.1\.password = front-secret$/m);
  assert.match(file.body, /^account\.1\.sip_server\.1\.address = pbx\.example$/m);
  assert.match(file.body, /^account\.1\.sip_server\.1\.port = 5060$/m);
  // Nothing that was not confirmed for the model.
  assert.doesNotMatch(file.body, /transport_type/);
  assert.doesNotMatch(file.body, /outbound_proxy/);
});

test('a T54W with no extension is disabled rather than left enrolled', () => {
  const file = build({ id: 5, name: 'Spare', model: 't54w', mac: '001565A1B2C4', enabled: 1 });
  assert.match(file.body, /^account\.1\.enable = 0$/m);
  assert.doesNotMatch(file.body, /account\.1\.password/);
});

test('refusals say what is missing', () => {
  assert.equal(build({ ...ht802, mac: 'nope' }).ok, false);
  assert.match(build({ ...ht802, mac: 'nope' }).error, /MAC/);
  assert.equal(build({ ...ht802, model: 'spa112' }).ok, false);
  assert.match(build({ ...ht802, model: 'spa112' }).error, /format/);
  assert.equal(build(ht802, { sipHost: '' }).ok, false);
  assert.match(build(ht802, { sipHost: '' }).error, /SIP address/);
  // A loopback address is refused rather than written into a file a unit would obey.
  const loopback = build(ht802, { sipHost: '127.0.0.1' });
  assert.equal(loopback.ok, false);
  assert.match(loopback.error, /this machine/);
  assert.match(loopback.error, /Public address for NAT/);
});

test('a device filename maps back to its MAC, and anything else does not', () => {
  assert.equal(macFromFilename('cfgc074ad123456.xml'), 'C074AD123456');
  assert.equal(macFromFilename('c074ad123456.xml'), 'C074AD123456');
  assert.equal(macFromFilename('001565a1b2c3.cfg'), '001565A1B2C3');
  assert.equal(macFromFilename('cfg123.xml'), '');
  assert.equal(macFromFilename('../../etc/passwd'), '');
});
