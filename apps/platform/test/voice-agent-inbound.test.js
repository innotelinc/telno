/**
 * A voice agent that owns a number has to be reachable on it.
 *
 * A persona bought or generated with a DID usually has no extension behind it:
 * the agent is the line. The registry used to be built from DIDs an extension
 * owns, so the carrier's INVITE arrived at `registry,<did>,1` with nothing to
 * run and the call failed in under a second — measured 2026-12-10 on
 * +14138808180, where the active Reception agent never got the call. The
 * agent's DID must enter Dograh's Stasis app instead, while a number that
 * still has a line keeps ringing it and recording per policy.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-voice-agent-inbound-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.DOGRAH_STASIS_APP = 'dograh_test';

const { db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { agentByDigits, answeringAgentsByNumber } = await import('../src/lib/agent-numbers.js');

// The agent-only number: active persona, no extension.
const agentNumber = newId('num_');
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [agentNumber, '+14138808180', 'active']);
db_.run(
  'INSERT INTO voice_agents (id, name, number_id, status, record_inbound) VALUES (?, ?, ?, ?, 1)',
  [newId('vag_'), 'Reception', agentNumber, 'active']
);

// A number that still has a line: the agent's recording policy applies, but
// the desk ring is still what answers it.
const lineNumber = newId('num_');
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [lineNumber, '+14132951200', 'active']);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail) VALUES (?, ?, ?, ?, 1, 1)',
  [newId('ext_'), '101', 'Reception desk', lineNumber]
);
db_.run(
  'INSERT INTO voice_agents (id, name, number_id, status, record_inbound) VALUES (?, ?, ?, ?, 1)',
  [newId('vag_'), 'Desk recorder', lineNumber, 'active']
);

// A line whose voice agent also covers what the desk misses: the ring stays,
// and only an unanswered call reaches Stasis.
const coverNumber = newId('num_');
db_.run('INSERT INTO numbers (id, e164, status) VALUES (?, ?, ?)', [coverNumber, '+14135550123', 'active']);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, number_id, enabled, voicemail) VALUES (?, ?, ?, ?, 1, 1)',
  [newId('ext_'), '102', 'Night desk', coverNumber]
);
db_.run(
  'INSERT INTO voice_agents (id, name, number_id, status, record_inbound, answer_unanswered) VALUES (?, ?, ?, ?, 1, 1)',
  [newId('vag_'), 'Night desk agent', coverNumber, 'active']
);

db_.run(
  'INSERT INTO trunks (id, name, provider, host, username, secret, enabled) VALUES (?, ?, ?, ?, ?, ?, 1)',
  [newId('trk_'), 'voipms', 'voipms', 'newyork1.voip.ms', 'account', 'test-secret']
);

const dialplan = () => generateConfigs()['extensions.conf'];

/** One extension's block inside [registry]. */
function didBlock(digits) {
  const lines = dialplan().split('\n');
  const start = lines.indexOf('[registry]');
  assert.ok(start >= 0, '[registry] exists');
  const body = [];
  for (let i = start + 1; i < lines.length && !lines[i].startsWith('['); i += 1) body.push(lines[i]);
  const block = body.join('\n').split(`exten => ${digits},1,`)[1];
  assert.ok(block, `[registry] has a route for ${digits}`);
  return block.split('exten =>')[0];
}

test('an agent-only DID enters the Stasis app instead of failing as an invalid extension', () => {
  const block = didBlock('14138808180');
  assert.ok(block.includes('NoOp(Voice agent Reception'), block);
  assert.ok(block.includes('Stasis(dograh_test)'), block);
  assert.ok(!block.includes('Goto(internal'), 'the agent, not a desk ring, answers');
});

test('an answering voice agent that asks to record starts MixMonitor before Stasis', () => {
  const block = didBlock('14138808180');
  const mix = block.indexOf('MixMonitor(/data/recordings/');
  const stasis = block.indexOf('Stasis(dograh_test)');
  assert.ok(mix >= 0, 'the dialplan starts a recording');
  assert.ok(mix < stasis, 'recording starts before the channel goes to Stasis');
});

test('a number that still has a line rings it rather than the agent', () => {
  const block = didBlock('14132951200');
  assert.ok(block.includes('Goto(internal,101'), block);
  assert.ok(!block.includes('Stasis('), 'an agent attached to a line does not take the call over');
  assert.ok(block.includes('MixMonitor('), 'the line still records per the agent policy');
});

test('an agent asked to cover missed calls gets the ring first, then the call', () => {
  const block = didBlock('14135550123');
  assert.ok(block.includes('Goto(internal,102'), 'the desk still rings first');
  assert.ok(block.includes('Set(__TELNO_AGENT_FALLBACK=dograh_test)'), block);
  const plan = dialplan();
  assert.ok(plan.includes('[telno-agent-fallback]'), 'the hand-over context exists');
  assert.ok(plan.includes('Stasis(${TELNO_AGENT_FALLBACK})'), 'it hands the channel to the app named for the call');
  // Inside [internal], the hand-over is guarded on the dial having failed.
  assert.ok(plan.includes('Goto(telno-agent-fallback,s,1)'), plan);
});

test('the call history names an agent that takes the call after the ring', () => {
  const hit = agentByDigits(answeringAgentsByNumber(), '+14135550123');
  assert.equal(hit?.name, 'Night desk agent');
  assert.equal(hit?.afterRing, true);
});

test('the short national form reaches the same entry', () => {
  assert.ok(dialplan().includes('exten => 4138808180,1,Goto(14138808180,1)'));
});

// The console and the call history read the same rule the dialplan was built
// from, so "who answers this number" has one answer everywhere.
test('the answering rule matches the dialplan, under either spelling', () => {
  const map = answeringAgentsByNumber();
  assert.equal(agentByDigits(map, '14138808180')?.name, 'Reception');
  assert.equal(agentByDigits(map, '+14138808180')?.name, 'Reception');
  assert.equal(agentByDigits(map, '4138808180')?.name, 'Reception');
  assert.equal(agentByDigits(map, '+14132951200'), null, 'a desk line answers its own calls');
});
