/**
 * The pure shaping functions behind the console's screens.
 *
 * These decide what an operator is told about a handset, so the interesting cases
 * are the ones the phone actually produces: a status code that is not a boolean,
 * `top`-style memory text, and its own clock format.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { device, lines, memory, parsePhoneTime, uptime, usedLines } from '../server/view.mjs';

const line = (overrides = {}) => ({
  id: '1',
  label: 'Front desk',
  displayName: 'Front desk',
  userName: '1001',
  sipServer: '192.168.1.30',
  status: '2',
  type: 'sip',
  ...overrides,
});

test('uptime reads as days and hours, then hours, then minutes', () => {
  assert.equal(uptime(712167).label, '8d 5h');
  assert.equal(uptime(7200).label, '2h 0m');
  assert.equal(uptime(90).label, '1m');
});

test('a nonsense uptime is unknown rather than zero', () => {
  assert.equal(uptime(undefined).label, 'unknown');
  assert.equal(uptime(-5).label, 'unknown');
  assert.equal(uptime('soon').label, 'unknown');
});

test('memory is parsed from the phone\'s top-style text', () => {
  const parsed = memory('Mem: 20480K used, 40960K free\nCPU: 2.0% usr 1.0% sys 0.0% nic 97.0% idle');
  assert.equal(parsed.usedK, 20480);
  assert.equal(parsed.freeK, 40960);
  assert.equal(parsed.usedMb, 20);
  assert.equal(parsed.idlePct, 97);
});

test('memory strips terminal colour codes before parsing', () => {
  const parsed = memory('\u001b[32mMem: 1024K used, 2048K free\u001b[0m');
  assert.equal(parsed.usedK, 1024);
});

test('unparseable memory is null, not a confident zero', () => {
  const parsed = memory('something else entirely');
  assert.equal(parsed.usedK, null);
  assert.equal(parsed.usedMb, null);
  assert.equal(parsed.idlePct, null);
});

test('the phone clock is read in its own format', () => {
  const parsed = parsePhoneTime('2026.10.27_18.13.16');
  assert.ok(parsed instanceof Date);
  assert.equal(parsed.getFullYear(), 2026);
  assert.equal(parsed.getMonth(), 9); // October, zero-based
  assert.equal(parsed.getDate(), 27);
  assert.equal(parsed.getHours(), 18);
});

test('a time in any other shape is refused rather than guessed', () => {
  assert.equal(parsePhoneTime('yesterday'), null);
  assert.equal(parsePhoneTime(''), null);
  assert.equal(parsePhoneTime(null), null);
});

test('a registered line is registered', () => {
  const [only] = lines({ 'account.info': [line()] });
  assert.equal(only.registered, true);
  assert.equal(only.statusKey, 'registered');
  assert.equal(only.used, true);
});

test('a failed registration is not reported as success', () => {
  const [only] = lines({ 'account.info': [line({ status: '3' })] });
  assert.equal(only.registered, false);
  assert.equal(only.failed, true);
  assert.equal(only.statusLabel, 'Register failed');
});

test('the codes the vendor maps to "registering" are not treated as registered', () => {
  // 4, 7..10 mean "registering" in the vendor bundle; reading any non-zero code as
  // success would label an unfinished registration as working.
  for (const status of ['4', '7', '8', '9', '10', '-1']) {
    const [only] = lines({ 'account.info': [line({ status })] });
    assert.equal(only.registered, false, `status ${status}`);
    assert.equal(only.statusKey, 'registering', `status ${status}`);
  }
  // 5 and 11 are the vendor's aliases for registered.
  for (const status of ['5', '11']) {
    const [only] = lines({ 'account.info': [line({ status })] });
    assert.equal(only.registered, true, `status ${status}`);
  }
});

test('an empty account slot is empty, not a failed line', () => {
  const [slot] = lines({ 'account.info': [line({ userName: '', sipServer: '', label: '', displayName: '', status: '0' })] });
  assert.equal(slot.used, false);
  assert.equal(slot.failed, false);
  assert.equal(slot.registered, false);
});

test('only configured slots reach the operator', () => {
  const all = lines({
    'account.info': [
      line({ id: '1' }),
      line({ id: '2', userName: '', sipServer: '', label: '', displayName: '', status: '0' }),
      line({ id: '3', userName: '1003' }),
    ],
  });
  assert.equal(all.length, 3, 'the handset always reports every slot');
  assert.deepEqual(usedLines(all).map((l) => l.id), ['1', '3']);
});

test('a phone reports every MAC its two interfaces were given', () => {
  const seen = device({
    'network.common.mac': '80:5E:0C:9D:6C:8D',
    'network.common.wifimac': '80:5E:0C:37:0B:51',
  });
  assert.equal(seen.mac, '80:5E:0C:9D:6C:8D');
  assert.equal(seen.wifiMac, '80:5E:0C:37:0B:51');
  // Bare hex, because that is how the estate compares a MAC to its row.
  assert.deepEqual(seen.macs, ['805E0C9D6C8D', '805E0C370B51']);
});

test('a single-interface unit reports one MAC, with no duplicates or rubbish', () => {
  const wired = device({ 'network.common.mac': 'C0:74:AD:3E:D8:20', 'network.common.wifimac': 'N/A' });
  assert.deepEqual(wired.macs, ['C074AD3ED820']);

  const same = device({ 'network.common.mac': 'C0:74:AD:3E:D8:20', 'wui.device.mac': 'C074AD3ED820' });
  assert.deepEqual(same.macs, ['C074AD3ED820'], 'the same interface named twice is still one MAC');
});

test('a missing account block yields no lines instead of throwing', () => {
  assert.deepEqual(lines({}), []);
  assert.deepEqual(lines(null), []);
});
