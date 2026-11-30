/**
 * Set a user's password from the command line.
 *
 *   printf '%s' 'the new password' | node server/set-password.js admin
 *   node server/set-password.js admin --file /root/admin.pw
 *   docker exec -i <container> node server/set-password.js admin < admin.pw
 *
 * There is no HTTP route for changing a password without the current one, on
 * purpose: an unauthenticated reset endpoint is an account takeover. This runs on
 * the host that holds the database instead, hashes with the same scrypt routine
 * the login uses, and refuses to print the password anywhere.
 *
 * The password never comes in as an argument. An argument is re-parsed by the
 * shell and by the terminal before the process ever sees it — a missing quote, an
 * unescaped `$` or `!`, a character the line discipline swallowed — and it is
 * readable in `ps` while the command runs. stdin and --file carry the bytes
 * unchanged, which is the whole difference between a reset and a credential
 * nobody knows. One trailing newline is dropped so `echo` and an editor's file
 * both work; every other byte is taken literally.
 *
 * It also proves the hash it just wrote: the row is read back and checked with
 * verifyPassword() against the password as read. A password that changed on the
 * way here hashes to a string nobody knows, and without that check the command
 * printed "Password set" while every sign-in returned 401. The previous hash is
 * put back on a mismatch, because an account nobody can enter is worse than a
 * failed command.
 */
import { readFileSync } from 'node:fs';
import { getDb, ensureSchema } from './db.js';
import { hashPassword, verifyPassword } from './auth.js';

const USAGE = `Usage: node server/set-password.js <username> [--file <path>]

The password is read from stdin, or from the file named by --file. It is not
accepted as an argument, where a shell can alter it and ps can read it.

  printf '%s' 'the new password' | node server/set-password.js admin
  node server/set-password.js admin --file /root/admin.pw
  docker exec -i <container> node server/set-password.js admin < admin.pw`;

const [username, ...rest] = process.argv.slice(2);
const fileFlag = rest.indexOf('--file');
const file = fileFlag === -1 ? null : rest[fileFlag + 1];
const leftovers = fileFlag === -1
  ? rest
  : rest.filter((_, index) => index !== fileFlag && index !== fileFlag + 1);

// A second positional argument is the old form. Refusing it is not pedantry: it
// is the form whose quoting is what put an unknown password into the database.
if (!username || leftovers.length || (fileFlag !== -1 && !file)) {
  console.error(USAGE);
  process.exit(2);
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

function readPassword() {
  if (file) {
    try {
      return readFileSync(file, 'utf8');
    } catch (err) {
      console.error(`Cannot read ${file}: ${err.message}`);
      process.exit(2);
    }
  }
  if (process.stdin.isTTY) {
    // A terminal echoes what is typed and yields nothing until EOF, so reading
    // here would show the password on screen and wait forever. Say what to do.
    console.error('Refusing: no password on stdin.');
    console.error('Pipe it in, pass --file, or run the container with docker exec -i.\n');
    console.error(USAGE);
    process.exit(2);
  }
  return readStdin();
}

// readPassword() is a promise when the password comes from stdin. Awaiting it is
// not decoration: without it String() would hand scrypt the text "[object
// Promise]", which verifies against itself and stores a password nobody typed.
const password = String(await readPassword()).replace(/\r?\n$/, '');

if (!password) {
  console.error(`Refusing: the password read from ${file || 'stdin'} is empty.`);
  process.exit(2);
}
if (password.length < 12) {
  console.error('Refusing: use at least 12 characters.');
  process.exit(2);
}

ensureSchema();
const db = getDb();
const user = db.prepare('SELECT id, username FROM users WHERE username = ?').get(username);
if (!user) {
  const admins = db.prepare('SELECT username FROM users').all().map((row) => row.username);
  console.error(`No user '${username}'. Existing: ${admins.join(', ') || '(none)'}`);
  process.exit(1);
}

const previous = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id)?.password_hash ?? null;
db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(hashPassword(password), user.id);

// Read the row back and prove the password that was supplied is the one that now
// signs in. The hash is not trusted because it was just written: the point is
// that the database agrees with the caller, and a wrong hash is exactly the
// silent failure this command used to have.
const stored = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(user.id);
if (!stored || !verifyPassword(password, stored.password_hash)) {
  if (previous) {
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(previous, user.id);
    console.error(`Refusing: the hash written for '${user.username}' does not verify against the password given. The previous password is back in place.`);
  } else {
    console.error(`Refusing: the hash written for '${user.username}' does not verify against the password given, and there was no previous password to restore.`);
  }
  console.error('Nothing was changed. Check the file or the pipe the password came from: the bytes must arrive exactly as intended.');
  process.exit(1);
}

// Sessions are signed with the server secret, not the password, so existing
// sessions stay valid; say so rather than implying they were revoked.
console.log(`Password set and verified for '${user.username}'. Existing sessions stay signed in until they expire.`);
