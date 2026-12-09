/**
 * Forwarding saved in the portal has to be forwarding on the switch.
 *
 * The database is the source of truth, but the dialplan is generated from it and
 * only reread when something applies it. A customer's own line route used to
 * write the row and stop there, so the portal said "forward to 103" while the
 * switch kept ringing the line and then its voicemail — what a caller heard as
 * "not available". The saved change must rewrite the switch files in the same
 * request.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-me-forward-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';
process.env.ONBOARDING_REQUIRED = 'false';

// The generated files want TLS material; what this test reads is the dialplan.
mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const { db_ } = await import('../src/db/index.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const meRoutes = (await import('../src/routes/me.js')).default;

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(meRoutes, { prefix: '/api' });
after(() => app.close());

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_forward_test', 'forward@example.test', 'Darnel Hunter', 'x', 'owner', 'staff']
);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail, account_id) VALUES (?, ?, ?, 1, 1, ?)',
  ['ext_501', '501', 'Darnel Hunter', 'acc_forward_test']
);
db_.run(
  'INSERT INTO extensions (id, extension, display_name, enabled, voicemail) VALUES (?, ?, ?, 1, 1)',
  ['ext_103', '103', 'Cordless']
);

const cookie = () =>
  `${SESSION_COOKIE}=${signSession({ sub: 'acc_forward_test', role: 'owner', tv: 0 })}`;

const dialplan = () => readFileSync(join(configDir, 'extensions.conf'), 'utf8');

/** The generated lines for one extension inside [internal]. */
function lineBlock(extension) {
  const lines = dialplan().split('\n');
  const start = lines.indexOf(`exten => ${extension},1,NoOp(Call \${CALLERID(num)} -> ${extension})`);
  assert.ok(start >= 0, `extension ${extension} is in [internal]`);
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    if (i > start && lines[i].startsWith('exten =>')) break;
    out.push(lines[i]);
  }
  return out.join('\n');
}

test('forwarding a line in the portal rewrites the switch dialplan in the same request', async () => {
  const response = await app.inject({
    method: 'PATCH',
    url: '/api/me/line/ext_501',
    headers: { cookie: cookie() },
    payload: { forwardTo: '103' },
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.line.forwardTo, '103');
  assert.equal(body.applied?.written, true, 'the apply reports that it wrote the switch files');

  const block = lineBlock('501');
  // The line rings first and only an unanswered call is handed to 103.
  assert.ok(block.includes('Dial(${IF($["${PJSIP_DIAL_CONTACTS(501)}"'), '501 still rings its own devices');
  assert.ok(block.includes('ExecIf($["${DIALSTATUS}" != "ANSWER"]?Goto(internal,103,1))'), `501 forwards when unanswered:\n${block}`);
  assert.ok(!block.includes('VoiceMail(501@default,us)'), 'the line no longer answers its own voicemail');
});

test('clearing the forward puts the line back on its own devices', async () => {
  const response = await app.inject({
    method: 'PATCH',
    url: '/api/me/line/ext_501',
    headers: { cookie: cookie() },
    payload: { forwardTo: '' },
  });

  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(JSON.parse(response.payload).line.forwardTo, '');

  const block = lineBlock('501');
  assert.ok(!block.includes('Goto(internal,103,1)'), 'no forward is left behind');
  assert.ok(block.includes('VoiceMail(${IF($["${TELNO_VMBOX}" != ""]?${TELNO_VMBOX}:501)}@${IF($["${TELNO_VMCTX}" != ""]?${TELNO_VMCTX}:default)},us)'), 'the line answers again');
});

test('the customer activity lists forwarding, voicemail and DND changes on their own lines', async () => {
  await app.inject({
    method: 'PATCH',
    url: '/api/me/line/ext_501',
    headers: { cookie: cookie() },
    payload: { forwardTo: '103', voicemail: false, dnd: true },
  });

  const response = await app.inject({
    method: 'GET',
    url: '/api/me/activity',
    headers: { cookie: cookie() },
  });
  assert.equal(response.statusCode, 200, response.payload);
  const texts = JSON.parse(response.payload).items.map((item) => item.text);
  assert.ok(texts.includes('Forwarding set to 103'), texts.join(' | '));
  assert.ok(texts.includes('Voicemail turned off'), texts.join(' | '));
  assert.ok(texts.includes('Do not disturb turned on'), texts.join(' | '));
});
