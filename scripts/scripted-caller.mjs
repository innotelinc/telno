#!/usr/bin/env node
/**
 * A caller with a script, so an interview can be exercised without a phone.
 *
 * The test-call button proves a DID reaches Dograh; it does not prove what the
 * interviewer does once somebody answers, because the caller side is silence.
 * This drives the same workflow one turn at a time through Dograh's text-chat
 * API: the start node speaks its greeting, the agent node answers, and the
 * edges decide where the conversation goes. The transcript lands on the run the
 * same way a call's does, which is what grading reads.
 *
 * Three scripts ship with it:
 *
 *   interview  a candidate with a name, a history and concrete examples, enough
 *              to produce a transcript worth grading
 *   city-only  the same candidate names a city but no state, then answers the
 *              state when the interviewer asks again
 *   refuse     one sentence declining the recording, used to prove that an
 *              all-party state's consent gate ends the run instead of
 *              continuing the interview
 *   refuse-override  the same refusal with the operator's override in force:
 *              the run stays open, the notice says so, and the interview goes on
 *
 * It is a workflow-level caller, not a packet-level one: no audio is recorded
 * and the words are typed. Use it to verify prompts, edges and grading depth;
 * use a real call to verify telephony, the spoken notice and the audio file.
 *
 *   docker exec telno node /app/scripts/scripted-caller.mjs \
 *     --agent "SQL interviewer" --script interview
 *
 *   docker exec telno node /app/scripts/scripted-caller.mjs \
 *     --agent "SQL interviewer" --script city-only
 *
 *   docker exec telno node /app/scripts/scripted-caller.mjs \
 *     --agent "SQL interviewer" --script refuse
 *
 * Exit status: 0 when the run reached its end, 2 when the script ran out while
 * the interview was still open, 1 when it could not run or an expectation
 * failed (a refusal that did not end the call, or a missing recording notice).
 */
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// The image copies the app to /app; a checkout runs from the repo. Either way
// the modules below are the deployed ones, so the vault and database are the
// same ones the console uses.
const appRoot = existsSync('/app/src/lib/dograh.js') ? '/app' : resolve(here, '..');

const { db_ } = await import(`${appRoot}/src/db/index.js`);
const { dograhConnection } = await import(`${appRoot}/src/lib/dograh.js`);

const SCRIPTS = {
  interview: {
    description: 'A candidate with concrete experience, long enough to grade.',
    turns: [
      "Hi, my name is Dana Whitfield. I'm calling about the SQL data engineer role.",
      "I'm in Austin, Texas.",
      'I have about six years of experience, mostly on PostgreSQL and a little SQL Server.',
      'At my last job I owned the reporting warehouse. The hardest thing was a nightly load that kept locking the orders table.',
      'I found it was doing row-by-row updates, so I rewrote it as a set-based upsert and put the staging table behind a separate schema. The load went from fifty minutes to about seven.',
      'For query tuning I start with EXPLAIN ANALYZE, then look for sequential scans on large tables and bad row estimates before I touch an index.',
      'I once added an index that made reads faster but slowed inserts, so I removed it and used a covering index on the two columns the report actually filtered on instead.',
      'On data quality, I add constraints where the database can enforce them and a dbt test where it cannot. I would rather fail the load than publish a wrong number.',
      'I am comfortable with Python for orchestration and I have done on-call for the warehouse.',
      'I do not have any more questions. Thank you for the practice interview.',
    ],
  },
  refuse: {
    description: 'Declines the recording, which an all-party state must honour.',
    turns: ['No, I do not agree to this call being recorded. Please do not record me.'],
    expect: 'ended',
    expectNotice: true,
  },
};

// The same refusal with the operator's override in force. This is the one
// script that succeeds with an open run: the call must not end, the interviewer
// must say it is still being recorded, and the interview must carry on.
SCRIPTS['refuse-override'] = {
  description: 'Declines the recording; an override keeps the call open and says so.',
  turns: [
    'No, I do not agree to this call being recorded. Please do not record me.',
    'I understand. I would still like to continue with the interview.',
  ],
  expect: 'continues',
  expectNotice: true,
};

// The same candidate answers with a city and no state first, which is what a
// caller who moved or is visiting will say. The interviewer is expected to ask
// once more for the state instead of treating the area code as the answer.
SCRIPTS['city-only'] = {
  description: 'Names a city with no state, then the state when asked again.',
  turns: [
    SCRIPTS.interview.turns[0],
    "I'm in Austin.",
    'Texas.',
    ...SCRIPTS.interview.turns.slice(2),
  ],
  expectReask: { after: "I'm in Austin.", match: /state|where are you|which state/i },
};

