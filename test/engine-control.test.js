import test from 'node:test';
import assert from 'node:assert/strict';
import { powerDecision } from '../src/telephony/engine.js';

const container = (over = {}) => ({ name: 'telno-engine', exists: true, running: true, status: 'running', ...over });

test('an unknown action is refused before anything else', () => {
  const decision = powerDecision('install', { docker: false });
  assert.equal(decision.ok, false);
  assert.match(decision.error, /Unknown engine action/);
});

test('without a Docker endpoint the answer names the endpoint, not the action', () => {
  const decision = powerDecision('restart', { docker: false, endpoint: '/var/run/docker.sock', container: container() });
  assert.equal(decision.ok, false);
  assert.equal(decision.needsDocker, true);
  assert.match(decision.error, /\/var\/run\/docker\.sock/);
  assert.match(decision.error, /restart/);
});

test('a missing container is refused with the sentence for that action', () => {
  assert.match(powerDecision('stop', { container: container({ exists: false, running: false }) }).error, /nothing to stop/);
  assert.match(powerDecision('restart', { container: container({ exists: false, running: false }) }).error, /nothing to restart/);
  assert.match(powerDecision('start', { container: null }).error, /Run docker compose up -d/);
});

test('start on a running engine is a reported no-op, not an error', () => {
  const decision = powerDecision('start', { container: container() });
  assert.equal(decision.ok, true);
  assert.equal(decision.alreadyRunning, true);
});

test('stop on a stopped engine is a reported no-op, not an error', () => {
  const decision = powerDecision('stop', { container: container({ running: false, status: 'exited' }) });
  assert.equal(decision.ok, true);
  assert.equal(decision.alreadyStopped, true);
});

test('restart on a stopped engine is refused', () => {
  const decision = powerDecision('restart', { container: container({ running: false, status: 'exited' }) });
  assert.equal(decision.ok, false);
  assert.match(decision.error, /Start it instead/);
});

test('the actions that have work to do are allowed through', () => {
  assert.equal(powerDecision('stop', { container: container() }).ok, true);
  assert.equal(powerDecision('restart', { container: container() }).ok, true);
  assert.equal(powerDecision('start', { container: container({ running: false, status: 'exited' }) }).ok, true);
});
