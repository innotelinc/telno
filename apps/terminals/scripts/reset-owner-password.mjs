#!/usr/bin/env node
/**
 * Reset the Telno platform owner's password — and prove the new one works.
 *
 * A reset that only claims to have worked is worse than none: the next thing an
 * operator does is try to sign in, and if that fails they are locked out of their
 * own platform with no way to tell whether the reset or the session was at fault.
 * So this tool has one job, in two halves:
 *
 *   1. set the hash on the box, through the app's own `hashPassword`, inside the
 *      running container — so no second implementation of the scheme can drift
 *      from the one that verifies it;
 *   2. sign in with the new password twice, against the container's own loopback
 *      address and against the public hostname, then make the dashboard's first
 *      call with the token. Only then does it report success.
 *
 * The password never appears in a command line or in this file, and is piped over
 * stdin to the box. It is printed only when this tool generated it.
 *
 *   node scripts/reset-owner-password.mjs --generate
 *   node scripts/reset-owner-password.mjs --password-file ./new-password.txt
 *   node scripts/reset-owner-password.mjs --ask
 *
 * Environment (all optional; these are the defaults):
 *   TELNO_PLATFORM_HOST       the Incus host, `i4`                192.168.1.54
 *   TELNO_PLATFORM_USER       ssh user                           root
 *   TELNO_PLATFORM_PORT       ssh port                           22
 *   TELNO_PLATFORM_INCUS      Incus container on that host       telno (blank = none)
 *   TELNO_PLATFORM_CONTAINER  docker container inside it         telno
 *   TELNO_PLATFORM_SSH_PASSWORD  ssh password; absent means key auth
 *   TELNO_PLATFORM_LOCAL      the container's own address        http://127.0.0.1:8080
 *   TELNO_PUBLIC_URL          the way a person reaches it        https://telno.services
 *   TELNO_OWNER_EMAIL         the account to reset               admin@innotel.us
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout, stderr } from 'node:process';

const env = {
  host: process.env.TELNO_PLATFORM_HOST || '192.168.1.54',
  user: process.env.TELNO_PLATFORM_USER || 'root',
  port: process.env.TELNO_PLATFORM_PORT || '22',
  // Since 2026-10-31 the platform is a docker container inside the Incus
  // container `telno` on the hypervisor host `i4`, so ssh lands on the host and
  // every platform command takes a second hop. Blank to talk to docker directly.
  incus: process.env.TELNO_PLATFORM_INCUS ?? 'telno',
  container: process.env.TELNO_PLATFORM_CONTAINER || 'telno',
  // A password here reaches ssh through its askpass helper, which keeps it out
  // of argv; with none set the tool expects a key, exactly as before.
  sshPassword: process.env.TELNO_PLATFORM_SSH_PASSWORD || '',
  local: process.env.TELNO_PLATFORM_LOCAL || 'http://127.0.0.1:8080',
  publicUrl: process.env.TELNO_PUBLIC_URL || 'https://telno.services',
  email: (process.env.TELNO_OWNER_EMAIL || 'admin@innotel.us').toLowerCase(),
};

const MIN_LENGTH = 12;
const MAX_LENGTH = 200;

const USAGE = `
Reset the Telno platform owner's password, then prove it works.

  node scripts/reset-owner-password.mjs --generate
  node scripts/reset-owner-password.mjs --ask
  node scripts/reset-owner-password.mjs --password-file ./new-password.txt

  --email <address>   account to reset   (default ${env.email})
  --generate          make a strong one and print it once
  --ask               type it at a hidden prompt
  --password-file     read it from a file, so it never lands in shell history

Target machine: ${env.user}@${env.host}${env.incus ? `, incus ${env.incus}` : ''}, container ${env.container}.
Verified against ${env.local} and ${env.publicUrl}.
`;

function fail(message, code = 1) {
  stderr.write(`reset: ${message}\n`);
  process.exit(code);
}

function parseArgs(argv) {
  const options = { mode: '', email: env.email, passwordFile: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--generate':
        options.mode = 'generate';
        break;
      case '--ask':
        options.mode = 'ask';
        break;
      case '--password-file':
        options.mode = 'file';
        options.passwordFile = argv[++i] ?? '';
        break;
      case '--email':
        options.email = String(argv[++i] ?? '').trim().toLowerCase();
        break;
      case '-h':
      case '--help':
        options.mode = 'help';
        break;
      default:
        fail(`unknown option ${arg} — use --generate, --ask or --password-file <path>`, 2);
    }
  }
  // Generating is the safe default: it cannot be a password an operator reused
  // somewhere else, and it needs no secret on a command line to get going.
  if (!options.mode) options.mode = 'generate';
  return options;
}

/** A password is only useful if it survives the platform's own rule. */
function checkPassword(password) {
  const value = String(password ?? '');
  if (value.length < MIN_LENGTH) {
    fail(`that password is ${value.length} characters; the platform needs at least ${MIN_LENGTH}.`, 3);
  }
  if (value.length > MAX_LENGTH) fail(`that password is longer than ${MAX_LENGTH} characters.`, 3);
  if (/[\p{Cc}]/u.test(value)) fail('that password contains a control character (a newline or a tab).', 3);
  return value;
}

