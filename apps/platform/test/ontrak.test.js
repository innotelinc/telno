import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import {
  ROLES,
  accountView,
  createOntrakClient,
  refusalSentence,
} from '../src/lib/ontrak.js';

/**
 * These tests never reach ontrak.technology. Each one starts a stub on
 * 127.0.0.1, so what is asserted is the contract: which path is asked, which
 * header carries the service token, and that OnTrak's own refusal sentence
 * survives the trip back to an operator.
 */

async function stub(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
}

const json = (response, status, payload) => {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(payload));
};

test('the client view is safe for a browser: addresses and flags, never a credential', () => {
  const client = createOntrakClient({
    portalUrl: 'https://ontrak.technology/',
    syncUrl: 'https://sync.example/',
    syncToken: 'svc-token-secret',
    continuumUrl: 'https://ledger.example/',
    continuumKey: 'continuum-key-secret',
  });
  const view = client.view();
  assert.equal(view.portalUrl, 'https://ontrak.technology');
  assert.equal(view.syncUrl, 'https://sync.example');
  assert.equal(view.tokenSet, true);
  assert.equal(view.continuumKeySet, true);
  const serialized = JSON.stringify(view);
  assert.ok(!serialized.includes('svc-token-secret'));
  assert.ok(!serialized.includes('continuum-key-secret'));
  assert.deepEqual(view.roles, ROLES);
});

test('without a service token the account table is a sentence, not a failed request', async () => {
  let called = false;
  const client = createOntrakClient({
    syncUrl: 'https://sync.example',
    syncToken: '',
    fetch: async () => {
      called = true;
      throw new Error('the network must not be used');
    },
  });
  const list = await client.listAccounts();
  assert.deepEqual(list.items, []);
  assert.match(list.reason, /ONTRAK_SYNC_API_TOKEN/);
  assert.equal(called, false);
});

test('the account list is asked with the deployment token and normalised for this console', async () => {
  const seen = [];
  const server = await stub(async (request, response) => {
    seen.push({ path: request.url, token: request.headers['x-api-token'] });
    json(response, 200, {
      users: [
        { id: 2, username: 'zoe', display_name: 'Zoe Hale', email: 'zoe@example.com', role: 'admin', active: true },
        { id: 1, username: 'adam', role: 'STUDENT', active: false },
      ],
    });
  });
  try {
    const client = createOntrakClient({ syncUrl: server.url, syncToken: 'svc-token' });
    const list = await client.listAccounts();
    assert.equal(seen[0].path, '/api/users');
    assert.equal(seen[0].token, 'svc-token');
    assert.deepEqual(list.items.map((account) => account.username), ['adam', 'zoe']);
    assert.equal(list.items[1].role, 'ADMIN');
    assert.equal(list.items[1].displayName, 'Zoe Hale');
    assert.equal(list.items[0].active, false);
    assert.equal(list.reason, '');
  } finally {
    await server.close();
  }
});

test('a bad write is refused before OnTrak is asked', async () => {
  let called = false;
  const client = createOntrakClient({
    syncUrl: 'https://sync.example',
    syncToken: 'svc-token',
    fetch: async () => {
      called = true;
      throw new Error('the network must not be used');
    },
  });
  await assert.rejects(() => client.updateAccount(7, { role: 'GODMODE' }), /role must be one of/);
  await assert.rejects(() => client.updateAccount('seven', { role: 'ADMIN' }), /numeric/);
  await assert.rejects(() => client.updateAccount(7, {}), /nothing to change/);
  await assert.rejects(() => client.updateAccount(7, { active: 'yes' }), /active must be true or false/);
  assert.equal(called, false);
});

