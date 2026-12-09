import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCatalogue, groupIdFor, labelFor, validateChanges } from '../shared/settings/catalog.mjs';

const FLAT = {
  'account.1.user_name': '301',
  'account.1.password': 'hunter2',
  'network.internet_port.ip': '192.168.1.10',
  'wui.config.BluetoothFuncEnable': '1',
  'wui.device.mac': '80:5E:0C:9D:6C:8D',
  P30: 'pool.ntp.org',
  P4120: 'secret',
  P89: 'DP750',
};

test('a key lands in the section an operator would look in', () => {
  assert.equal(groupIdFor('account.1.user_name'), 'account.1');
  assert.equal(groupIdFor('network.internet_port.ip'), 'network');
  assert.equal(groupIdFor('wui.config.BluetoothFuncEnable'), 'wui');
  assert.equal(groupIdFor('P4060'), 'params');
  assert.equal(groupIdFor('nonsense.key'), 'other');
});

test('labels are readable without the vendor i18n bundle', () => {
  assert.equal(labelFor('account.1.user_name'), 'User name');
  assert.equal(labelFor('account.1.password'), 'Password');
  assert.equal(labelFor('network.internet_port.ip'), 'IP');
  assert.equal(labelFor('P4060'), 'P4060');
});

test('secrets are never echoed, only marked as stored', () => {
  const catalogue = buildCatalogue(FLAT);
  const password = catalogue.groups.flatMap((group) => group.fields).find((field) => field.key === 'account.1.password');
  assert.equal(password.type, 'secret');
  assert.equal(password.value, '');
  assert.equal(password.set, true);
  assert.equal(catalogue.secrets, 1);
  assert.equal(catalogue.groups.find((group) => group.id === 'account.1').label, 'Account 1');
});

test('a device-owned identity value is read-only', () => {
  const catalogue = buildCatalogue(FLAT, { readOnly: ['P89'] });
  const model = catalogue.groups.flatMap((group) => group.fields).find((field) => field.key === 'P89');
  assert.equal(model.type, 'readonly');
  assert.equal(catalogue.editable, catalogue.count - 2); // P89 and the device MAC
});

test('a blank secret means "leave it alone", not "erase it"', () => {
  const catalogue = buildCatalogue(FLAT);
  const { clean, rejected } = validateChanges({ 'account.1.password': '' }, catalogue);
  assert.deepEqual(clean, {});
  assert.deepEqual(rejected, []);
});

test('a changed secret is written; an unchanged setting is dropped', () => {
  const catalogue = buildCatalogue(FLAT);
  const { clean } = validateChanges({ 'account.1.password': 'newpass', 'account.1.user_name': '301' }, catalogue);
  assert.deepEqual(clean, { 'account.1.password': 'newpass' });
});

test('read-only and unknown keys are refused with a reason', () => {
  const catalogue = buildCatalogue(FLAT);
  const { clean, rejected } = validateChanges({ 'wui.device.mac': '00:00:00:00:00:00', 'not.a.key': 'x' }, catalogue);
  assert.deepEqual(clean, {});
  assert.equal(rejected.length, 2);
  assert.match(rejected[0].reason, /reported by the device/i);
  assert.match(rejected[1].reason, /catalogue/i);
});

test('a caller that knows the parameter map can name the sections', () => {
  const catalogue = buildCatalogue(
    { P30: 'pool.ntp.org', P67: 'C0:74:AD:39:07:06' },
    { groupFor: (key) => (key === 'P30' ? 'time' : 'identity'), groupLabels: { time: 'Time and date', identity: 'Identity and status' } },
  );
  assert.deepEqual(catalogue.groups.map((group) => group.label), ['Identity and status', 'Time and date']);
});

test('a switch is normalised to the 0/1 the devices store', () => {
  const catalogue = buildCatalogue(FLAT);
  const { clean } = validateChanges({ 'wui.config.BluetoothFuncEnable': 'off' }, catalogue);
  assert.deepEqual(clean, { 'wui.config.BluetoothFuncEnable': '0' });
});