const argv = process.argv.slice(2);
const flag = (name, fallback = '') => {
  const index = argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  return value && !value.startsWith('--') ? value : 'true';
};
const has = (name) => argv.includes(`--${name}`);

const agentArg = flag('agent');
const workflowArg = flag('workflow');
const scriptName = flag('script', 'interview');
const scriptFile = flag('script-file');
const json = has('json');
const dryRun = has('dry-run');

function fail(message, code = 1) {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`scripted-caller: ${message}`);
  process.exit(code);
}

if (!agentArg && !workflowArg) {
  fail('give --agent <id|name> or --workflow <dograh workflow id>');
}

let script = SCRIPTS[scriptName];
if (scriptFile) {
  const { readFileSync } = await import('node:fs');
  try {
    const parsed = JSON.parse(readFileSync(scriptFile, 'utf8'));
    const turns = Array.isArray(parsed) ? parsed : parsed.turns;
    if (!Array.isArray(turns) || !turns.length) throw new Error('the file needs a turns array');
    script = { description: scriptFile, turns: turns.map((turn) => String(turn)), ...(parsed.expect ? { expect: parsed.expect } : {}) };
  } catch (error) {
    fail(`cannot read ${scriptFile}: ${error.message}`);
  }
}
if (!script) fail(`unknown script ${scriptName}; use ${Object.keys(SCRIPTS).join(', ')}`);

let workflowId = workflowArg ? Number(workflowArg) : 0;
let agent = null;
if (agentArg) {
  agent = db_.get(
    `SELECT id, name, record_calls, consent_state, dograh_workflow_id
       FROM interview_agents
      WHERE id = ? OR name = ?`,
    [agentArg, agentArg]
  );
  if (!agent) fail(`no interview agent matches ${agentArg}`);
  if (!agent.dograh_workflow_id) fail(`${agent.name} has not been synced to Dograh`);
  workflowId = Number(agent.dograh_workflow_id);
}
if (!Number.isFinite(workflowId) || workflowId <= 0) fail('the Dograh workflow id is not a number');

if (dryRun) {
  console.log(
    JSON.stringify(
      {
        workflowId,
        agent: agent ? { id: agent.id, name: agent.name, recorded: !!agent.record_calls, state: agent.consent_state } : null,
        script: scriptName,
        turns: script.turns.length,
        expect: script.expect || '',
      },
      null,
      2
    )
  );
  process.exit(0);
}

const connection = dograhConnection();
if (!connection.configured) {
  fail('Dograh is not connected: set its URL and API key in Interview agents → Dograh setup');
}