async function askPassword() {
  // Hidden where the terminal supports it: a password typed at a prompt should not
  // be echoed onto a screen someone else may be reading.
  if (stdin.isTTY && stdout.isTTY) {
    stderr.write('New password (not shown): ');
    stdin.setRawMode?.(true);
    let value = '';
    for await (const chunk of stdin) {
      for (const char of String(chunk)) {
        if (char === '\r' || char === '\n') {
          stdin.setRawMode?.(false);
          stdin.pause();
          stderr.write('\n');
          return value;
        }
        if (char === '\u0003') {
          stdin.setRawMode?.(false);
          fail('cancelled.', 130);
        }
        if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
        else value += char;
      }
    }
    return value;
  }
  const rl = createInterface({ input: stdin, output: stderr });
  const answer = await rl.question('New password: ');
  rl.close();
  return answer;
}

/**
 * The half of the job that happens on the platform host.
 *
 * Secrets arrive on stdin; everything else arrives as an argument that is safe in
 * a process list. `set -e` is load-bearing: a failure to write the hash must not be
 * followed by a cheerful verification of a password that was never stored.
 *
 * It runs on the box, but it is read here — one file, no half of the reset living
 * somewhere an operator has to remember to update.
 */
const remoteScript = `
set -eu
EMAIL=$1
PUBLIC=$2
CONTAINER=$3
GENERATE=$4
LOCAL=$5

if [ "$GENERATE" = "1" ]; then
  # 28 characters from the base64 alphabet: long enough that guessing is not a
  # plan, and free of characters a person mangles when they retype it.
  NEW=$(openssl rand -base64 64 | tr -dc 'A-Za-z0-9' | head -c 28)
elif [ -s /tmp/.telno-reset-pw ]; then
  # Pushed in as a file by the Incus branch: incus exec does not reliably
  # forward a pipe, and a password must never become an argument.
  NEW=$(cat /tmp/.telno-reset-pw)
  rm -f /tmp/.telno-reset-pw
else
  NEW=$(cat)
fi

if [ "$(printf %s "$NEW" | wc -c)" -lt 12 ]; then
  echo "reset: password shorter than 12 characters" >&2
  exit 3
fi

printf '%s' "$NEW" | docker exec -i -e RESET_EMAIL="$EMAIL" -w /app "$CONTAINER" node --input-type=module -e '
import { db_ } from "/app/src/db/index.js";
import { hashPassword } from "/app/src/lib/security.js";
const email = (process.env.RESET_EMAIL || "").trim().toLowerCase();
let pw = "";
for await (const chunk of process.stdin) pw += chunk;
if (pw.length < 12) { console.error("reset: password shorter than 12 characters"); process.exit(3); }
const cols = db_.all("PRAGMA table_info(accounts)").map((c) => c.name);
const owner = db_.get("SELECT id FROM accounts WHERE role = ? ORDER BY rowid LIMIT 1", ["owner"]);
if (!owner) { console.error("reset: this platform has no owner account"); process.exit(4); }
const sets = ["email = ?", "password_hash = ?"];
const params = [email, hashPassword(pw)];
// A password changed because it was lost or shared must not leave the old
// sessions working, which is what the token version is for.
if (cols.includes("token_version")) sets.push("token_version = COALESCE(token_version, 0) + 1");
if (cols.includes("updated_at")) { sets.push("updated_at = ?"); params.push(new Date().toISOString()); }
db_.run("UPDATE accounts SET " + sets.join(", ") + " WHERE id = ?", [...params, owner.id]);
'

# Prove the hash works the way a person will use it: sign in, then use the token.
BODY=$(printf '%s' "$NEW" | docker exec -i -e RESET_EMAIL="$EMAIL" -w /app "$CONTAINER" node -e '
let pw = "";
process.stdin.on("data", (c) => { pw += c; });
process.stdin.on("end", () => process.stdout.write(JSON.stringify({ email: process.env.RESET_EMAIL, password: pw })));
')

verify() {
  BASE=$1
  LABEL=$2
  CODE=$(printf '%s' "$BODY" | curl -s -m 25 -o /tmp/telno-reset-login.json -w "%{http_code}" \\
    -H "content-type: application/json" --data-binary @- "$BASE/api/auth/login" || echo 000)
  if [ "$CODE" != "200" ]; then
    echo "reset: $LABEL sign-in failed (HTTP $CODE)" >&2
    rm -f /tmp/telno-reset-login.json
    return 1
  fi
  TOKEN=$(docker exec -i -w /app "$CONTAINER" node -e '
let raw = "";
process.stdin.on("data", (c) => { raw += c; });
process.stdin.on("end", () => {
  try { const body = JSON.parse(raw); process.stdout.write(String(body.token || body.accessToken || "")); }
  catch { process.stdout.write(""); }
});
' < /tmp/telno-reset-login.json)
  if [ -z "$TOKEN" ]; then
    echo "reset: $LABEL sign-in answered without a token" >&2
    rm -f /tmp/telno-reset-login.json
    return 1
  fi
  ME=$(curl -s -m 25 -o /dev/null -w "%{http_code}" -H "authorization: Bearer $TOKEN" "$BASE/api/auth/me")
  # The dashboard's first call. A token that authenticates but cannot read the
  # dashboard is not a working login.
  SYS=$(curl -s -m 25 -o /dev/null -w "%{http_code}" -H "authorization: Bearer $TOKEN" "$BASE/api/systems")
  echo "  $LABEL: sign-in $CODE, session $ME, dashboard $SYS"
  rm -f /tmp/telno-reset-login.json
  [ "$ME" = "200" ] && [ "$SYS" = "200" ]
}

echo "verifying the new password:"
OK=1
verify "$LOCAL" "container" || OK=0
if [ -n "$PUBLIC" ]; then
  verify "$PUBLIC" "public" || OK=0
fi

if [ "$OK" = "1" ]; then
  echo "verified"
  if [ "$GENERATE" = "1" ]; then
    # Printed once, on a line of its own, so an operator can copy it and no one has
    # to go hunting on the box for a file with the secret in it.
    echo "password: $NEW"
  fi
else
  echo "reset: the hash was written but signing in did not work — see above" >&2
  exit 1
fi
`;

