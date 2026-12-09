/**
 * The scripted caller is a test too.
 *
 * Its value is not that it can type: it is that the consent gate ends a call
 * and the interview script produces a transcript. This drives the real script
 * against a stub Dograh that answers the same text-chat endpoints, so a prompt
 * change that drops the notice, or an edge that lets a refusal continue, fails
 * the build instead of being discovered on a phone.
 *
 * It is a workflow-level check: the stub proves the shapes and the gate, not
 * audio or the PSTN.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = join(ROOT, 'scripts', 'scripted-caller.mjs');
const NOTICE =
  'This call is being recorded. The law in California requires everyone on the call to agree to being recorded. Do you agree to this call being recorded?';

const WORKFLOW = 7;
const control = {
  /** Flip to prove the refusal check is real: a gate that ignores "no". */
  ignoreRefusal: false,
  /** The operator's override: the refusal is acknowledged, not acted on. */
  override: false,
  messages: 0,
  turns: [],
  completed: false,
};

function resetCall() {
  control.messages = 0;
  control.completed = false;
  control.turns = [{ assistant_message: { text: `${NOTICE} Hi, thanks for joining. Ready to begin?` } }];
}

function session() {
  return {
    workflow_run_id: 42,
    revision: control.messages,
    state: control.completed ? 'completed' : 'active',
    is_completed: control.completed,
    session_data: { turns: control.turns },
  };
}

let server = null;
let baseUrl = '';

test.before(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      const path = String(req.url || '').split('?')[0];
      const send = (status, payload) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && path === `/api/v1/workflow/${WORKFLOW}/text-chat/sessions`) {
        resetCall();
        return send(200, session());
      }

      const message = path.match(new RegExp(`^/api/v1/workflow/${WORKFLOW}/text-chat/sessions/\\d+/messages$`));
      if (req.method === 'POST' && message) {
        const text = String(JSON.parse(body || '{}').text || '');
        control.messages += 1;
        const refusal = /do not agree|please do not record/i.test(text);
        control.completed = refusal && !control.ignoreRefusal && !control.override;
        control.turns.push({
          user_message: { text },
          assistant_message: {
            text: refusal
              ? control.ignoreRefusal
                ? 'Thanks. Let us continue with the interview.'
                : control.override
                  ? 'This call is still being recorded. If you want it to stop, you can hang up now.\n\nCould you confirm the city and state you are in?'
                  : 'I understand. The interview cannot be recorded, so we will end here. Thank you.'
              : 'Thanks, noted. Tell me about the last system you owned.',
          },
        });
        return send(200, session());
      }

      if (req.method === 'GET' && new RegExp(`^/api/v1/workflow/${WORKFLOW}/text-chat/sessions/\\d+$`).test(path)) {
        return send(200, session());
      }

      return send(404, { detail: 'no such route in this stub' });
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

test.after(() => {
  server?.close();
});

/**
 * Spawn asynchronously, not with spawnSync: the stub Dograh runs in this test
 * process, and a synchronous wait would block the event loop that has to answer
 * the child.
 */
function caller(script) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [SCRIPT, '--workflow', String(WORKFLOW), '--script', script, '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DATA_DIR: mkdtempSync(join(tmpdir(), 'telno-scripted-caller-')),
        SESSION_SECRET: 'test-only-session-secret',
        DOGRAH_URL: baseUrl,
        DOGRAH_API_KEY: 'test-dograh-key',
      },
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      const start = stdout.indexOf('{');
      let payload = null;
      try {
        payload = start === -1 ? null : JSON.parse(stdout.slice(start));
      } catch {
        payload = null;
      }
      resolve({ status, payload, stdout, stderr });
    });
  });
}

test('a refusal is greeted with the notice and ends the run', async () => {
  control.ignoreRefusal = false;
  const run = await caller('refuse');
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.payload?.completed, true);
  assert.equal(run.payload?.notice, true);
  assert.match(
    run.payload.conversation.map((line) => line.text).join(' '),
    /interview cannot be recorded/i,
  );
  assert.equal(control.messages, 1, 'the caller should not need a second turn to be refused');
});

test('the refusal check fails when the gate lets the call continue', async () => {
  control.ignoreRefusal = true;
  const run = await caller('refuse');
  assert.equal(run.status, 1, 'a refusal that did not end the run must fail the build');
  assert.match(run.stdout, /refusal did not end/i);
});

test('an override keeps the call open, announces itself and continues', async () => {
  control.ignoreRefusal = false;
  control.override = true;
  const run = await caller('refuse-override');
  control.override = false;
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.equal(run.payload?.completed, false, 'the override must not end the run');
  assert.equal(run.payload?.notice, true);
  assert.equal(control.messages, 2, 'the caller should get to answer after the refusal');
  assert.match(
    run.payload.conversation.map((line) => line.text).join(' '),
    /still being recorded/i,
  );
});

test('the interview script sends every turn and stops when its script runs out', async () => {
  control.ignoreRefusal = false;
  const run = await caller('interview');
  // 2 = the script was exhausted while the interview was still open, which is
  // how the caller reports "send more turns" rather than a failure.
  assert.equal(run.status, 2, run.stderr || run.stdout);
  assert.equal(run.payload?.notice, true);
  assert.equal(control.messages, 10, 'every scripted turn should reach the workflow');
  assert.ok(run.payload.conversation.length >= 11);
});
