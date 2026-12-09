/**
 * The one-click demo agent has to be the lawful configuration it claims.
 *
 * The button exists so the demo's cases can be opened and synced rather than
 * only read. That makes its defaults a promise: a draft that records, in an
 * all-party state, where a refusal still ends the call. If somebody changes the
 * defaults to something that stops the call being recorded, or to an override,
 * the demo has quietly become advice nobody chose.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-demo-agent-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const { getDb } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewAgentRoutes } = await import('../src/routes/interview-agents.js');
const Fastify = (await import('fastify')).default;

getDb();

async function instance() {
  const app = Fastify();
  app.decorate('requireRole', () => async () => {});
  app.decorate('authenticateAny', async (request) => {
    request.account = { email: 'operator@example.com' };
    return { account: request.account };
  });
  app.setErrorHandler(errorHandler);
  await app.register(interviewAgentRoutes);
  return app;
}

test('the demo agent is a draft that records and ends the call on a refusal', async (t) => {
  const app = await instance();
  t.after(() => app.close());

  const created = await app.inject({ method: 'POST', url: '/interviews/agents/demo', payload: {} });
  assert.equal(created.statusCode, 201);
  const { agent, created: isNew } = created.json();
  assert.equal(isNew, true);
  assert.equal(agent.name, 'Demo — recording and consent');
  assert.equal(agent.status, 'draft', 'nothing answers calls until an operator syncs and activates it');
  assert.equal(agent.recording.enabled, true);
  assert.equal(agent.recording.active, true);
  assert.equal(agent.recording.state, 'CA');
  assert.equal(agent.recording.requiresConsent, true);
  assert.equal(agent.recording.declineAction, 'end', 'the demo must not create an override on its own');
  assert.equal(agent.recording.override, false);
  assert.equal(agent.numberId, null);
  // A brief short enough to fail the ordinary create route would produce an
  // interviewer with nothing to say.
  assert.ok(agent.brief.length > 20);

  // Pressing it twice is not an error and does not create a second agent.
  const again = await app.inject({ method: 'POST', url: '/interviews/agents/demo', payload: {} });
  assert.equal(again.statusCode, 200);
  assert.equal(again.json().created, false);
  assert.equal(again.json().agent.id, agent.id);

  const list = await app.inject({ method: 'GET', url: '/interviews/agents' });
  assert.equal(list.json().items.filter((item) => item.name.startsWith('Demo —')).length, 1);
});