function run(command, args, { input = '', extraEnv = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: extraEnv ? { ...process.env, ...extraEnv } : process.env,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', (error) => resolve({ code: -1, out, err: `${err}${error.message}` }));
    child.on('close', (code) => resolve({ code: typeof code === 'number' ? code : 1, out, err }));
    child.stdin.end(input);
  });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.mode === 'help') {
    stdout.write(USAGE);
    return;
  }

  // Also keeps the value safe to pass through a shell: an address with a quote or
  // a dollar sign in it would otherwise change the command it is part of.
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(options.email)) {
    fail(`"${options.email}" is not an email address.`, 2);
  }

  let password = '';
  if (options.mode === 'file') {
    if (!options.passwordFile) fail('--password-file needs a path.', 2);
    try {
      password = checkPassword(readFileSync(options.passwordFile, 'utf8').replace(/\r?\n$/, ''));
    } catch (error) {
      fail(`could not read ${options.passwordFile}: ${error.message}`, 2);
    }
  }
  if (options.mode === 'ask') password = checkPassword(await askPassword());

  const generate = password ? '0' : '1';
  const script = Buffer.from(remoteScript, 'utf8').toString('base64');
  // One command: the script and its arguments must not be separated by `&&`,
  // which would run the script with no arguments and then try to run the
  // email address as a program.
  const args = [
    JSON.stringify(options.email),
    JSON.stringify(env.publicUrl),
    JSON.stringify(env.container),
    generate,
    JSON.stringify(env.local),
  ].join(' ');

  const remote = env.incus
    ? [
      `printf %s '${script}' | base64 -d > /tmp/.telno-reset.sh`,
      `incus file push /tmp/.telno-reset.sh ${env.incus}/tmp/.telno-reset.sh`,
      // stdin carries the password; this is the only command that reads it, and
      // it becomes a file inside the container instead of a nested pipe.
      ...(password ? [`incus file push - ${env.incus}/tmp/.telno-reset-pw`] : []),
      `incus exec ${env.incus} -- sh /tmp/.telno-reset.sh ${args}`,
      'rm -f /tmp/.telno-reset.sh',
      // Only after a successful run, so a failed reset leaves its script behind
      // for the operator to read rather than a tidy but unexplained exit.
      `incus exec ${env.incus} -- rm -f /tmp/.telno-reset.sh /tmp/.telno-reset-pw`,
    ].join(' && ')
    : [
      `printf %s '${script}' | base64 -d > /tmp/.telno-reset.sh`,
      `sh /tmp/.telno-reset.sh ${args}`,
      'rm -f /tmp/.telno-reset.sh',
    ].join(' && ');

  const sshArgs = ['-o', 'StrictHostKeyChecking=accept-new', '-o', 'ConnectTimeout=15'];
  if (!env.sshPassword) sshArgs.push('-o', 'BatchMode=yes');
  sshArgs.push('-p', String(env.port), `${env.user}@${env.host}`, remote);

  // ssh takes its password from an askpass program, so it stays out of argv and
  // away from this process's stdin — which carries the *new* platform password.
  let askpassDir = '';
  let askpass = null;
  if (env.sshPassword) {
    askpassDir = mkdtempSync(join(tmpdir(), 'telno-askpass-'));
    const file = join(askpassDir, 'askpass.sh');
    writeFileSync(file, '#!/bin/sh\nprintf \'%s\\n\' "$TELNO_SSH_PASSWORD"\n', { mode: 0o700 });
    askpass = {
      SSH_ASKPASS: file,
      SSH_ASKPASS_REQUIRE: 'force',
      DISPLAY: process.env.DISPLAY || ':0',
      TELNO_SSH_PASSWORD: env.sshPassword,
    };
  }

  let result;
  try {
    result = await run('ssh', sshArgs, {
      // The new password is the remote script's stdin: never an argument, never logged.
      input: password,
      extraEnv: askpass,
    });
  } finally {
    if (askpassDir) rmSync(askpassDir, { force: true, recursive: true });
  }
  const { code, out, err } = result;

  stdout.write(out);
  if (err.trim()) stderr.write(`${err.trim()}\n`);

  if (code !== 0) {
    if (code === 255) fail(`could not reach ${env.user}@${env.host} over ssh. Nothing was changed.`, 5);
    fail(`the reset did not finish on the platform (exit ${code}).`);
  }

  const generated = out.match(/^password: (.+)$/m);
  stdout.write(
    [
      '',
      generated
        ? `Owner ${options.email} can sign in with the password above. It is shown once and stored nowhere on this machine.`
        : `Owner ${options.email} can sign in with the password you supplied.`,
      // The reset bumps the token version, so an open dashboard is expected to be
      // signed out afterwards. Saying so is the difference between "the fix broke
      // my session" and "the fix is why my old session is gone".
      'Any dashboard still open was signed out by the reset: reload it and sign in again.',
      '',
    ].join('\n'),
  );
}

await main();
