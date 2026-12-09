/**
 * The console's end of the Faxline bridge: `/api/faxline/outbound`.
 *
 * The workspace composes a fax; the switch transmits it. These two routes are
 * the seam, and they are easy to get wrong in ways only a live caller would
 * notice: a token that is not checked is an open fax relay, a refusal that
 * still writes a row leaves a queued fax nobody asked for, and a retry that
 * dials again is a second call on the trunk and a second page on the
 * recipient's machine.
 *
 * `transmit` is injected so the test can see the hand-off without an AMI
 * connection: the real `sendFax` stages a TIFF and originates a channel, and
 * what matters here is that it is called once, for the row that was created.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-faxline-outbound-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.FAXLINE_TOKEN = 'test-faxline-token';

const Fastify = (await import('fastify')).default;
const { getDb, db_ } = await import('../src/db/index.js');
const { errorHandler } = await import('../src/lib/errors.js');
const { registerFaxlineProxy } = await import('../src/routes/faxline.js');
const { config } = await import('../src/config.js');

getDb();

const TOKEN = 'test-faxline-token';
const KEY = { 'x-faxline-token': TOKEN };

/** Stands in for the switch: records each hand-off and moves the row on. */
function dialer() {
  const dials = [];
  return {
    dials,
    transmit: async (id) => {
      dials.push(id);
      db_.run("UPDATE faxes SET status = 'sending' WHERE id = ?", [id]);
      return { ok: true };
    },
  };
}

async function app(t, switchboard) {
  const instance = Fastify();
  instance.decorate('authenticate', async () => ({ account: { email: 'operator@example.com' } }));
  instance.decorate('requireRole', () => async () => {});
  instance.setErrorHandler(errorHandler);
  await instance.register((fastify) => registerFaxlineProxy(fastify, switchboard));
  t.after(() => instance.close());
  return instance;
}

const count = (where = '1 = 1', params = []) =>
  db_.get(`SELECT COUNT(*) AS n FROM faxes WHERE ${where}`, params).n;

test('both routes refuse a caller without the shared token', async (t) => {
  const wire = dialer();
  const server = await app(t, { transmit: wire.transmit });
  const before = count();

  for (const headers of [{}, { 'x-faxline-token': 'not-the-token' }, { 'x-faxline-token': '' }]) {
    const refused = await server.inject({
      method: 'POST',
      url: '/api/faxline/outbound',
      headers,
      payload: { to: '+14155550123', body: 'a page' },
    });
    assert.equal(refused.statusCode, 401);
  }

  const read = await server.inject({ method: 'GET', url: '/api/faxline/outbound/fax_anything' });
  assert.equal(read.statusCode, 401);

  assert.equal(wire.dials.length, 0, 'an unauthenticated call must never reach the switch');
  assert.equal(count(), before, 'and must never write a row');
});

test('a fax with no document and no message is refused, and writes nothing', async (t) => {
  const wire = dialer();
  const server = await app(t, { transmit: wire.transmit });
  const before = count();

  const empty = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: { to: '+14155550124', subject: 'Nothing attached' },
  });
  assert.equal(empty.statusCode, 422);
  assert.equal(empty.json().error.code, 'empty_fax');

  assert.equal(wire.dials.length, 0);
  assert.equal(count(), before, 'the refusal lands before the insert');
});

test('a valid hand-off creates the row, hands it to the switch, and reports its result', async (t) => {
  const wire = dialer();
  const server = await app(t, { transmit: wire.transmit });

  const sent = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: { ref: 'test_handoff', to: '+14155550125', subject: 'Q4 statement', body: 'Two pages, thank you.' },
  });
  assert.equal(sent.statusCode, 201);
  const { fax } = sent.json();
  assert.equal(fax.to, '+14155550125');
  assert.equal(fax.subject, 'Q4 statement');
  assert.equal(sent.json().sent, true);

  assert.deepEqual(wire.dials, [fax.id], 'the switch is handed the row that was just written exactly once');
  assert.equal(fax.status, 'sending', 'the row is moving, not still queued, once the switch has it');

  const followed = await server.inject({ method: 'GET', url: `/api/faxline/outbound/${fax.id}`, headers: KEY });
  assert.equal(followed.statusCode, 200);
  assert.equal(followed.json().fax.id, fax.id);
  assert.equal(followed.json().fax.status, 'sending');

  // The switch reports on its own event; the workspace only ever sees this.
  db_.run("UPDATE faxes SET status = 'sent' WHERE id = ?", [fax.id]);
  const settled = await server.inject({ method: 'GET', url: `/api/faxline/outbound/${fax.id}`, headers: KEY });
  assert.equal(settled.json().fax.status, 'delivered', 'sent is delivered in the workspace\'s words');

  const missing = await server.inject({ method: 'GET', url: '/api/faxline/outbound/fax_does_not_exist', headers: KEY });
  assert.equal(missing.statusCode, 404);
});

