/**
 * The voice agent's write surface: a message, a callback/appointment, an email.
 *
 * Each of these creates a record and sends mail, so they are key-protected and
 * the mail path is exercised against a local SMTP stub dressed as Oasis. What
 * this proves is the contract the Dograh tools call: the key gate, validation,
 * the stored row, and the exact message that leaves the building.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const received = [];

const smtp = net.createServer((socket) => {
  let buffer = '';
  let data = '';
  let inData = false;
  socket.setEncoding('utf8');
  socket.write('220 stub ESMTP\r\n');
  socket.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const index = buffer.indexOf('\r\n');
      if (index < 0) break;
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          received.push(data);
          data = '';
          socket.write('250 queued\r\n');
        } else {
          data += `${line}\n`;
        }
        continue;
      }
      if (/^EHLO/i.test(line)) socket.write('250-stub\r\n250-AUTH PLAIN LOGIN\r\n250 SIZE 1000000\r\n');
      else if (/^AUTH PLAIN/i.test(line)) socket.write('235 ok\r\n');
      else if (/^MAIL FROM/i.test(line)) socket.write('250 ok\r\n');
      else if (/^RCPT TO/i.test(line)) socket.write('250 ok\r\n');
      else if (/^DATA/i.test(line)) {
        inData = true;
        socket.write('354 go\r\n');
      } else if (/^QUIT/i.test(line)) {
        socket.write('221 bye\r\n');
        socket.end();
      } else socket.write('250 ok\r\n');
    }
  });
});
await new Promise((resolve) => smtp.listen(0, '127.0.0.1', resolve));
const port = smtp.address().port;

const dataDir = mkdtempSync(join(tmpdir(), 'telno-agent-tools-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.AGENT_TOOL_KEY = 'test-agent-key';
process.env.AGENT_NOTIFY_EMAIL = 'ops@example.test';
process.env.OASIS_SMTP_URL = `smtp://agent@telno.services:secret@127.0.0.1:${port}?from=agent%40telno.services`;
process.env.ONBOARDING_REQUIRED = 'false';

const { db_ } = await import('../src/db/index.js');
const { signSession } = await import('../src/lib/security.js');
const { installAuth, SESSION_COOKIE } = await import('../src/plugins/auth.js');
const Fastify = (await import('fastify')).default;
const cookiePlugin = (await import('@fastify/cookie')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const agentRoutesModule = await import('../src/routes/agent.js');
const agentRoutes = agentRoutesModule.default;
const { agentAdminRoutes } = agentRoutesModule;

const app = Fastify();
await app.register(cookiePlugin, { secret: process.env.SESSION_SECRET });
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(agentRoutes, { prefix: '/api/public/agent' });
await app.register(agentAdminRoutes, { prefix: '/api' });

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_agent_staff', 'staff@example.test', 'Staff', 'x', 'owner', 'staff']
);
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_agent_customer', 'customer@example.test', 'Customer', 'x', 'viewer', 'customer']
);

const sessionCookie = (id, role) =>
  `${SESSION_COOKIE}=${signSession({ sub: id, role, tv: 0 })}`;

// The switch's zone, the one a plain "ten o'clock" is read in.
db_.run("INSERT OR REPLACE INTO settings (key, value) VALUES ('telephony.timezone', 'America/New_York')");

after(async () => {
  await app.close();
  await new Promise((resolve) => smtp.close(resolve));
});

const KEY = 'test-agent-key';

async function send(method, url, payload, key = KEY) {
  return app.inject({
    method,
    url,
    headers: key ? { 'x-telno-agent-key': key } : {},
    ...(payload ? { payload } : {}),
  });
}

/** The text part of the last message the stub accepted. */
function lastMailBody() {
  const raw = received.at(-1) || '';
  const [, body = ''] = raw.split(/\r?\n\r?\n/);
  return Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8');
}

test('an agent call without the key is refused', async () => {
  const response = await send('POST', '/api/public/agent/messages', { name: 'x', phone: '+14135550123', message: 'x' }, '');
  assert.equal(response.statusCode, 401, response.payload);
  assert.equal(JSON.parse(response.payload).error.code, 'unauthorized');
});

test('a wrong key is refused', async () => {
  const response = await send('POST', '/api/public/agent/messages', { name: 'x', phone: '+14135550123', message: 'x' }, 'nope');
  assert.equal(response.statusCode, 401, response.payload);
});

