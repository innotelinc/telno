/**
 * Texts reach the console, once, and the switch knows where to put them.
 *
 * A carrier delivers an SMS as a SIP MESSAGE, which never touches the call path:
 * the endpoint's `message_context` names a dialplan context, that context writes
 * a receipt onto the data volume, and the API sweeps it into a row. The
 * carrier's own callback is the second way in and must land on the same row.
 *
 * Three things are therefore asserted here: the generated switch config carries
 * the context and names it on the trunk, a receipt survives the round trip
 * through the dialplan's four-line format, and the same text arriving twice —
 * over either path — is one unread message rather than two.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-sms-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.SMS_SWEEP_SECONDS = '5';

const Fastify = (await import('fastify')).default;
const { getDb, db_, newId } = await import('../src/db/index.js');
const { generateConfigs } = await import('../src/telephony/provision.js');
const { putSecret } = await import('../src/lib/vault.js');
const sms = await import('../src/lib/sms.js');
const smsRoutes = (await import('../src/routes/sms.js')).default;
const { unauthorized } = await import('../src/lib/errors.js');

getDb();

db_.run(
  `INSERT INTO trunks (id, name, provider, host, username, secret, enabled)
   VALUES (?, ?, ?, ?, ?, ?, 1)`,
  [newId('trk_'), 'voipms', 'voipms', 'newyork1.voip.ms', '235662_telnolab', 'test-secret']
);
db_.run("INSERT INTO numbers (id, e164, status, fax_mode) VALUES (?, ?, 'active', 'voice')", [
  newId('num_'),
  '+14132642700',
]);

test('the switch names a context for texts and the context exists', () => {
  const configs = generateConfigs();
  assert.match(configs['pjsip.conf'], /message_context=sms-in/);
  const dialplan = configs['extensions.conf'];
  assert.ok(dialplan.includes('[sms-in]'));
  // The DID the carrier addressed decides which number received the text.
  assert.match(dialplan, /MESSAGE_DATA\(X-SMS-To\)/);
  assert.match(dialplan, /MESSAGE\(body\)/);
});

test('a receipt is four header lines and the body that followed them', () => {
  const parsed = sms.parseReceipt(
    'from: sip:14155550123@newyork1.voip.ms\nto: +14132642700\ntype: text/plain\nbody:\nfirst\nsecond: still body\n'
  );
  assert.equal(parsed.from, 'sip:14155550123@newyork1.voip.ms');
  assert.equal(parsed.to, '+14132642700');
  assert.equal(parsed.type, 'text/plain');
  assert.equal(parsed.body, 'first\nsecond: still body');
});

test('a received text is stored as inbound, tagged by what carried it', () => {
  const result = sms.recordInbound({
    from: 'sip:14155550123@newyork1.voip.ms',
    to: '+14132642700',
    body: 'hello from a phone',
    providerId: 'carrier-text-1',
  });
  assert.equal(result.duplicate, false);
  assert.equal(result.channel, 'sms');
  const row = db_.get('SELECT * FROM messages WHERE id = ?', [result.id]);
  assert.equal(row.direction, 'inbound');
  assert.equal(row.status, 'received');
  // A SIP URI is not a number the registry knows; the digits inside it are.
  assert.equal(row.from_e164, '+14155550123');
  assert.equal(row.to_e164, '+14132642700');
  assert.equal(row.body, 'hello from a phone');

  const again = sms.recordInbound({ from: '+14155550123', to: '+14132642700', body: 'hello from a phone', providerId: 'carrier-text-1' });
  assert.equal(again.duplicate, true);
  assert.equal(again.id, result.id);

  const picture = sms.recordInbound({
    from: '+14155550124',
    to: '+14132642700',
    body: 'a picture',
    type: 'multipart/mixed; boundary=x',
    providerId: 'carrier-text-2',
  });
  assert.equal(picture.channel, 'mms');
});

test('the sweep turns a receipt the switch wrote into a row, then removes it', () => {
  const dir = sms.ensureSmsDirs().inbox;
  writeFileSync(join(dir, 'sweep-1.msg'), 'from: 14155550999\nto: +14132642700\ntype: text/plain\nbody:\nswept text\n');
  const result = sms.sweepSmsInbox({ minAgeMs: 0 });
  assert.ok(result.ingested >= 1);
  assert.equal(readdirSync(dir).filter((name) => name === 'sweep-1.msg').length, 0);
  const row = db_.get("SELECT * FROM messages WHERE provider_id = 'sip:sweep-1'");
  assert.equal(row.body, 'swept text');
  assert.equal(row.direction, 'inbound');
});

test('a receipt stamped a moment ahead of the clock is still ingested', () => {
  const dir = sms.ensureSmsDirs().inbox;
  const file = join(dir, 'sweep-future.msg');
  writeFileSync(file, 'from: 14155550998\nto: +14132642700\ntype: text/plain\nbody:\nahead text\n');
  // A timestamp that rounds up puts the mtime in the future, so the age is
  // negative. `minAgeMs: 0` asks for no minimum, and must not read that as
  // "immature" — the sweep skipped it on CI exactly that way.
  const ahead = new Date(Date.now() + 5_000);
  utimesSync(file, ahead, ahead);
  const result = sms.sweepSmsInbox({ minAgeMs: 0 });
  assert.ok(result.ingested >= 1);
  assert.equal(db_.get("SELECT * FROM messages WHERE provider_id = 'sip:sweep-future'").body, 'ahead text');
});

test('a text the handset cannot be reached on is still stored, not failed', async () => {
  // No extension answers this number in this fixture, and the switch is not
  // connected in a test process; neither may stop the row being written.
  const result = sms.recordInbound({ from: '+14155550171', to: '+14132642700', body: 'no handset', providerId: 'sip:no-handset' });
  assert.equal(result.duplicate, false);
  assert.equal(db_.get('SELECT body FROM messages WHERE id = ?', [result.id]).body, 'no handset');
  const delivery = await sms.deliverToHandsets({ numberId: result.numberId, from: '+14155550171', to: '+14132642700', body: 'no handset' });
  assert.ok(delivery.skipped, 'with no switch session the delivery is skipped, not thrown');
  assert.deepEqual(delivery.sent, []);
});

test('deleting a text removes the row and never claims the handset was wiped', async () => {
  const result = sms.recordInbound({ from: '+14155550172', to: '+14132642700', body: 'delete me', providerId: 'sip:delete-me', deliver: false });
  const row = db_.get('SELECT * FROM messages WHERE id = ?', [result.id]);
  const deleted = await sms.deleteMessage(row, { actor: 'test' });
  // A switch receipt is not on the carrier, so there is nothing to delete there.
  assert.equal(deleted.carrierDeleted, false);
  assert.equal(deleted.handset.remoteDelete, false);
  assert.equal(db_.get('SELECT id FROM messages WHERE id = ?', [result.id]), undefined);
});

test('a deleted carrier text cannot come back from a callback or backfill', () => {
  db_.run(
    "INSERT INTO settings (key, value) VALUES ('sms.deleted_provider_ids', '116140999') ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  );
  const result = sms.recordInbound({
    from: '78831',
    to: '+14132642700',
    body: 'resurrect?',
    providerId: '116140999',
    deliver: false,
  });
  assert.equal(result.deleted, true);
  assert.equal(db_.get("SELECT id FROM messages WHERE provider_id = '116140999'"), undefined);
});

test('the carrier callback needs the token, and a form is read as a form', async () => {
  putSecret('SMS_INBOUND_TOKEN', 'test-token-123', 'test');
  const app = Fastify();
  app.decorateRequest('account', null);
  // The health read is staff-only: the answer carries the callback URL, and that
  // carries the token the carrier posts with.
  app.decorate('requireRole', (...roles) => async (request) => {
    if (request.headers.authorization !== 'Bearer staff') throw unauthorized();
    request.account = { email: 'owner@test', role: roles[0] };
  });
  await app.register(smsRoutes);

  const health = await app.inject({ method: 'GET', url: '/sms/health' });
  assert.equal(health.statusCode, 401, 'the callback token must not be readable without a session');
  assert.equal(health.body.includes('test-token-123'), false);

  const refused = await app.inject({
    method: 'POST',
    url: '/public/sms/voipms',
    payload: { from: '+14155550001', to: '+14132642700', message: 'no token' },
  });
  assert.equal(refused.statusCode, 401);
  assert.equal(db_.get("SELECT id FROM messages WHERE provider_id = 'carrier-json'"), undefined);

  const json = await app.inject({
    method: 'POST',
    url: '/public/sms/voipms?token=test-token-123',
    payload: { from: '+14155550001', to: '+14132642700', message: 'from the carrier', id: 'carrier-json' },
  });
  assert.equal(json.statusCode, 201);
  assert.equal(JSON.parse(json.body).kind, 'sms');

  const form = await app.inject({
    method: 'POST',
    url: '/public/sms/voipms?token=test-token-123',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: 'from=%2B14155550002&to=%2B14132642700&message=form+text&id=carrier-form',
  });
  assert.equal(form.statusCode, 201);
  assert.equal(JSON.parse(form.body).kind, 'sms');
  assert.equal(db_.get("SELECT body FROM messages WHERE provider_id = 'carrier-form'").body, 'form text');

  // The carrier's portal asks the URL for a page before it saves it.
  const ping = await app.inject({ method: 'GET', url: '/public/sms/voipms' });
  assert.equal(ping.statusCode, 200);
  assert.equal(ping.body, 'ok');

  // VoIP.ms's URL Callback delivers over GET with the text in the query, and it
  // retries until the body is exactly `ok`.
  const texted = await app.inject({
    method: 'GET',
    url: '/public/sms/voipms?token=test-token-123&id=carrier-get&to=%2B14132642700&from=%2B14155550003&message=get+text',
  });
  assert.equal(texted.statusCode, 200);
  assert.equal(texted.body, 'ok');
  assert.equal(db_.get("SELECT body FROM messages WHERE provider_id = 'carrier-get'").body, 'get text');

  const retried = await app.inject({
    method: 'GET',
    url: '/public/sms/voipms?token=test-token-123&id=carrier-get&to=%2B14132642700&from=%2B14155550003&message=get+text',
  });
  assert.equal(retried.body, 'ok');
  assert.equal(db_.all("SELECT id FROM messages WHERE provider_id = 'carrier-get'").length, 1);

  const badGet = await app.inject({
    method: 'GET',
    url: '/public/sms/voipms?token=wrong&id=carrier-get-bad&to=%2B14132642700&from=%2B14155550004&message=nope',
  });
  assert.equal(badGet.statusCode, 401);
  assert.equal(db_.get("SELECT id FROM messages WHERE provider_id = 'carrier-get-bad'"), undefined);

  await app.close();
});