test('the cover page and every attachment travel as one document', async (t) => {
  const wire = dialer();
  const merges = [];
  // Ghostscript is not installed on every machine that runs these tests; the
  // seam under test is that the parts are combined and stored in order.
  const merge = (inputs, output) => {
    merges.push(inputs.length);
    writeFileSync(output, Buffer.concat(inputs.map((path) => readFileSync(path))));
    return { ok: true, error: '' };
  };
  const server = await app(t, { transmit: wire.transmit, merge });

  const sent = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: {
      ref: 'test_cover',
      to: '+14155550128',
      subject: 'With a cover',
      body: 'Cover plus an attachment.',
      documents: [
        { name: 'with-a-cover.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF cover').toString('base64') },
        { name: 'packet.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF packet').toString('base64') },
      ],
    },
  });

  assert.equal(sent.statusCode, 201);
  assert.deepEqual(merges, [2], 'the cover and the attachment are joined once');
  assert.equal(wire.dials.length, 1);

  const row = db_.get('SELECT attachment, attachment_name FROM faxes WHERE id = ?', [sent.json().fax.id]);
  assert.equal(row.attachment_name, 'fax.pdf');
  const stored = readFileSync(join(config.recordingsDir, row.attachment));
  assert.equal(stored.toString('latin1'), '%PDF cover%PDF packet', 'the cover comes first');
});

test('a single document is not run through the merger', async (t) => {
  const wire = dialer();
  let merges = 0;
  const server = await app(t, { transmit: wire.transmit, merge: () => (merges += 1, { ok: true }) });

  const sent = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: {
      to: '+14155550129',
      body: 'One page.',
      document: { name: 'one.pdf', mime: 'application/pdf', base64: Buffer.from('%PDF one').toString('base64') },
    },
  });
  assert.equal(sent.statusCode, 201);
  assert.equal(merges, 0);
});

test('a resubmission is the same fax, not a second call', async (t) => {
  const wire = dialer();
  const server = await app(t, { transmit: wire.transmit });

  const first = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: { ref: 'test_retry', to: '+14155550126', subject: 'Resume', body: 'One page.' },
  });
  assert.equal(first.statusCode, 201);
  const id = first.json().fax.id;

  // The workspace restarted before it saw the first reply, so it asks again
  // with the same id: the console must hand back what it already has.
  const retry = await server.inject({
    method: 'POST',
    url: '/api/faxline/outbound',
    headers: KEY,
    payload: { ref: 'test_retry', to: '+14155550126', subject: 'Resume', body: 'One page.' },
  });
  assert.equal(retry.statusCode, 200);
  assert.equal(retry.json().existing, true);
  assert.equal(retry.json().fax.id, id);

  assert.deepEqual(wire.dials, [id], 'the trunk saw one call for two submissions');
  assert.equal(count("client_ref = ?", ['test_retry']), 1, 'and there is one row to follow');
});

test('the database itself refuses a second row for one ref', async () => {
  const index = db_.get("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_faxes_client_ref'");
  assert.ok(index, 'the partial unique index must exist, not only the lookup that uses it');
  assert.match(index.sql, /UNIQUE/i);
  assert.match(index.sql, /WHERE client_ref <> ''/i, 'blank refs are every ordinary fax, so they are exempt');

  db_.run("INSERT INTO faxes (id, direction, status, client_ref) VALUES ('fax_dup_1', 'outbound', 'queued', 'test_dup')");
  assert.throws(
    () => db_.run("INSERT INTO faxes (id, direction, status, client_ref) VALUES ('fax_dup_2', 'outbound', 'queued', 'test_dup')"),
    /UNIQUE constraint failed: faxes\.client_ref/,
    'the index, not the route, is the thing that makes a duplicate impossible',
  );

  // Two faxes with no ref at all are ordinary and must both be storable.
  db_.run("INSERT INTO faxes (id, direction, status) VALUES ('fax_blank_1', 'outbound', 'queued')");
  db_.run("INSERT INTO faxes (id, direction, status) VALUES ('fax_blank_2', 'outbound', 'queued')");
});

test('two retries arriving together dial once', async (t) => {
  const wire = dialer();
  const server = await app(t, { transmit: wire.transmit });
  const payload = { ref: 'test_race', to: '+14155550127', subject: 'Race', body: 'One page, twice submitted.' };

  // Neither request can see the other's row when it starts, which is the case a
  // lookup above the insert cannot settle: both reach the insert, and the index
  // decides.
  const [first, second] = await Promise.all(
    [1, 2].map(() =>
      server.inject({ method: 'POST', url: '/api/faxline/outbound', headers: KEY, payload }),
    ),
  );

  const codes = [first.statusCode, second.statusCode].sort((a, b) => a - b);
  assert.deepEqual(codes, [200, 201], 'one submission creates the fax, the other is answered with it');

  const winner = first.statusCode === 201 ? first : second;
  const loser = winner === first ? second : first;
  assert.equal(loser.json().existing, true);
  assert.equal(loser.json().fax.id, winner.json().fax.id);

  assert.equal(wire.dials.length, 1, 'the trunk saw one call for two simultaneous submissions');
  assert.equal(count("client_ref = ?", ['test_race']), 1);
});