test('the last administrator refusal arrives as OnTrak\'s own sentence with its status', async () => {
  const seen = [];
  const server = await stub(async (request, response) => {
    seen.push({ method: request.method, path: request.url, body: await readBody(request) });
    json(response, 409, {
      detail: { problems: ['this is the last active administrator — promote another one first'] },
    });
  });
  try {
    const client = createOntrakClient({ syncUrl: server.url, syncToken: 'svc-token' });
    await assert.rejects(
      () => client.updateAccount(1, { role: 'STUDENT' }),
      (error) => {
        assert.equal(error.status, 409);
        assert.match(error.message, /last active administrator/);
        return true;
      }
    );
    assert.equal(seen[0].method, 'PUT');
    assert.equal(seen[0].path, '/api/users/1');
    assert.deepEqual(seen[0].body, { role: 'STUDENT' });
  } finally {
    await server.close();
  }
});

test('a role change returns the row OnTrak answered with', async () => {
  const server = await stub(async (request, response) => {
    const body = await readBody(request);
    json(response, 200, {
      id: 4,
      username: 'mira',
      display_name: 'Mira Okafor',
      email: 'mira@example.com',
      role: body.role,
      active: body.active ?? true,
    });
  });
  try {
    const client = createOntrakClient({ syncUrl: server.url, syncToken: 'svc-token' });
    const account = await client.updateAccount(4, { role: 'sysadmin', active: false });
    assert.equal(account.id, 4);
    assert.equal(account.role, 'SYSADMIN');
    assert.equal(account.active, false);
    assert.equal(account.username, 'mira');
  } finally {
    await server.close();
  }
});

test('evidence is refused without a ledger, and written with its own key when one is staged', async () => {
  let called = false;
  const unconfigured = createOntrakClient({
    continuumUrl: '',
    continuumKey: 'key',
    fetch: async () => {
      called = true;
      throw new Error('the network must not be used');
    },
  });
  await assert.rejects(
    () => unconfigured.appendEvidence({ subject: 'ontrak:host:lab', summary: 'checked' }),
    (error) => {
      assert.equal(error.status, 503);
      assert.match(error.message, /ONTRAK_CONTINUUM_URL/);
      return true;
    }
  );
  assert.equal(called, false);

  const seen = [];
  const server = await stub(async (request, response) => {
    seen.push({ path: request.url, key: request.headers['x-continuum-key'], body: await readBody(request) });
    json(response, 201, {
      entry: { seq: 4, kind: 'identity', subject: 'ontrak:account:4', summary: 'set role', hash: 'a'.repeat(64) },
      chain: { valid: true, brokenAt: 0, reason: '' },
    });
  });
  try {
    const client = createOntrakClient({ continuumUrl: server.url, continuumKey: 'continuum-key' });
    const written = await client.appendEvidence({
      kind: 'identity',
      subject: 'ontrak:account:4',
      summary: 'set role',
      actor: 'admin@innotel.us',
    });
    assert.equal(seen[0].path, '/api/ledger');
    assert.equal(seen[0].key, 'continuum-key');
    assert.equal(seen[0].body.actor, 'admin@innotel.us');
    assert.equal(written.entry.seq, 4);
    assert.equal(written.chain.valid, true);
  } finally {
    await server.close();
  }
});

