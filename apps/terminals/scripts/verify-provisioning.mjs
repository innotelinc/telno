#!/usr/bin/env node
/**
 * Verify that a settings change actually reaches the handset.
 *
 * The Settings screen saves into the file the handset fetches, and "Send to
 * handset" only proves the handset *accepted* the command: a handset whose Auto
 * Provision is closed answers `ret: ok` and then requests nothing. So a change is
 * only proven twice over — the file was really fetched, and the value the handset
 * reports moved to what the file said.
 *
 * This script saves one key through the console, waits for a real fetch, then reads
 * the key the handset reports. It exits 0 only when both steps happened:
 *
 *   0  the handset fetched the file and now reports the new value
 *   1  the console could not be reached, or the arguments were wrong
 *   2  the handset never fetched the file (Auto Provision closed, or pointed elsewhere)
 *   3  the file was fetched but the handset still reports the old value
 *
 * Nothing is written to the handset directly: the value travels in the file, which is
 * the only mechanism this firmware honours.
 *
 *   node scripts/verify-provisioning.mjs
 *   node scripts/verify-provisioning.mjs --key local_time.time_format --value 1 \
 *     --reported system.localtime.timefmt
 *
 * `--reported` is the handset's own key for the same setting, and defaults to `--key`.
 * The old value is restored afterwards unless `--keep` is given; a key that was not in
 * the file before cannot be removed through the console's API, so it is left in place
 * and the script says so.
 */

import { parseArgs } from 'node:util';

const { values: options } = parseArgs({
  options: {
    base: { type: 'string', default: 'http://127.0.0.1:8787' },
    key: { type: 'string' },
    value: { type: 'string' },
    reported: { type: 'string' },
    expect: { type: 'string' },
    keep: { type: 'boolean', default: false },
    timeout: { type: 'string', default: '45' },
  },
});

const base = options.base.replace(/\/+$/, '');
const say = (message = '') => process.stdout.write(`${message}\n`);
const fail = (message, code) => {
  say(message);
  process.exitCode = code;
};

/** One console call; a non-2xx body is thrown, not printed as if it were an answer. */
async function api(path, body) {
  const response = await fetch(`${base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30000),
  });
  const text = await response.text();
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`${path} answered ${response.status} with something that is not JSON.`);
  }
  if (!response.ok || payload.ok === false) {
    const reason = payload?.error?.message ?? `${response.status} ${response.statusText}`;
    throw new Error(`${path}: ${reason}`);
  }
  return payload;
}

/** The handset's reported values, flattened: `system.localtime.timefmt` -> "1". */
function reportedValues(payload) {
  const flat = {};
  for (const group of payload?.reported?.groups ?? []) {
    for (const field of group.fields ?? []) flat[field.key] = String(field.value ?? '');
  }
  return flat;
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll until `check` returns a value, or the deadline passes. */
async function until(check, timeoutMs, everyMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await check();
    if (answer !== undefined) return answer;
    if (Date.now() >= deadline) return undefined;
    await wait(everyMs);
  }
}

const timeoutMs = Math.max(5, Number(options.timeout) || 45) * 1000;

let before;
try {
  before = await api('/api/settings');
} catch (error) {
  fail(`Cannot read the console at ${base}: ${error.message}`, 1);
}

if (!before) process.exit(1);

const previous = before.lastFetch ?? null;
say(`console    ${base}`);
say(`handset    ${before.lastFetch ? `last fetched ${before.lastFetch.at} from ${before.lastFetch.remote}` : 'has never fetched the file'}`);

// Read-only mode: answer the one question that has to be asked first.
if (!options.key) {
  say('');
  say(
    previous
      ? 'The handset has fetched this console\'s file. Pass --key and --value to prove a change, or watch the Provisioning page for the next one.'
      : 'No fetch has ever been recorded, so no settings change can have reached this handset yet. Enable Auto Provision on the handset and point it at the URL on the Provisioning page.'
  );
  process.exitCode = previous ? 0 : 2;
} else {
  const key = options.key;
  const wanted = options.value ?? '';
  const reportedKey = options.reported ?? key;
  const expected = options.expect ?? wanted;
  if (options.value === undefined) fail('--key needs --value: the script has to know what to save.', 1);

  const saved = before.settings && typeof before.settings === 'object' ? before.settings : {};
  const hadKey = Object.prototype.hasOwnProperty.call(saved, key);
  const oldValue = hadKey ? String(saved[key]) : '';

  say(`saving     ${key} = ${wanted}${hadKey ? ` (was ${oldValue || 'empty'})` : ' (new key)'}`);
  const write = await api('/api/settings', { changes: { [key]: wanted } }).catch((error) => error);
  if (write instanceof Error) {
    fail(`The console refused the save: ${write.message}`, 1);
  } else {
    say(`accepted   autop ${write.autop?.ok ? 'ok' : `failed — ${write.autop?.error ?? 'no reason given'}`}`);

    say(`waiting    up to ${timeoutMs / 1000}s for the handset to request the file`);
    const fetch = await until(async () => {
      const now = await api('/api/settings').catch(() => null);
      const at = now?.lastFetch?.at ?? null;
      return at && at !== (previous?.at ?? null) ? now.lastFetch : undefined;
    }, timeoutMs);

    if (!fetch) {
      say('');
      say('NO_FETCH — the handset accepted the command but never requested the file.');
      say('Nothing about this change can be claimed: Auto Provision is closed on the handset,');
      say('or it is pointed at another URL. See the Provisioning page for the one-time setup.');
      if (hadKey) {
        await api('/api/settings', { changes: { [key]: oldValue } }).catch(() => null);
        say(`Restored ${key} = ${oldValue || 'empty'} in the provisioning file.`);
      } else if (!options.keep) {
        say(`The new key ${key} stayed in the provisioning file: the console's API can only merge, not delete.`);
      }
      process.exitCode = 2;
    } else {
      say(`fetched    ${fetch.at} by ${fetch.remote}`);

      const seen = await until(async () => {
        const now = await api('/api/settings').catch(() => null);
        if (!now) return undefined;
        const current = reportedValues(now)[reportedKey];
        return current === expected ? current : undefined;
      }, 15000, 1500);

      if (hadKey && !options.keep) {
        const back = await api('/api/settings', { changes: { [key]: oldValue } }).catch(() => null);
        if (back) say(`restored   ${key} = ${oldValue || 'empty'} in the provisioning file`);
      } else if (!hadKey && !options.keep) {
        say(`The new key ${key} stayed in the provisioning file: the console's API can only merge, not delete.`);
      }

      say('');
      if (seen !== undefined) {
        say(`APPLIED — the handset fetched the file and now reports ${reportedKey} = ${seen}.`);
        process.exitCode = 0;
      } else {
        const current = reportedValues(await api('/api/settings').catch(() => ({})))[reportedKey];
        say(`FETCHED, NOT APPLIED — the handset fetched the file but reports ${reportedKey} = ${current ?? '(absent)'}.`);
        say('Either the handset keeps this key read-only, or the reported key for it is different:');
        say('check the name with --reported and re-run.');
        process.exitCode = 3;
      }
    }
  }
}
