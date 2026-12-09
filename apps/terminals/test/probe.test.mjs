/**
 * Telling a device's provisioning fetch apart from the estate's own health probe.
 *
 * Both consoles keep the last real fetch as evidence, so a probe that looks like a
 * device is not cosmetic: on i3 it overwrote the DP750 base's real fetch within a
 * minute, and the T54W probe sends a Yealink user agent, so product sniffing alone
 * cannot separate them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { isProbeFetch } from '../shared/provisioning/fetch.mjs';

const request = (headers = {}) => ({ headers });

test('a probe that names itself is never the device fetch', () => {
  assert.equal(isProbeFetch(request({ 'x-telno-probe': 'health' })), true);
  // Even when it also presents a handset user agent, as the T54W health leg does.
  assert.equal(isProbeFetch(request({ 'x-telno-probe': 'health', 'user-agent': 'Yealink SIP-T54W 96.86.0.85' })), true);
  // Presence is the statement; an empty marker is still a marker.
  assert.equal(isProbeFetch(request({ 'x-telno-probe': '' })), true);
});

test('a generic HTTP client is a probe', () => {
  for (const agent of ['curl/8.18.0', 'Wget/1.21.3', 'node', 'undici', 'python-requests/2.31.0',
    'Go-http-client/1.1', 'axios/1.6.0', 'PowerShell/7.4', 'Java/17', 'PostmanRuntime/7.36.0']) {
    assert.equal(isProbeFetch(request({ 'user-agent': agent })), true, `${agent} is not a device`);
  }
});

test('a base or handset identifies its product, so it is recorded', () => {
  assert.equal(isProbeFetch(request({ 'user-agent': 'Grandstream Model HW DP750 SW 1.0.21.33 DevId c074ad390706' })), false);
  assert.equal(isProbeFetch(request({ 'user-agent': 'Yealink SIP-T54W 96.86.0.85' })), false);
  assert.equal(isProbeFetch(request({ 'user-agent': 'Grandstream Model HW HT802 SW 1.0.21.33' })), false);
});

test('a request with no user agent is recorded rather than lost', () => {
  // The default must favour keeping evidence: a device that omits its agent is
  // still a device, and a missed fetch cannot be recovered from memory.
  assert.equal(isProbeFetch(request()), false);
  assert.equal(isProbeFetch(request({ 'user-agent': '' })), false);
  assert.equal(isProbeFetch(undefined), false);
});
