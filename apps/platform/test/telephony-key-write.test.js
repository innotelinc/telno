/**
 * The console's key: what a machine credential may do to the switch inventory.
 *
 * The system console signs in with an API key, not an account, because the
 * platform answers a password with 403 now that Cerulean is the only door. It
 * writes extensions and trunks through these routes, so the scope it was minted
 * with has to be the thing that decides: `registry:read` reads, `registry:write`
 * writes, and a revoked key is no key at all. The audit row has to name the key,
 * since there is no email to name.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-key-write-'));
const configDir = join(dataDir, 'asterisk');
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = configDir;
process.env.ASTERISK_RELOAD = 'false';

// The apply writes the switch files; the TLS material is not what this is about.
mkdirSync(join(configDir, 'keys'), { recursive: true });
for (const name of ['telno.crt', 'telno.key']) writeFileSync(join(configDir, 'keys', name), 'test');

const { db_ } = await import('../src/db/index.js');
const { newApiKey } = await import('../src/lib/security.js');
const { installAuth } = await import('../src/plugins/auth.js');
const Fastify = (await import('fastify')).default;
const { errorHandler } = await import('../src/lib/errors.js');
const telephonyRoutes = (await import('../src/routes/telephony.js')).default;

const app = Fastify();
installAuth(app);
app.setErrorHandler(errorHandler);
await app.register(telephonyRoutes, { prefix: '/api' });
after(() => app.close());

/** Mint a key exactly as POST /api/system/keys does, and keep only the secret. */
function mint(label, scope) {
  const { secret, prefix, hash } = newApiKey();
  db_.run('INSERT INTO api_keys (id, label, prefix, key_hash, scope) VALUES (?, ?, ?, ?, ?)', [
    `key_${label}`,
    label,
    prefix,
    hash,
    scope,
  ]);
  return secret;
}

const headers = (key) => ({ 'x-api-key': key });

test('a read key reads the inventory and cannot write it', async () => {
  const key = mint('reader', 'registry:read');

  const read = await app.inject({ method: 'GET', url: '/api/extensions', headers: headers(key) });
  assert.equal(read.statusCode, 200);

  const write = await app.inject({
    method: 'POST',
    url: '/api/extensions',
    headers: headers(key),
    payload: { extension: '701', displayName: 'Front desk' },
  });
  assert.equal(write.statusCode, 403);
  assert.match(JSON.parse(write.payload).error.message, /registry:write/);
  assert.equal(db_.get('SELECT id FROM extensions WHERE extension = ?', ['701']), undefined, 'nothing was written');
});

test('the console key writes the inventory, and the audit names the key', async () => {
  const key = mint('asterisk-console', 'registry:read,registry:write');

  const created = await app.inject({
    method: 'POST',
    url: '/api/extensions',
    headers: headers(key),
    payload: { extension: '701', displayName: 'Front desk', voicemail: false },
  });
  assert.equal(created.statusCode, 201);
  const extension = JSON.parse(created.payload).extension;
  assert.equal(extension.extension, '701');
  assert.equal(extension.displayName, 'Front desk');

  const event = db_.get(
    "SELECT actor, subject FROM events WHERE action = 'telephony.extension_created' ORDER BY id DESC LIMIT 1"
  );
  assert.equal(event.actor, 'asterisk-console', 'a machine has a label, not an email');
  assert.equal(event.subject, '701');

  const deleted = await app.inject({
    method: 'DELETE',
    url: `/api/extensions/${extension.id}`,
    headers: headers(key),
  });
  assert.equal(deleted.statusCode, 200);
  assert.equal(db_.get('SELECT id FROM extensions WHERE id = ?', [extension.id]), undefined);
});

test('a revoked key is refused before it reaches a handler', async () => {
  const key = mint('retired', 'registry:read,registry:write');
  db_.run("UPDATE api_keys SET revoked_at = '2026-12-03T00:00:00.000Z' WHERE label = ?", ['retired']);

  const read = await app.inject({ method: 'GET', url: '/api/extensions', headers: headers(key) });
  assert.equal(read.statusCode, 401);
});
