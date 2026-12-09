/**
 * How long a console has been the way it is, and whether it keeps changing.
 *
 * The clock is fixed and moved by hand, so "for how long" is a fact about the code
 * rather than about how fast the test machine happened to run.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createHistory, FLAP_WINDOW_MS } from '../server/history.mjs';

const probe = (overrides = {}) => ({
  key: 'dp750',
  label: 'DP750',
  up: true,
  deviceReachable: true,
  ...overrides,
});

function clockAt(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
      return now;
    },
    at: () => now,
  };
}

test('the first sample starts the clock', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  const result = history.record(probe());

  assert.equal(result.since, clock.at());
  assert.equal(result.changes, 0);
  assert.equal(result.flapping, false);
});

test('a state that has not changed keeps its original clock', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe());
  const started = clock.at();

  clock.advance(60_000);
  const later = history.record(probe());

  assert.equal(later.since, started, 'six healthy samples are still one stretch of uptime');
  assert.equal(later.changes, 0);
});

test('a device that drops moves the clock and counts as a change', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe());

  clock.advance(30_000);
  const dropped = history.record(probe({ deviceReachable: false }));

  assert.equal(dropped.since, clock.at());
  assert.equal(dropped.changes, 1);
  assert.equal(dropped.flapping, false, 'one change is a drop, not a flap');
});

test('two changes inside the window are reported as flapping', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe());

  clock.advance(20_000);
  history.record(probe({ deviceReachable: false }));
  clock.advance(20_000);
  const recovered = history.record(probe());

  assert.equal(recovered.changes, 2);
  assert.equal(recovered.flapping, true);
  assert.equal(recovered.up, true);
  assert.equal(recovered.deviceReachable, true);
});

test('a console that flapped a while ago stops being called flapping', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe());
  clock.advance(10_000);
  history.record(probe({ deviceReachable: false }));
  clock.advance(10_000);
  history.record(probe());

  clock.advance(FLAP_WINDOW_MS + 1);
  const settled = history.record(probe());

  assert.equal(settled.changes, 0, 'changes older than the window are forgotten');
  assert.equal(settled.flapping, false);
});

test('a console going down changes the state even if its device did not', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe());

  clock.advance(5_000);
  const down = history.record(probe({ up: false, deviceReachable: false }));

  assert.equal(down.changes, 1);
  assert.equal(down.since, clock.at());
});

test('each console keeps its own clock', () => {
  const clock = clockAt();
  const history = createHistory({ now: clock.now });
  history.record(probe({ key: 't54w' }));

  clock.advance(5_000);
  const other = history.record(probe({ key: 'ht802' }));

  assert.equal(other.since, clock.at(), 'a console first seen now starts now');
  assert.equal(other.changes, 0);
});
