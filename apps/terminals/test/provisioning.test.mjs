/**
 * The provisioning file the T54W fetches.
 *
 * Two things matter here: that the file is complete enough for the handset to
 * register, and that no password reaches a preview or a browser. Both are asserted
 * against the generator rather than by reading the output by eye.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { buildConfig, maskSecrets, provisionUrl } from '../server/provisioning.mjs';

const account = (overrides = {}) => ({
  account: 1,
  extension: '7745057135',
  label: 'Denovo Credit Corp',
  authName: '7745057135',
  password: 'sip-secret',
  ...overrides,
});

const build = (overrides = {}) =>
  buildConfig({
    device: { mac: 'c0:74:ad:39:07:06', name: 'Front desk', model: 'T54W', firmware: '96.86.0.85' },
    accounts: [account()],
    voice: { registrar: '192.168.1.30', port: 5060, transport: 'udp' },
    provisioning: { repeatMinutes: 30 },
    brand: { product: 'Telno T54W2026', name: 'Telno', vendor: 'Innotel Labs' },
    publicUrl: 'http://console.lan:8787/provision/c074ad390706.cfg',
    ...overrides,
  });

test('the file is addressed by the handset MAC', () => {
  const config = build();
  assert.equal(config.mac, 'C0:74:AD:39:07:06');
  assert.equal(config.fileName, 'c074ad390706.cfg');
});

test('a line is written with everything the handset needs to register', () => {
  const body = build().body;
  assert.match(body, /^account\.1\.enable = 1$/m);
  assert.match(body, /^account\.1\.user_name = 7745057135$/m);
  assert.match(body, /^account\.1\.auth_name = 7745057135$/m);
  assert.match(body, /^account\.1\.password = sip-secret$/m);
  assert.match(body, /^account\.1\.sip_server\.1\.address = 192\.168\.1\.30$/m);
  assert.match(body, /^account\.1\.sip_server\.1\.port = 5060$/m);
  // 0 = UDP. A handset pointed at a transport the switch does not speak registers
  // forever and reports nothing, so this value is not cosmetic.
  assert.match(body, /^account\.1\.sip_server\.1\.transport = 0$/m);
});

test('the transport follows the configured one', () => {
  assert.match(build({ voice: { registrar: '192.168.1.30', port: 5061, transport: 'tls' } }).body,
    /^account\.1\.sip_server\.1\.transport = 2$/m);
});

test('codec slots above the configured stack are switched off', () => {
  const body = build().body;
  assert.match(body, /^account\.1\.codec\.1\.payload_type = PCMU$/m);
  assert.match(body, /^account\.1\.codec\.5\.enable = 0$/m);
});

test('zero-touch settings point the handset back at this console', () => {
  const body = build().body;
  assert.match(body, /^static\.auto_provision\.server\.url = http:\/\/console\.lan:8787\/provision\/c074ad390706\.cfg$/m);
  assert.match(body, /^static\.auto_provision\.repeat\.minutes = 30$/m);
});

test('a password never appears in the masked preview', () => {
  const config = build();
  assert.ok(config.body.includes('sip-secret'), 'the handset itself needs the password');
  assert.ok(!config.masked.includes('sip-secret'), 'the preview must never carry it');
  assert.match(config.masked, /^account\.1\.password = •+$/m);
});

test('masking keeps every line on its own line', () => {
  // The mask uses [ \t] rather than \s on purpose: \s spans newlines, which would
  // swallow the line break and push the masked value onto the next key.
  const config = build();
  assert.equal(config.masked.split('\n').length, config.body.split('\n').length);
  assert.match(config.masked, /^account\.1\.sip_server\.1\.address = 192\.168\.1\.30$/m);
});

test('an empty password is named as unset rather than masked', () => {
  assert.match(maskSecrets('account.1.password = '), /account\.1\.password = \(not set\)/);
});

test('a device with no MAC is a warning, not a silent file', () => {
  const config = build({ device: { mac: '' } });
  assert.equal(config.mac, '');
  assert.ok(config.warnings.some((w) => /no MAC/.test(w.text) && w.level === 'danger'));
});

test('a missing registrar is fatal, because every line would register nowhere', () => {
  const config = build({ voice: { registrar: '', port: 5060, transport: 'udp' } });
  assert.ok(config.warnings.some((w) => /No SIP registrar/.test(w.text) && w.level === 'danger'));
});

test('UDP on 5061 is called out as a listener that does not exist', () => {
  const config = build({ voice: { registrar: '192.168.1.30', port: 5061, transport: 'udp' } });
  assert.ok(config.warnings.some((w) => /UDP on 5061/.test(w.text)));
});

test('a line with no password is warned about, not dropped', () => {
  const config = build({ accounts: [account({ password: '' })] });
  assert.ok(config.warnings.some((w) => /no password/.test(w.text)));
  assert.equal(config.accounts, 1);
});

test('five passwordless lines are one finding, not five', () => {
  // One thing to fix was reported once per line, which filled the provisioning
  // screen with identical banners and pushed the file itself out of view.
  const accounts = [1, 2, 3, 4, 5].map((n) => account({ account: n, extension: `774505713${n}`, password: '' }));
  const warnings = build({ accounts }).warnings.filter((w) => /no password/.test(w.text));
  assert.equal(warnings.length, 1, 'the same problem repeated per line is still one problem');
  assert.match(warnings[0].text, /5 accounts/);
  assert.match(warnings[0].text, /1, 2, 3, 4, 5/, 'and it still names which lines');
});

test('an account number outside 1..16 is refused', () => {
  assert.ok(build({ accounts: [account({ account: 17 })] }).warnings.some((w) => /outside the phone's 1\.\.16 range/.test(w.text)));
  assert.ok(build({ accounts: [account({ account: 0 })] }).warnings.some((w) => /outside the phone's 1\.\.16 range/.test(w.text)));
});

test('the same account twice is called out, because the phone keeps one', () => {
  const config = build({ accounts: [account(), account({ extension: '7745057136' })] });
  assert.ok(config.warnings.some((w) => /defined twice/.test(w.text)));
});

test('an empty plan still produces a valid file and says so', () => {
  const config = build({ accounts: [] });
  assert.equal(config.accounts, 0);
  assert.ok(config.warnings.some((w) => /No SIP line is configured/.test(w.text)));
  assert.match(config.body, /# No line configured/);
});

test('the voice path names a gateway when one exists, and says so when it does not', () => {
  const withGateway = build({
    voice: { registrar: '192.168.1.30', port: 5060, transport: 'udp', cantusRelay: 'relay.lan:5060', gateway: 'gw.lan' },
  }).body;
  assert.match(withGateway, /Calls cross at {6}: gw\.lan \(SIP <-> Cantus gateway\)/);
  assert.match(withGateway, /This handset cannot register to a Cantus node directly/);

  const without = build({
    voice: { registrar: '192.168.1.30', port: 5060, transport: 'udp', cantusRelay: 'relay.lan:5060' },
  }).body;
  assert.match(without, /no gateway configured/);
});

test('a plain SIP estate is not described as Cantus', () => {
  const body = build({ voice: { registrar: '192.168.1.30', port: 5060, transport: 'udp' } }).body;
  assert.match(body, /backend {12}: SIP registrar only/);
  assert.ok(!body.includes('Cantus'));
});

test('values are flattened onto one line, so a stray newline cannot inject a key', () => {
  const config = build({ accounts: [account({ label: 'Front\naccount.9.enable = 1' })] });
  assert.match(config.body, /^account\.1\.label = Front account\.9\.enable = 1$/m);
  // The text survives as data on line 1's label; it must not become a key of its own.
  const injected = config.body.split('\n').filter((line) => /^account\.9\.enable\s*=/.test(line));
  assert.deepEqual(injected, [], 'a newline in a label must not create a parameter');
});

test('a removed line is disabled in the file rather than merely omitted', () => {
  const body = build({ disabledAccounts: [2] }).body;
  assert.match(body, /^account\.2\.enable = 0$/m);
  assert.ok(!body.includes('account.2.user_name'), 'nothing else is written for a removed line');
});

test('a line that is configured again is not also disabled', () => {
  const accounts = [account(), account({ account: 2, extension: '7745057136' })];
  const body = build({ accounts, disabledAccounts: [2] }).body;
  assert.match(body, /^account\.2\.enable = 1$/m);
  assert.ok(!/^account\.2\.enable = 0$/m.test(body), 'the file must not disable the line it just enabled');
});

test('the provisioning URL is MAC-addressed and carries the token when set', () => {
  assert.equal(provisionUrl('http://console:8787', 'C0:74:AD:39:07:06', ''), 'http://console:8787/provision/c074ad390706.cfg');
  assert.equal(
    provisionUrl('http://console:8787', 'C0:74:AD:39:07:06', 'tok'),
    'http://console:8787/provision/c074ad390706.cfg?t=tok'
  );
});
