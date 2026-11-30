/**
 * Set a user's password from the command line.
 *
 *   node server/set-password.js admin 'the new password'
 *   docker exec <container> node server/set-password.js admin 'the new password'
 *
 * There is no HTTP route for changing a password without the current one, on
 * purpose: an unauthenticated reset endpoint is an account takeover. This runs on
 * the host that holds the database instead, hashes with the same scrypt routine
 * the login uses, and refuses to print the password anywhere.
 */
import { getDb, ensureSchema } from './db.js';
import { hashPassword } from './auth.js';

const [username, password] = process.argv.slice(2);

if (!username || !password) {
  console.error("Usage: node server/set-password.js <username> '<new password>'");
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

db.prepare("UPDATE users SET password_hash = ?, updated_at = datetime('now') WHERE id = ?").run(hashPassword(password), user.id);
// Sessions are signed with the server secret, not the password, so existing
// sessions stay valid; say so rather than implying they were revoked.
console.log(`Password set for '${user.username}'. Existing sessions stay signed in until they expire.`);
