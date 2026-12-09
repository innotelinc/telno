#!/usr/bin/env node
/**
 * Sign in to the Telno platform, look at its inventory, and mint a device token.
 *
 * The platform issues a device's check-in token exactly once, from
 * `POST /api/devices/:id/rotate-token`, behind an owner session. There was no way
 * to get one from this repo, which is why a console's `TELNO_DEVICE_TOKEN` was
 * rejected as "not recognised": it was a string, not a token the platform had ever
 * stored.
 *
 * Usage:
 *   node scripts/telno-device-token.mjs list
 *   node scripts/telno-device-token.mjs rotate <serial-or-id> [--write ht802/.env]
 *
 * Credentials come from the environment or a console's `.env`:
 *   TELNO_URL, TELNO_USERNAME, TELNO_PASSWORD
 *
 * The token is never printed. With --write it is written into that `.env` as
 * TELNO_DEVICE_TOKEN; without it, only its length and the device it belongs to are
 * reported, so a run in a shared terminal cannot leak it.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const readEnvFile = (path) => {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
  }
  return out;
};

/** Fill in whatever the environment does not already say, from the consoles' files. */
const settings = (() => {
  const files = ['hub/.env', 'ht802/.env', 'dp750/.env', '.env'].map((rel) => readEnvFile(resolve(ROOT, rel)));
  const fromFiles = Object.assign({}, ...files.reverse());
  const pick = (key) => process.env[key] || fromFiles[key] || '';
  return {
    url: pick('TELNO_URL').replace(/\/+$/, ''),
    username: pick('TELNO_USERNAME'),
    password: pick('TELNO_PASSWORD'),
  };
})();

const die = (message, code = 1) => {
  console.error(message);
  process.exit(code);
};

if (!settings.url) die('TELNO_URL is not set. Point it at the platform, e.g. http://192.168.1.95:8080');
if (!settings.username || !settings.password) {
  die(
    'TELNO_USERNAME and TELNO_PASSWORD are required: the platform authenticates a console with an owner\n'
    + 'session (POST /api/auth/login), not with an API key. Put them in the console .env files, or export\n'
    + 'them for one run.'
  );
}

async function signIn() {
  const response = await fetch(`${settings.url}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ username: settings.username, password: settings.password }),
  });
  const text = await response.text();
  if (!response.ok) die(`The platform refused the sign-in (HTTP ${response.status}): ${text.slice(0, 200)}`);
  const cookie = (response.headers.getSetCookie?.() ?? []).map((entry) => String(entry).split(';')[0]).join('; ');
  if (!cookie) die('The platform accepted the sign-in but issued no session cookie.');
  return cookie;
}

const [command, target] = process.argv.slice(2);
const writeIndex = process.argv.indexOf('--write');
const writeTo = writeIndex > -1 ? process.argv[writeIndex + 1] : '';

const cookie = await signIn();

if (!command || command === 'list') {
  const response = await fetch(`${settings.url}/api/devices`, { headers: { accept: 'application/json', cookie } });
  const text = await response.text();
  if (!response.ok) die(`The platform refused the inventory read (HTTP ${response.status}): ${text.slice(0, 200)}`);
  const rows = JSON.parse(text)?.devices ?? [];
  if (!rows.length) console.log('The inventory has no devices.');
  for (const row of rows) {
    console.log([
      String(row.id ?? '').slice(0, 8).padEnd(9),
      String(row.mac ?? '').padEnd(14),
      String(row.model ?? '').padEnd(10),
      String(row.status ?? '').padEnd(9),
      String(row.extension ?? '-').padEnd(6),
      row.last_seen_at ?? 'never',
    ].join(' '));
  }
  process.exit(0);
}

if (command === 'rotate') {
  if (!target) die('Name the device to rotate: a serial, a MAC, or the id shown by `list`.');
  const listResponse = await fetch(`${settings.url}/api/devices`, { headers: { accept: 'application/json', cookie } });
  const rows = JSON.parse(await listResponse.text())?.devices ?? [];
  const wanted = target.replace(/[^0-9a-f]/gi, '').toUpperCase();
  const row = rows.find((entry) => String(entry.id) === target)
    ?? rows.find((entry) => String(entry.serial ?? '').toUpperCase() === target.toUpperCase())
    ?? rows.find((entry) => String(entry.mac ?? '').replace(/[^0-9a-f]/gi, '').toUpperCase() === wanted);
  if (!row) die(`No device matches "${target}". Run \`list\` to see the inventory.`);

  const response = await fetch(`${settings.url}/api/devices/${row.id}/rotate-token`, {
    method: 'POST',
    headers: { accept: 'application/json', cookie },
  });
  const text = await response.text();
  if (!response.ok) die(`The platform refused the rotation (HTTP ${response.status}): ${text.slice(0, 200)}`);
  const token = JSON.parse(text)?.token ?? '';
  if (!token) die('The platform rotated the token but returned none in the body.');

  if (!writeTo) {
    console.log(`Rotated the token for ${row.mac ?? row.serial} (${token.length} characters).`);
    console.log('It is shown once by the platform, so pass --write <console>/.env to store it.');
    process.exit(0);
  }

  const file = resolve(ROOT, writeTo);
  const current = readEnvFile(file);
  const lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  const filtered = lines.filter((line) => !/^\s*TELNO_DEVICE_TOKEN\s*=/.test(line));
  while (filtered.length && filtered[filtered.length - 1] === '') filtered.pop();
  filtered.push(`TELNO_DEVICE_TOKEN=${token}`, '');
  writeFileSync(file, filtered.join('\n'), 'utf8');
  console.log(`Rotated the token for ${current.mac ?? row.mac ?? row.serial} and wrote TELNO_DEVICE_TOKEN into ${writeTo}.`);
  console.log('Restart that console for the new token to be used.');
  process.exit(0);
}

die(`Unknown command "${command}". Use list or rotate.`);
