/**
 * An interview agent is a brief, a DID and a workflow in Dograh — and all three
 * have to line up before a call works.
 *
 * This drives the real routes against a local Dograh stand-in: save the
 * connection, create the agent, sync it (workflow + publish + phone number),
 * prove it with the test endpoint, activate it, and confirm the generated
 * dialplan hands its DID to the Stasis app Dograh named.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-interview-agents-'));
process.env.SESSION_SECRET = 'test-only-session-secret';

const Fastify = (await import('fastify')).default;
const { db_, newId } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { default: interviewAgentRoutes } = await import('../src/routes/interview-agents.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { buildInterviewDefinition, interviewPrompt } = await import('../src/lib/dograh.js');
const { ami } = await import('../src/telephony/ami.js');

const DID = '+14155550123';
const DIGITS = '14155550123';
const calls = [];
let phoneRegistered = false;

/** A tiny Dograh: only the endpoints this integration actually calls. */
const dograh = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => {
    body += chunk;
  });
  request.on('end', () => {
    const path = request.url.split('?')[0];
    calls.push({ method: request.method, path, body });
    const json = (status, payload) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(payload));
    };

    if (request.method === 'GET' && path === '/api/v1/health') {
      return json(200, { status: 'ok' });
    }
    if (request.method === 'POST' && path === '/api/v1/workflow/create/definition') {
      return json(200, { id: 41, workflow_uuid: 'wf-uuid-41', status: 'draft' });
    }
    if (request.method === 'PUT' && path === '/api/v1/workflow/41') {
      return json(200, { id: 41, workflow_uuid: 'wf-uuid-41' });
    }
    if (request.method === 'POST' && path === '/api/v1/workflow/41/publish') {
      return json(200, { status: 'published' });
    }
    if (request.method === 'GET' && path === '/api/v1/workflow/fetch/41') {
      return json(200, { id: 41, name: 'Senior SQL interviewer', status: 'published' });
    }
    if (request.method === 'GET' && path === '/api/v1/workflow/41/runs') {
      // The shape a real run comes back in: length lives under `cost_info`, and
      // how the call ended lives under `gathered_context`. A run that dies on
      // its first turn is still `is_completed`, which is why the status matters.
      return json(200, {
        runs: [
          {
            id: 501,
            workflow_id: 41,
            created_at: new Date().toISOString(),
            mode: 'ari',
            call_type: 'inbound',
            name: 'Test run',
            is_completed: true,
            transcript_url: 'http://minio/private/transcript.json',
            transcript_public_url: 'http://minio/public/transcript.json',
            recording_public_url: 'http://minio/public/call.wav',
            cost_info: { dograh_token_usage: 812, call_duration_seconds: 92 },
            gathered_context: { call_status: 'completed', call_disposition: 'user_hangup' },
          },
          {
            id: 500,
            workflow_id: 41,
            created_at: new Date(Date.now() - 60_000).toISOString(),
            mode: 'ari',
            call_type: 'inbound',
            name: 'ARI Inbound',
            is_completed: true,
            cost_info: { dograh_token_usage: 0, call_duration_seconds: 0 },
            gathered_context: {
              call_status: 'error',
              call_disposition: 'error',
              error: 'Invalid model configuration; review fields: llm',
            },
          },
        ],
        total_count: 1,
        page: 1,
        limit: 10,
        total_pages: 1,
      });
    }
    if (request.method === 'GET' && path === '/api/v1/organizations/telephony-configs') {
      return json(200, {
        configurations: [{ id: 7, name: 'Asterisk ARI', provider: 'ari', phone_number_count: 0 }],
      });
    }
    if (request.method === 'GET' && path === '/api/v1/organizations/telephony-configs/7') {
      return json(200, {
        id: 7,
        name: 'Asterisk ARI',
        provider: 'ari',
        credentials: { stasis_app_name: 'dograh_test' },
      });
    }
    if (request.method === 'GET' && path === '/api/v1/organizations/telephony-configs/7/phone-numbers') {
      return json(200, {
        phone_numbers: [{ id: 91, address: DIGITS, inbound_workflow_id: 41, is_active: true }],
      });
    }
    if (request.method === 'POST' && path === '/api/v1/organizations/telephony-configs/7/phone-numbers') {
      if (phoneRegistered) return json(409, { detail: 'A phone number with this address already exists' });
      phoneRegistered = true;
      return json(201, { id: 91, address: DIGITS, inbound_workflow_id: 41, is_active: true });
    }
    if (request.method === 'PUT' && path === '/api/v1/organizations/telephony-configs/7/phone-numbers/91') {
      return json(200, { id: 91, address: DIGITS, inbound_workflow_id: 41, is_active: true });
    }
    return json(404, { detail: 'not found in this test' });
  });
});