test('taking a message stores it and mails the team through Oasis', async () => {
  const response = await send('POST', '/api/public/agent/messages', {
    name: 'Dana Reyes',
    phone: '413-555-0123',
    email: 'Dana@Example.test',
    company: 'Reyes Roofing',
    message: 'Please call about a second line for the workshop.',
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.ok, true);
  assert.match(body.reference, /^MSG-[0-9A-F]{6}$/);
  assert.equal(body.provider, 'oasis');
  assert.equal(body.emailed, true);

  const row = db_.get('SELECT * FROM agent_requests ORDER BY created_at DESC LIMIT 1');
  assert.equal(row.kind, 'message');
  assert.equal(row.name, 'Dana Reyes');
  assert.equal(row.phone, '+14135550123');
  assert.equal(row.email, 'dana@example.test');
  assert.equal(row.notify, 'oasis');

  const raw = received.at(-1);
  assert.match(raw, /Subject: Phone message from Dana Reyes/);
  const text = lastMailBody();
  assert.match(text, /Phone: \+14135550123/);
  assert.match(text, /Please call about a second line for the workshop\./);
});

test('a callback keeps the caller’s preferred time and mails a reference', async () => {
  const preferredAt = new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString();
  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Sam Okafor',
    phone: '+14135550124',
    preferredAt,
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.kind, 'callback');
  assert.equal(body.preferredAt, preferredAt);
  assert.match(body.reference, /^CBK-/);

  const row = db_.get('SELECT * FROM agent_requests ORDER BY created_at DESC LIMIT 1');
  assert.equal(row.kind, 'callback');
  assert.equal(row.preferred_at, preferredAt);
  assert.match(received.at(-1), /Subject: Callback request from Sam Okafor/);
  assert.match(lastMailBody(), /Preferred time: /);
});

test('an appointment without a time is recorded as soon as possible', async () => {
  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'appointment',
    name: 'Lee Park',
    phone: '+14135550125',
    notes: 'Wants to see the fax line demo.',
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.kind, 'appointment');
  assert.equal(body.preferredAt, null);
  assert.match(body.reference, /^APT-/);
  assert.match(lastMailBody(), /Preferred time: as soon as possible/);
});

test('a preferred time in the past is refused', async () => {
  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Lee Park',
    phone: '+14135550125',
    preferredAt: new Date(Date.now() - 3_600_000).toISOString(),
  });
  assert.equal(response.statusCode, 400, response.payload);
});

test('a bad phone number is refused before anything is stored or sent', async () => {
  const before = db_.get('SELECT COUNT(*) AS n FROM agent_requests').n;
  const sent = received.length;
  const response = await send('POST', '/api/public/agent/messages', {
    name: 'Nobody',
    phone: '12',
    message: 'x',
  });
  assert.equal(response.statusCode, 400, response.payload);
  assert.equal(db_.get('SELECT COUNT(*) AS n FROM agent_requests').n, before);
  assert.equal(received.length, sent);
});

test('staff can read the agent inbox, a customer and an anonymous caller cannot', async () => {
  const anonymous = await app.inject({ method: 'GET', url: '/api/agent/requests' });
  assert.equal(anonymous.statusCode, 401, anonymous.payload);

  const customer = await app.inject({
    method: 'GET',
    url: '/api/agent/requests',
    headers: { cookie: sessionCookie('acc_agent_customer', 'viewer') },
  });
  assert.equal(customer.statusCode, 403, customer.payload);

  const staff = await app.inject({
    method: 'GET',
    url: '/api/agent/requests',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(staff.statusCode, 200, staff.payload);
  const body = JSON.parse(staff.payload);
  assert.equal(body.counts.message, 1);
  assert.equal(body.counts.callback, 1);
  assert.equal(body.counts.appointment, 1);

  const message = body.items.find((item) => item.kind === 'message');
  assert.equal(message.reference.slice(0, 4), 'MSG-');
  assert.match(message.phoneDisplay, /555/);
  assert.equal(message.notify, 'oasis');
});

test('a plain local time is booked in the business zone, not UTC', async () => {
  // What the model sent on a real call before this: "10 AM" arrived as
  // 10:00-07:00, an hour off, because it guessed the offset. A time with no
  // offset now means ten o'clock on the office clock.
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + 30 * 86_400_000));

  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Rae Lin',
    phone: '+14135550126',
    preferredAt: `${day}T10:00`,
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.timeZone, 'America/New_York');
  const clock = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date(body.preferredAt));
  assert.equal(clock, '10:00');
  assert.match(body.preferredLocal, /10:00\s*AM/);
});

test('tomorrow is tomorrow on the office calendar, not on the server clock', async () => {
  // Placed at 6:41 pm Pacific the run's clock is already tomorrow in UTC, and a
  // model doing its own date arithmetic booked the day after tomorrow.
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = (type) => Number(parts.find((part) => part.type === type).value);
  const expected = new Date(Date.UTC(value('year'), value('month') - 1, value('day')));
  expected.setUTCDate(expected.getUTCDate() + 1);
  const expectedDay = expected.toISOString().slice(0, 10);

  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Marcus Reyes',
    phone: '+12125550117',
    preferredAt: 'tomorrow 10:00',
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  const rendered = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(body.preferredAt));
  const get = (type) => rendered.find((part) => part.type === type).value;
  assert.equal(`${get('year')}-${get('month')}-${get('day')}`, expectedDay);
  assert.equal(`${get('hour')}:${get('minute')}`, '10:00');
});

test('a relative day keeps the zone the caller named', async () => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date());
  const value = (type) => Number(parts.find((part) => part.type === type).value);
  const expected = new Date(Date.UTC(value('year'), value('month') - 1, value('day')));
  expected.setUTCDate(expected.getUTCDate() + 1);
  const expectedDay = expected.toISOString().slice(0, 10);

  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Marcus Reyes',
    phone: '+12125550117',
    preferredAt: 'tomorrow 10:00-08:00',
  });

  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(JSON.parse(response.payload).preferredAt, `${expectedDay}T18:00:00.000Z`);
});

