/**
 * The five engine states, including the two that cannot be produced by hand:
 * both engines up, and a console that cannot see Docker at all.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyEngine } from '../server/engine-state.js';

const relay = (running, status = 'Up 2 minutes') => ({ role: 'relay', running, status });
const node = (running, status = 'Up 2 minutes') => ({ role: 'node', running, status });
const asterisk = (running, status = 'Up 10 minutes') => ({ running, status });

test('Asterisk alone is Asterisk', () => {
  const state = classifyEngine({ asterisk: asterisk(true), cantus: [relay(false, 'Exited (0)')] });
  assert.equal(state.state, 'asterisk');
  assert.equal(state.kind, 'asterisk');
  assert.equal(state.label, 'Asterisk');
});

test('the Cantus relay alone is Cantus', () => {
  const state = classifyEngine({ requested: 'cantus', asterisk: null, cantus: [relay(true), node(true)] });
  assert.equal(state.state, 'cantus');
  assert.equal(state.kind, 'cantus');
  assert.match(state.detail, /Relay .*node /);
});

test('both engines up is its own state, not "nothing running"', () => {
  const state = classifyEngine({ asterisk: asterisk(true), cantus: [relay(true), node(true)] });
  assert.equal(state.state, 'both');
  assert.equal(state.kind, null);
  assert.equal(state.label, 'Asterisk and Cantus both running');
  assert.notEqual(state.label, 'No engine running');
  assert.match(state.detail, /split voice plane/);
});

test('nothing up says nothing is running, and why', () => {
  const state = classifyEngine({ asterisk: null, cantus: [relay(false, 'Exited (1)')] });
  assert.equal(state.state, 'none');
  assert.equal(state.label, 'No engine running');
  assert.match(state.detail, /No Asterisk container exists/);
});

test('a stopped Asterisk plus no relay is still "none", with the status named', () => {
  const state = classifyEngine({ asterisk: asterisk(false, 'Exited (0) 3 hours ago'), cantus: [] });
  assert.equal(state.state, 'none');
  assert.match(state.detail, /Exited \(0\) 3 hours ago/);
});

test('no Docker endpoint is unknown, never "nothing running"', () => {
  const state = classifyEngine({ docker: false, dockerLabel: '/var/run/docker.sock' });
  assert.equal(state.state, 'unknown');
  assert.equal(state.label, 'Engine unknown');
  assert.notEqual(state.label, 'No engine running');
  assert.match(state.detail, /No Docker endpoint at \/var\/run\/docker\.sock/);
});

test('a probe that threw is unknown and carries the error', () => {
  const state = classifyEngine({ error: 'connect EACCES /var/run/docker.sock' });
  assert.equal(state.state, 'unknown');
  assert.match(state.detail, /EACCES/);
});

test('the requested engine is always reported alongside', () => {
  const state = classifyEngine({ requested: 'cantus', asterisk: asterisk(true), cantus: [] });
  assert.equal(state.state, 'asterisk');
  assert.equal(state.requested, 'cantus');
});