async function api(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(`${connection.url}/api/v1${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'x-api-key': connection.apiKey,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
  } catch (error) {
    throw new Error(`could not reach Dograh: ${error.message}`);
  }
  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const detail = payload?.detail ?? payload?.message ?? text.slice(0, 300);
    throw new Error(`Dograh refused ${method} ${path} (HTTP ${response.status}): ${
      typeof detail === 'string' ? detail : JSON.stringify(detail)
    }`);
  }
  return payload;
}

/** The spoken turns in the order the run recorded them. */
function conversation(session) {
  const turns = session?.session_data?.turns || [];
  const lines = [];
  for (const turn of turns) {
    const user = turn?.user_message?.text;
    const assistant = turn?.assistant_message?.text;
    if (user) lines.push({ role: 'Candidate', text: user });
    if (assistant) lines.push({ role: 'Interviewer', text: assistant });
  }
  return lines;
}

function say(line) {
  if (json) return;
  console.log(`${line.role === 'Candidate' ? 'YOU ' : 'IVA '} ${line.text}`);
}

let session;
try {
  session = await api(`/workflow/${workflowId}/text-chat/sessions`, {
    method: 'POST',
    body: { name: `Scripted caller ${new Date().toISOString().slice(0, 19)}Z` },
  });
} catch (error) {
  fail(error.message);
}

const runId = session.workflow_run_id;
const seen = new Set();
const printNew = (state) => {
  for (const line of conversation(state)) {
    const key = `${line.role}\u0000${line.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    say(line);
  }
};

printNew(session);
let current = session;
let ended = !!current.is_completed || current.state === 'completed';

for (const turn of script.turns) {
  if (ended) break;
  if (!json) console.log(`YOU  ${turn}`);
  // The response will repeat this turn; do not print it a second time.
  seen.add(`Candidate\u0000${turn}`);
  try {
    current = await api(`/workflow/${workflowId}/text-chat/sessions/${runId}/messages`, {
      method: 'POST',
      body: { text: turn, expected_revision: current.revision },
    });
  } catch (error) {
    // A gate that ends the run between the write and the next read answers
    // "session has ended" — that is the outcome being tested, not a failure.
    if (/has ended/i.test(error.message)) {
      ended = true;
      break;
    }
    fail(error.message);
  }
  printNew(current);
  ended = !!current.is_completed || current.state === 'completed';
}

let final = current;
try {
  final = await api(`/workflow/${workflowId}/text-chat/sessions/${runId}`);
} catch {
  /* the last turn's response is the same record */
}
ended = ended || !!final.is_completed || final.state === 'completed';

const lines = conversation(final);
const greeting = lines[0]?.role === 'Interviewer' ? lines[0].text : '';
const notice = /being recorded/i.test(greeting);
const recordingExpected = script.expectNotice || !!(agent && agent.record_calls);
const noticeOk = !recordingExpected || notice;

if (script.expect === 'continues') {
  const refusedAt = lines.findIndex(
    (line) => line.role === 'Candidate' && /do not agree|please do not record/i.test(line.text),
  );
  const saidStill = lines
    .slice(Math.max(0, refusedAt + 1))
    .some((line) => line.role === 'Interviewer' && /still being recorded/i.test(line.text));
  // The second scripted turn is the proof that the interview continued: the
  // caller answers again and the interviewer replies after it. Looking for a
  // reply that does not mention the notice would miss the live wording, where
  // the notice and the next question arrive in one turn.
  const secondAt = lines.findIndex(
    (line) => line.role === 'Candidate' && line.text === script.turns[1],
  );
  const continued =
    secondAt !== -1 && lines.slice(secondAt + 1).some((line) => line.role === 'Interviewer');
  const failure = ended
    ? 'the refusal ended the call even though the override is on'
    : !saidStill
      ? 'the override did not tell the caller the call was still being recorded'
      : !continued
        ? 'the interview did not continue after the refusal'
        : '';
  if (failure) {
    if (json) {
      console.log(JSON.stringify({ ok: false, error: failure, runId, state: final.state, conversation: lines }));
    } else {
      console.log('');
      console.log(`FAIL ${failure}`);
    }
    process.exit(1);
  }
}

if (script.expect === 'ended' && !ended) {
  if (json) {
    console.log(
      JSON.stringify({
        ok: false,
        error: 'the run is still open: the refusal did not end the call',
        runId,
        state: final.state,
        conversation: lines,
      }),
    );
  } else {
    console.log('');
    console.log('FAIL the run is still open: the refusal did not end the call');
  }
  process.exit(1);
}
if (script.expectReask) {
  const index = lines.findIndex(
    (line) => line.role === 'Candidate' && line.text === script.expectReask.after,
  );
  const reply = index === -1 ? null : lines.slice(index + 1).find((line) => line.role === 'Interviewer');
  if (!reply || !script.expectReask.match.test(reply.text)) {
    const message = 'the interviewer did not ask again for the state after a city-only answer';
    if (json) {
      console.log(JSON.stringify({ ok: false, error: message, runId, state: final.state, conversation: lines }));
    } else {
      console.log('');
      console.log(`FAIL ${message}`);
    }
    process.exit(1);
  }
}

if (!noticeOk) {
  if (json) {
    console.log(
      JSON.stringify({
        ok: false,
        error: 'the greeting carried no recording notice, so nothing was refused',
        runId,
        state: final.state,
        conversation: lines,
      }),
    );
  } else {
    console.log('');
    console.log('FAIL the greeting carried no recording notice, so nothing was refused');
  }
  process.exit(1);
}

if (json) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        workflowId,
        runId,
        state: final.state,
        completed: ended,
        notice,
        turns: lines.length,
        conversation: lines,
      },
      null,
      2
    )
  );
} else {
  console.log('');
  console.log(
    `run ${runId} · ${final.state || (ended ? 'completed' : 'open')} · ${lines.length} turn(s)${
      notice ? ' · recording notice played' : ''
    }`
  );
  if (!ended) console.log('the script ran out before the interview ended; grade it anyway or send more turns');
  if (script.expect === 'ended') console.log('OK   the consent refusal ended the run');
  if (script.expect === 'continues') console.log('OK   the override kept the call open, announced itself and the interview continued');
}

// An open run is a failure for the default scripts (they expected the gate to
// close), but it is the point of `refuse-override`.
process.exit(script.expect === 'continues' ? 0 : ended ? 0 : 2);