await new Promise((resolve) => dograh.listen(0, '127.0.0.1', resolve));
const base = `http://127.0.0.1:${dograh.address().port}`;

/** The console decorates these on the real instance; these routes only need a
 * signed-in operator. */
async function app(t) {
  const instance = Fastify();
  instance.decorateRequest('account', null);
  instance.decorate('requireRole', () => async (request) => {
    request.account = { email: 'owner@test' };
  });
  instance.decorate('authenticateAny', async (request) => {
    request.account = { email: 'owner@test' };
  });
  instance.setErrorHandler(errorHandler);
  await instance.register(interviewAgentRoutes);
  t.after(() => instance.close());
  return instance;
}

test('the brief becomes the Dograh prompt, word for word', () => {
  const brief =
    'A mid-level SQL interview for a data team. Ask about joins, indexes and reading a query plan, and finish with one design question.';
  const definition = buildInterviewDefinition({
    name: 'SQL interviewer',
    role: 'SQL Data Engineer',
    difficulty: 'mid',
    durationMin: 30,
    brief,
    focusAreas: ['joins', 'indexes'],
    greeting: '',
  });
  assert.equal(definition.nodes.length, 4);
  const agent = definition.nodes.find((node) => node.type === 'agentNode');
  assert.ok(agent.data.prompt.includes(brief), 'the operator’s words survive');
  assert.match(agent.data.prompt, /joins, indexes/);
  assert.match(agent.data.prompt, /Do not state a score/);
  assert.equal(definition.edges.length, 4);
  assert.ok(
    definition.edges.some(
      (edge) =>
        edge.source === 'interview' && edge.target === 'end-early' && /stop/.test(edge.data.label)
    ),
    'a candidate who has to go has a transition that closes the call'
  );
  assert.match(interviewPrompt({ brief }), /structured mock interview/);
});