test('a time that names its own offset is taken literally', async () => {
  const given = new Date(Date.now() + 50 * 3_600_000).toISOString().replace('Z', '-05:00');
  const response = await send('POST', '/api/public/agent/appointments', {
    kind: 'callback',
    name: 'Rae Lin',
    phone: '+14135550126',
    preferredAt: given,
  });
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(JSON.parse(response.payload).preferredAt, new Date(given).toISOString());
});

test('a handoff is recorded and staff can see why the call was passed over', async () => {
  const response = await send('POST', '/api/public/agent/transfers', {
    reason: 'Dana Whitfield, asking about porting a number',
    phone: '+14135550142',
    callId: 'run-123456',
  });
  assert.equal(response.statusCode, 200, response.payload);
  assert.equal(JSON.parse(response.payload).ok, true);

  const anonymous = await app.inject({ method: 'GET', url: '/api/agent/transfers' });
  assert.equal(anonymous.statusCode, 401, anonymous.payload);

  const staff = await app.inject({
    method: 'GET',
    url: '/api/agent/transfers',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(staff.statusCode, 200, staff.payload);
  const item = JSON.parse(staff.payload).items[0];
  assert.equal(item.name, 'Dana Whitfield');
  assert.equal(
    item.reason,
    'Asking about porting a number',
    'the name is the card title, so the reason must not repeat it'
  );
  assert.equal(item.phone, '+14135550142');
  assert.match(item.phoneDisplay, /555/);
});

test('a handoff reason without a name does not invent one', async () => {
  await send('POST', '/api/public/agent/transfers', {
    reason: 'Caller wants to speak with a real person about a fax line',
    phone: '+14135550143',
  });

  const staff = await app.inject({
    method: 'GET',
    url: '/api/agent/transfers',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(staff.statusCode, 200, staff.payload);
  const item = JSON.parse(staff.payload).items[0];
  assert.equal(item.name, '');
  assert.equal(
    item.reason,
    'Caller wants to speak with a real person about a fax line',
    'a reason the card does not use as a name is quoted exactly as spoken'
  );
  assert.equal(item.phone, '+14135550143');
});

test('a handoff with no reason is refused', async () => {
  const response = await send('POST', '/api/public/agent/transfers', { phone: '+14135550142' });
  assert.equal(response.statusCode, 400, response.payload);
});

test('staff can clear agent requests and handoffs, a customer cannot', async () => {
  const anonymous = await app.inject({ method: 'DELETE', url: '/api/agent/requests' });
  assert.equal(anonymous.statusCode, 401, anonymous.payload);

  const customer = await app.inject({
    method: 'DELETE',
    url: '/api/agent/requests',
    headers: { cookie: sessionCookie('acc_agent_customer', 'viewer') },
  });
  assert.equal(customer.statusCode, 403, customer.payload);

  const bad = await app.inject({
    method: 'DELETE',
    url: '/api/agent/requests?kind=bogus',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(bad.statusCode, 400, bad.payload);

  const one = await app.inject({
    method: 'DELETE',
    url: '/api/agent/requests?kind=message',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(one.statusCode, 200, one.payload);
  assert.equal(JSON.parse(one.payload).deleted, 1);
  assert.equal(db_.get("SELECT COUNT(*) AS n FROM agent_requests WHERE kind = 'message'").n, 0);
  assert.ok(db_.get("SELECT COUNT(*) AS n FROM agent_requests WHERE kind = 'callback'").n > 0);

  const all = await app.inject({
    method: 'DELETE',
    url: '/api/agent/requests',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(all.statusCode, 200, all.payload);
  assert.ok(JSON.parse(all.payload).deleted > 0);
  assert.equal(db_.get('SELECT COUNT(*) AS n FROM agent_requests').n, 0);
  assert.equal(
    db_.get("SELECT COUNT(*) AS n FROM events WHERE action = 'agent.transfer'").n,
    0
  );

  const listing = await app.inject({
    method: 'GET',
    url: '/api/agent/requests',
    headers: { cookie: sessionCookie('acc_agent_staff', 'owner') },
  });
  assert.equal(listing.statusCode, 200, listing.payload);
  assert.equal(JSON.parse(listing.payload).items.length, 0);
});

test('sending a caller an email goes through Oasis and carries the text', async () => {
  const response = await send('POST', '/api/public/agent/email', {
    to: 'caller@example.test',
    subject: 'Telno pricing',
    message: 'The Starter plan is $19 a month. Reply here with any questions.',
  });

  assert.equal(response.statusCode, 200, response.payload);
  const body = JSON.parse(response.payload);
  assert.equal(body.provider, 'oasis');
  assert.equal(body.to, 'caller@example.test');

  const raw = received.at(-1);
  assert.match(raw, /To: caller@example\.test/);
  assert.match(raw, /Subject: Telno pricing/);
  assert.match(lastMailBody(), /The Starter plan is \$19 a month/);
  assert.match(lastMailBody(), /voice assistant at your request/);
});
