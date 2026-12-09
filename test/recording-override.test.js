/**
 * The recording override is the one setting that changes what a refusal does.
 *
 * Two things have to be true and are easy to lose: the notice is still asked
 * (an override changes the answer's effect, not whether the caller was told),
 * and only the call-history administrators may turn it on. Both are asserted
 * here rather than left to the copy on the page.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-recording-override-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { buildInterviewDefinition } = await import('../src/lib/dograh.js');
const { buildDisclaimer } = await import('../src/lib/recording-consent.js');
const {
  recordingOverrideAll,
  recordingOverrideFor,
  recordingOverrideView,
  setRecordingOverrideAll,
  withRecordingOverride,
} = await import('../src/lib/recording-override.js');
const { getDb } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewsRoutes } = await import('../src/routes/interviews.js');
const Fastify = (await import('fastify')).default;

getDb();

const AGENT = {
  role: 'SQL Data Engineer',
  brief: 'Ask about query plans and indexes.',
  recordCalls: true,
  consentState: 'CA',
  declineAction: 'end',
};

const gateOf = (definition) =>
  definition.edges.some((edge) => edge.source === 'start' && edge.target === 'end');

const startOf = (definition) => definition.nodes.find((node) => node.id === 'start');

test('an override removes the gate and keeps the notice as a question', () => {
  const overridden = buildInterviewDefinition({ ...AGENT, declineAction: 'override' });
  assert.equal(gateOf(overridden), false, 'a no no longer ends the call');
  // The notice is still the question the caller answers.
  assert.ok(startOf(overridden).data.greeting.startsWith(buildDisclaimer('CA')));
  assert.match(startOf(overridden).data.greeting, /Do you agree to this call being recorded\?/);
  // And the interviewer is told to say the recording continues.
  assert.match(startOf(overridden).data.prompt, /still being recorded/i);
  assert.match(
    overridden.nodes.find((node) => node.id === 'interview').data.prompt,
    /still being recorded/i
  );
});

test('the default still ends the call, so the two differ by the one setting', () => {
  const gated = buildInterviewDefinition(AGENT);
  assert.equal(gateOf(gated), true);
  assert.doesNotMatch(startOf(gated).data.prompt, /still being recorded/i);
});

test('an agent with recording off is never switched into recording by the override', () => {
  const definition = buildInterviewDefinition({
    ...AGENT,
    recordCalls: false,
    declineAction: 'override',
  });
  assert.equal(gateOf(definition), false);
  // It still opens with the welcome, but says nothing about recording: there is
  // no notice to override because nothing is being recorded.
  assert.ok(startOf(definition).data.greeting.length > 0);
  assert.doesNotMatch(startOf(definition).data.greeting, /record/i);
});

test('the override a sync stores is the one the definition acts on', () => {
  const clean = recordingOverrideFor({ ...AGENT, declineAction: 'end' });
  assert.equal(clean.applied, false);

  const own = recordingOverrideFor({ ...AGENT, declineAction: 'override' });
  assert.deepEqual(own, { applied: true, scope: 'agent', actor: '', at: '' });

  // A one-party state has no gate to remove, so nothing is overridden even
  // though the agent is recorded.
  assert.equal(recordingOverrideFor({ ...AGENT, consentState: 'TX' }).applied, false);

  // Recording off stays off: the override changes an answer's effect, never
  // whether there is audio at all.
  assert.equal(
    recordingOverrideFor({ ...AGENT, recordCalls: false, declineAction: 'override' }).applied,
    false
  );

  setRecordingOverrideAll(true, 'admin@innotel.us');
  try {
    const all = recordingOverrideFor({ ...AGENT, declineAction: 'end' });
    assert.equal(all.applied, true);
    assert.equal(all.scope, 'all');
    assert.equal(all.actor, 'admin@innotel.us');
    assert.ok(all.at);
  } finally {
    setRecordingOverrideAll(false, 'admin@innotel.us');
  }
});

test('the platform switch is off until an administrator sets it', () => {
  assert.equal(recordingOverrideAll(), false);
  assert.equal(recordingOverrideView().enabled, false);

  setRecordingOverrideAll(true, 'admin@innotel.us');
  assert.equal(recordingOverrideAll(), true);
  assert.equal(recordingOverrideView().actor, 'admin@innotel.us');

  // Folding the switch in is what a sync sees; the agent itself is unchanged.
  const agent = withRecordingOverride(AGENT);
  assert.equal(agent.overrideAll, true);
  assert.equal(gateOf(buildInterviewDefinition(agent)), false);

  setRecordingOverrideAll(false, 'admin@innotel.us');
  assert.equal(gateOf(buildInterviewDefinition(withRecordingOverride(AGENT))), true);
});

async function instanceFor(email) {
  const instance = Fastify();
  instance.decorate('requireRole', () => async () => {});
  // The real decorator attaches the account to the request; a route reads it
  // from there, so the stub has to do the same.
  instance.decorate('authenticateAny', async (request) => {
    request.account = { email };
    return { account: request.account };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(interviewsRoutes);
  return instance;
}

test('an ordinary operator cannot move the platform switch', async (t) => {
  const instance = await instanceFor('operator@example.com');
  t.after(() => instance.close());
  const response = await instance.inject({
    method: 'POST',
    url: '/interviews/recording-override',
    payload: { enabled: true },
  });
  assert.equal(response.statusCode, 403);
  assert.equal(response.json().error.code, 'override_forbidden');
  assert.equal(recordingOverrideAll(), false, 'a refused request changes nothing');
});

test('an administrator can move it', async (t) => {
  const instance = await instanceFor('darnelhunter@gmail.com');
  t.after(() => instance.close());
  const response = await instance.inject({
    method: 'POST',
    url: '/interviews/recording-override',
    payload: { enabled: true },
  });
  assert.equal(response.statusCode, 200);
  assert.equal(response.json().override.enabled, true);

  await instance.inject({
    method: 'POST',
    url: '/interviews/recording-override',
    payload: { enabled: false },
  });
  assert.equal(recordingOverrideAll(), false);
});