test('the inventory summarises the estate from four read-only calls', async () => {
  const seen = [];
  const server = await stub(async (request, response) => {
    seen.push(request.url);
    if (request.url === '/api/summary') {
      return json(response, 200, {
        hosts: 2, reachable: 1, targets: 3, unscanned: 1, pending: 2,
        approved: 1, failed: 1, security: 0, unknown: 0,
        stale_failures: 1, reboot_required: 0,
      });
    }
    if (request.url === '/api/hosts') {
      return json(response, 200, { hosts: [{ name: 'i1', address: '192.168.1.51' }, { name: 'i2', address: '192.168.1.52' }] });
    }
    if (request.url === '/api/targets') {
      return json(response, 200, { targets: [{ host: 'i1', failed: 1 }, { host: 'i1' }, { host: 'i2' }] });
    }
    if (request.url === '/api/findings') return json(response, 200, { count: 42, findings: [] });
    return json(response, 404, { detail: 'unexpected path' });
  });
  try {
    const client = createOntrakClient({ syncUrl: server.url, syncToken: 'svc-token' });
    const snapshot = await client.inventory();
    assert.deepEqual(snapshot.counts, {
      hosts: 2,
      reachable: 1,
      targets: 3,
      unscanned: 1,
      pending: 2,
      approved: 1,
      failed: 1,
      security: 0,
      unknown: 0,
      staleFailures: 1,
      rebootRequired: 0,
      findings: 42,
    });
    assert.equal(snapshot.hosts[0].targets, 2);
    assert.equal(snapshot.hosts[0].failed, 1);
    assert.equal(snapshot.hosts[1].targets, 1);
    assert.deepEqual(seen.sort(), ['/api/findings', '/api/hosts', '/api/summary', '/api/targets']);
    assert.match(
      client.inventorySummary(snapshot, 'admin@innotel.us'),
      /2 hosts \(1 reachable\).*3 targets.*nothing on the \.21 instance was written/i
    );
  } finally {
    await server.close();
  }
});

test('an inventory is refused, not faked, without a service token', async () => {
  let called = false;
  const client = createOntrakClient({
    syncUrl: 'https://sync.example',
    syncToken: '',
    fetch: async () => {
      called = true;
      throw new Error('the network must not be used');
    },
  });
  await assert.rejects(
    () => client.inventory(),
    (error) => {
      assert.equal(error.status, 503);
      assert.match(error.message, /service token/);
      return true;
    }
  );
  assert.equal(called, false);
});

test('the portal health check bypasses the sign-in gate', async () => {
  const seen = [];
  const server = await stub(async (request, response) => {
    seen.push(request.url);
    if (request.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ status: 'ok', service: 'ontrak-portal' }));
      return;
    }
    response.writeHead(307, { location: '/login' });
    response.end();
  });
  try {
    const client = createOntrakClient({ portalUrl: server.url });
    const status = await client.portalStatus();
    assert.deepEqual(seen, ['/health']);
    assert.equal(status.state, 'up');
    assert.equal(status.statusCode, 200);
  } finally {
    await server.close();
  }
});

test('a sign-in redirect is health: the portal is answering, it just wants a session', async () => {
  const server = await stub(async (request, response) => {
    response.writeHead(307, { location: '/login' });
    response.end();
  });
  try {
    const client = createOntrakClient({ portalUrl: server.url });
    const status = await client.portalStatus();
    assert.equal(status.state, 'sign-in');
    assert.equal(status.statusCode, 307);
    assert.equal(status.redirect, '/login');
    assert.equal(typeof status.latencyMs, 'number');
  } finally {
    await server.close();
  }
});

test('an erroring portal is down, not a sign-in gate', async () => {
  const server = await stub(async (request, response) => {
    response.writeHead(502);
    response.end('bad gateway');
  });
  try {
    const client = createOntrakClient({ portalUrl: server.url });
    const status = await client.portalStatus();
    assert.equal(status.state, 'down');
  } finally {
    await server.close();
  }
});

test('a refusal sentence is read from a string detail, a problems list, or an error field', () => {
  assert.equal(refusalSentence({ detail: ' no such user ' }, 'fallback'), 'no such user');
  assert.equal(refusalSentence({ detail: { problems: ['one', 'two'] } }, 'fallback'), 'one; two');
  assert.equal(refusalSentence({ problems: ['only'] }, 'fallback'), 'only');
  assert.equal(refusalSentence({ error: 'down' }, 'fallback'), 'down');
  assert.equal(refusalSentence(null, 'fallback'), 'fallback');
});

test('an account row never carries a credential field, whatever OnTrak sent', () => {
  const row = accountView({ id: '9', username: 'sam', role: 'analyst', active: undefined, password: 'hunter2' });
  assert.equal(row.id, 9);
  assert.equal(row.role, 'ANALYST');
  assert.equal(row.active, true);
  assert.equal('password' in row, false);
});
