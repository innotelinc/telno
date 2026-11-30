/**
 * Start and stop are only meaningful against a container the console can see, so
 * the refusals are the interesting half: no Docker endpoint, no container yet,
 * and a container already in the state the button asks for. Each answer has to
 * carry a sentence, because the button has nowhere else to put it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { powerDecision } from '../server/engine-power.js';

test('no Docker endpoint refuses both start and stop, and says where it looked', () => {
  const start = powerDecision('start', { docker: false, dockerLabel: 'tcp://proxy:2375' });
  assert.equal(start.ok, false);
  assert.equal(start.needsDocker, true);
  assert.match(start.error, /tcp:\/\/proxy:2375/);
  assert.match(start.error, /start/);

  const stop = powerDecision('stop', { docker: false, dockerLabel: 'tcp://proxy:2375' });
  assert.equal(stop.ok, false);
  assert.equal(stop.needsDocker, true);
  assert.match(stop.error, /stop/);
});

test('nothing installed yet: start says install first, stop says what stop means', () => {
  const start = powerDecision('start', { container: null });
  assert.equal(start.ok, false);
  assert.match(start.error, /Install a version first/);

  const stop = powerDecision('stop', { container: null });
  assert.equal(stop.ok, false);
  assert.match(stop.error, /nothing to stop/);
});

test('a running container is not started twice', () => {
  const decision = powerDecision('start', { container: { State: 'running' } });
  assert.equal(decision.ok, true);
  assert.equal(decision.alreadyRunning, true);
});

test('a stopped container is not stopped twice', () => {
  const decision = powerDecision('stop', { container: { State: 'exited' } });
  assert.equal(decision.ok, true);
  assert.equal(decision.alreadyStopped, true);
});

test('the two transitions that should act are allowed through', () => {
  assert.deepEqual(powerDecision('start', { container: { State: 'exited' } }), { ok: true });
  assert.deepEqual(powerDecision('stop', { container: { State: 'running' } }), { ok: true });
});
