/**
 * What a card says about the estate link, rendered.
 *
 * The status JSON is tested next door; this is the HTML an operator actually sees.
 * It matters because the three ways a console can find its row are three different
 * sentences on the card, and only one of them is a warning: a row found by address
 * means the inventory is stale, while a row keyed on the phone's Wi-Fi MAC is the
 * interface it is using.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { estateLine, terminalCard } from '../web/app.js';

const product = (estate) => ({
  key: 't54w',
  label: 'T54W',
  product: 'Telno T54W2026',
  describes: 'Desk phone',
  url: 'http://127.0.0.1:8787',
  up: true,
  deviceReachable: true,
  model: 'T54W',
  mac: '80:5E:0C:9D:6C:8D',
  ip: '192.168.1.10',
  detail: '1 of 1 lines registered',
  provision: null,
  ms: 24,
  estate,
});

test('a row keyed on the phone’s Wi-Fi MAC is a normal link, with the note shown', () => {
  const note = "Matched on this unit's Wi-Fi interface MAC (80:5E:0C:37:0B:51); the console reads 80:5E:0C:9D:6C:8D as its hardware MAC.";
  const link = { state: 'linked', extension: '101', status: 'online', via: 'interface', note };

  const line = estateLine(product(link));
  assert.equal(line.tone, 'ok', 'the interface in use is not an inventory fault');
  assert.equal(line.text, 'ext 101');
  assert.equal(line.note, note);

  const html = terminalCard(product(link));
  assert.match(html, /class="pill ok">ext 101</, 'the estate link is drawn as normal');
  assert.ok(html.includes('Wi-Fi interface MAC'), 'the note is on the card');
});

test('a row found only by address is a warning, and says which MAC moved', () => {
  const note = 'Matched by address: the estate row at 192.168.1.10 carries MAC 80:5E:0C:37:0B:51, but the device reports 80:5E:0C:9D:6C:8D.';
  const link = { state: 'linked', extension: '101', status: 'online', via: 'address', note };

  assert.equal(estateLine(product(link)).tone, 'warn');

  const html = terminalCard(product(link));
  assert.match(html, /class="pill warn">ext 101</, 'a stale inventory row is drawn as a warning');
  assert.ok(html.includes('Matched by address'), 'the card says what is wrong');
});

test('the estate note is escaped, not injected into the card', () => {
  const html = terminalCard(product({ state: 'linked', extension: '101', status: 'online', via: 'address', note: '<script>alert(1)</script>' }));
  assert.ok(!html.includes('<script>'));
  assert.match(html, /&lt;script&gt;/);
});

test('no row, unread MAC and an unreachable estate still read differently', () => {
  assert.equal(estateLine(product({ state: 'missing' })).tone, 'warn');
  assert.equal(estateLine(product({ state: 'unknown' })).text, 'device MAC not read');
  assert.equal(estateLine(product({ state: 'unavailable' })).text, 'estate unavailable');
  assert.equal(estateLine(product({ state: 'unlinked' })).text, 'estate not linked');
});