test('setup, sync, test and activation wire a DID to Dograh', async (t) => {
  db_.run("INSERT INTO numbers (id, e164, status) VALUES (?, ?, 'active')", [newId('num_'), DID]);
  const number = db_.get('SELECT * FROM numbers WHERE e164 = ?', [DID]);
  const server = await app(t);

  // The key is write-only. It goes in once and only a hint comes back.
  const saved = await server.inject({
    method: 'PUT',
    url: '/interviews/dograh',
    payload: {
      url: `${base}/api/v1/`,
      apiKey: 'dograh-secret-key-1234',
      stasisApp: '',
      ariSecret: 'ari-test-secret-9876',
    },
  });
  assert.equal(saved.statusCode, 200);
  assert.equal(saved.json().setup.configured, true);
  assert.equal(saved.json().setup.url, base, '/api/v1 and the trailing slash are stripped');
  assert.equal(saved.json().setup.apiKeyHint, '••••1234');
  assert.ok(!JSON.stringify(saved.json()).includes('dograh-secret-key-1234'), 'the key is never echoed');
  assert.equal(saved.json().probe.ok, true);

  const brief =
    'A mid-level SQL interview for a data team. Ask about joins, indexes and reading a query plan, and finish with one design question.';
  const created = await server.inject({
    method: 'POST',
    url: '/interviews/agents',
    payload: {
      name: 'SQL interviewer',
      role: 'SQL Data Engineer',
      track: 'sql',
      difficulty: 'mid',
      durationMin: 30,
      number: number.id,
      brief,
      focusAreas: 'joins, indexes',
      greeting: '',
    },
  });
  assert.equal(created.statusCode, 201, JSON.stringify(created.json()));
  const agent = created.json().agent;
  assert.equal(agent.endpoint, DID);
  assert.equal(agent.dograh.status, 'not_synced');

  // Activating before the workflow exists would route a DID at nothing.
  const early = await server.inject({
    method: 'PATCH',
    url: `/interviews/agents/${agent.id}`,
    payload: { status: 'active' },
  });
  assert.equal(early.statusCode, 409);
  assert.match(early.json().error.message, /Sync this agent/);

  const synced = await server.inject({ method: 'POST', url: `/interviews/agents/${agent.id}/sync`, payload: {} });
  assert.equal(synced.statusCode, 200, JSON.stringify(synced.json()));
  assert.equal(synced.json().sync.workflowId, 41);
  assert.equal(synced.json().sync.phoneNumberId, 91);
  assert.equal(synced.json().sync.stasisApp, 'dograh_test');
  assert.equal(synced.json().agent.dograh.status, 'synced');

  // What was sent to Dograh carries the brief and its labels.
  const createCall = calls.find((call) => call.path === '/api/v1/workflow/create/definition');
  const definition = JSON.parse(createCall.body).workflow_definition;
  const interviewNode = definition.nodes.find((node) => node.type === 'agentNode');
  assert.ok(interviewNode.data.prompt.includes(brief));
  assert.equal(definition.nodes.find((node) => node.type === 'startCall').data.name, 'Start');

  // Recording is a property of the workflow, not a note on a screen: Dograh's
  // own flag is deployment-wide, so the sync has to carry the per-agent choice.
  const configCall = calls.find(
    (call) => call.method === 'PUT' && call.path === '/api/v1/workflow/41' && call.body.includes('call_recording')
  );
  const configurations = JSON.parse(configCall.body).workflow_configurations;
  assert.equal(configurations.call_recording, false);
  // The default interview is 30 minutes; Dograh's own default would hang up at
  // five. The cap is sent with the recording choice so neither is guessed.
  assert.equal(configurations.max_call_duration, 1200);

  // The number was attached to that workflow, not just created.
  const numberCall = calls.find(
    (call) => call.method === 'POST' && call.path.endsWith('/phone-numbers')
  );
  assert.equal(JSON.parse(numberCall.body).inbound_workflow_id, 41);
  // Dograh's API requires E.164 with the leading `+` for the address.
  assert.equal(JSON.parse(numberCall.body).address, '+14155550123');

  const tested = await server.inject({ method: 'POST', url: `/interviews/agents/${agent.id}/test`, payload: {} });
  assert.equal(tested.statusCode, 200);
  assert.equal(tested.json().ok, true, JSON.stringify(tested.json().checks));
  assert.deepEqual(
    tested.json().checks.map((check) => check.ok),
    [true, true, true, true, true]
  );

  const active = await server.inject({
    method: 'PATCH',
    url: `/interviews/agents/${agent.id}`,
    payload: { status: 'active' },
  });
  assert.equal(active.statusCode, 200);
  assert.equal(active.json().agent.status, 'active');

  // The switch now hands the DID to the Stasis app Dograh named.
  const configs = generateConfigs();
  const dialplan = configs['extensions.conf'];
  assert.ok(dialplan.includes(`exten => ${DIGITS},1,NoOp(Interview agent`));
  assert.ok(dialplan.includes('Stasis(dograh_test)'));
  const didBlock = dialplan.split(`exten => ${DIGITS},1,`)[1].split('exten =>')[0];
  assert.ok(didBlock.includes('Stasis(dograh_test)'), 'the DID enters the Stasis app');
  assert.ok(!didBlock.includes('Goto(internal'), 'an agent DID is not also a desk ring');
  assert.match(configs['websocket_client.conf'], /uri = ws:\/\/127\.0\.0\.1:\d+\/api\/v1\/telephony\/ws\/ari/);
  assert.match(configs['ari.conf'], /enabled = yes/);
  assert.match(configs['ari.conf'], /\[dograh\]/);
  assert.match(configs['ari.conf'], /password = ari-test-secret-9876/);

  // A test call enters the same context a carrier call does, and Dograh
  // answering is proved by a workflow run rather than by the switch accepting
  // the originate. No real carrier call is placed.
  const switchClient = ami();
  const sent = [];
  switchClient.send = async (name, params = {}) => {
    sent.push({ name, params });
    if (name === 'Originate') {
      return { Response: 'Success', Channel: `Local/${DIGITS}@registry-00000001;1`, Uniqueid: '1' };
    }
    return { Response: 'Success' };
  };
  const called = await server.inject({ method: 'POST', url: `/interviews/agents/${agent.id}/call`, payload: {} });
  assert.equal(called.statusCode, 200, JSON.stringify(called.json()));
  assert.equal(called.json().answered, true);
  assert.equal(called.json().run.id, 501);
  const originate = sent.find((entry) => entry.name === 'Originate');
  assert.equal(originate.params.Channel, `Local/${DIGITS}@registry`);
  assert.equal(originate.params.Application, 'Wait');
  assert.ok(sent.some((entry) => entry.name === 'Hangup'), 'the test channel is hung up');
  assert.ok(called.json().checks.every((check) => check.ok));

  // The call history is Dograh's own run list, with public links preferred.
  const history = await server.inject({ method: 'GET', url: `/interviews/agents/${agent.id}/calls` });
  assert.equal(history.statusCode, 200, JSON.stringify(history.json()));
  assert.equal(history.json().calls.length, 2);
  assert.equal(history.json().calls[0].id, 501);
  assert.equal(history.json().calls[0].transcriptUrl, 'http://minio/public/transcript.json');
  assert.equal(history.json().calls[0].recordingUrl, 'http://minio/public/call.wav');
  assert.equal(history.json().calls[0].durationSeconds, 92);
  assert.equal(history.json().calls[0].status, 'completed');
  assert.equal(history.json().calls[0].error, '');
  assert.equal(history.json().calls[0].direction, 'inbound');

  // A call that errored reads as an error, with the reason Dograh recorded — a
  // completed run is not the same thing as a conversation that happened.
  assert.equal(history.json().calls[1].id, 500);
  assert.equal(history.json().calls[1].status, 'error');
  assert.equal(history.json().calls[1].error, 'Invalid model configuration; review fields: llm');
  assert.equal(history.json().calls[1].durationSeconds, 0);

  // Re-syncing updates the same workflow and the same phone number.
  calls.length = 0;
  const again = await server.inject({ method: 'POST', url: `/interviews/agents/${agent.id}/sync`, payload: {} });
  assert.equal(again.statusCode, 200);
  assert.ok(calls.some((call) => call.method === 'PUT' && call.path === '/api/v1/workflow/41'));
  assert.ok(calls.some((call) => call.method === 'PUT' && call.path.endsWith('/phone-numbers/91')));
  assert.ok(!calls.some((call) => call.path === '/api/v1/workflow/create/definition'));

  // Deleting the platform row leaves the Dograh workflow in place, and the DID
  // stops reaching an interviewer.
  const removed = await server.inject({ method: 'DELETE', url: `/interviews/agents/${agent.id}` });
  assert.equal(removed.statusCode, 200);
  assert.equal(removed.json().agentKeptInDograh, true);
  assert.ok(!generateConfigs()['extensions.conf'].includes('Stasis(dograh_test)'));
});

test('a failing Dograh is reported on the agent, not hidden', async (t) => {
  const server = await app(t);
  await server.inject({
    method: 'PUT',
    url: '/interviews/dograh',
    payload: { url: 'http://127.0.0.1:1', apiKey: 'unreachable-key' },
  });
  const created = await server.inject({
    method: 'POST',
    url: '/interviews/agents',
    payload: {
      name: 'Unreachable interviewer',
      brief: 'A short practice interview used to prove that a sync failure is recorded and not thrown away.',
      number: db_.get('SELECT id FROM numbers WHERE e164 = ?', [DID]).id,
    },
  });
  const agent = created.json().agent;
  const synced = await server.inject({ method: 'POST', url: `/interviews/agents/${agent.id}/sync`, payload: {} });
  assert.equal(synced.statusCode, 502);
  const stored = db_.get('SELECT dograh_status, dograh_error FROM interview_agents WHERE id = ?', [agent.id]);
  assert.equal(stored.dograh_status, 'error');
  assert.match(stored.dograh_error, /Could not reach Dograh/);
});

test.after(() => new Promise((resolve) => dograh.close(resolve)));
