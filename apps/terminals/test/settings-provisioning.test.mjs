import test from 'node:test';
import assert from 'node:assert/strict';

import { buildConfig } from '../server/provisioning.mjs';

const base = {
  device: { mac: '80:5E:0C:9D:6C:8D', name: 'T54W', model: 'T54W' },
  accounts: [{ account: 1, extension: '301', password: 'secret' }],
  voice: { registrar: 'sip.example', port: 5060, transport: 'udp' },
  provisioning: { repeatMinutes: 60 },
  brand: { product: 'Telno T54W2026', name: 'Telno', vendor: 'Innotel' },
  publicUrl: 'http://192.168.1.53:8787/provision/805e0c9d6c8d.cfg',
};

test('operator settings are emitted as their own block, after the defaults', () => {
  const cfg = buildConfig({ ...base, settings: { 'features.dnd.enable': '0', 'local_time.time_zone': '+1' } });
  assert.match(cfg.body, /# -- operator settings/);
  assert.match(cfg.body, /^features\.dnd\.enable = 0$/m);
  assert.match(cfg.body, /^local_time\.time_zone = \+1$/m);
  // Emitted after the time block, so an operator value can override a default.
  assert.ok(cfg.body.indexOf('features.dnd.enable') > cfg.body.indexOf('local_time.ntp_server1'));
});

test('the time zone is the deployment\u2019s, not a constant in this file', () => {
  const cfg = buildConfig({ ...base, localTime: { zone: '-5', name: 'United States-New York' } });
  assert.match(cfg.body, /^local_time\.time_zone = -5$/m);
  assert.match(cfg.body, /^local_time\.time_zone_name = United States-New York$/m);
  // Still before the operator block, so an operator value can override it.
  assert.ok(cfg.body.indexOf('local_time.time_zone =') < cfg.body.indexOf('lang.gui'));
});

test('a console with no time zone says nothing rather than asserting UTC', () => {
  const cfg = buildConfig(base);
  assert.doesNotMatch(cfg.body, /^local_time\.time_zone\s*=/m);
  assert.doesNotMatch(cfg.body, /^local_time\.time_zone_name\s*=/m);
  // The rest of the time block is still there: only the zone is a deployment fact.
  assert.match(cfg.body, /^local_time\.ntp_server1 = pool\.ntp\.org$/m);
});

test('a key that would inject a second setting is dropped, not escaped', () => {
  const cfg = buildConfig({ ...base, settings: { 'good.key': '1', 'bad key': '2', 'bad=key': '3', 'bad\nkey': '4' } });
  assert.match(cfg.body, /^good\.key = 1$/m);
  assert.doesNotMatch(cfg.body, /bad key/);
  assert.doesNotMatch(cfg.body, /bad=key/);
});

test('a value with a line break is flattened to one line', () => {
  const cfg = buildConfig({ ...base, settings: { 'features.dnd.enable': '0\naccount.1.password = leaked' } });
  const line = cfg.body.split('\n').find((entry) => entry.startsWith('features.dnd.enable'));
  assert.equal(line, 'features.dnd.enable = 0 account.1.password = leaked');
});

test('no operator block is emitted when nothing is set', () => {
  const cfg = buildConfig(base);
  assert.doesNotMatch(cfg.body, /operator settings/);
});
