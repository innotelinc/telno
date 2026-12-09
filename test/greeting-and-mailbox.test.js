/**
 * A customer line is normally its DID, and its mailbox is normally that DID.
 *
 * These are the rules that connect the three things a customer number now has:
 * an extension up to ten digits, a spoken greeting on the switch, and one email
 * address named after the number with the other numbers as aliases.
 *
 *   npm test
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'telno-greeting-mail-'));
process.env.NODE_ENV = 'test';
process.env.DATA_DIR = dataDir;
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.ASTERISK_CONFIG_DIR = join(dataDir, 'asterisk');
process.env.ASTERISK_SPOOL_DIR = join(dataDir, 'spool');
process.env.ONBOARDING_REQUIRED = 'false';
// No endpoint and no credentials: the offline path is what a fresh install has.
process.env.TTS_URL = '';
process.env.STALWART_ADMIN_USER = '';
process.env.STALWART_ADMIN_PASSWORD = '';

const { db_ } = await import('../src/db/index.js');
const { insertExtension } = await import('../src/lib/extensions.js');
const { defaultGreeting, greetingPath, greetingView, hasGreeting } = await import('../src/lib/greetings.js');
const { addressFor, assignMailbox, deliveryEmail, mailboxRow, optOut, primaryNumber } = await import(
  '../src/lib/mail-accounts.js'
);

after(() => db_.run('DELETE FROM accounts'));

db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  ['acc_mail_test', 'grandma@example.test', 'Grandma', 'x', 'owner', 'customer']
);
db_.run('UPDATE accounts SET company = ? WHERE id = ?', ['Grandmas Place Inc', 'acc_mail_test']);
db_.run(
  `INSERT INTO numbers (id, e164, national, account_id, status) VALUES (?, ?, ?, ?, 'active')`,
  ['num_mail_1', '+14132951200', '4132951200', 'acc_mail_test']
);
db_.run(
  `INSERT INTO numbers (id, e164, national, account_id, status) VALUES (?, ?, ?, ?, 'active')`,
  ['num_mail_2', '+14135612020', '4135612020', 'acc_mail_test']
);

test('an extension is 2 to 10 digits, so a DID can be the extension', () => {
  const line = insertExtension({
    extension: '4132951200',
    displayName: 'Reception',
    accountId: 'acc_mail_test',
    numberId: 'num_mail_1',
  });
  assert.equal(line.extension, '4132951200');
  assert.throws(() => insertExtension({ extension: '12345678901', displayName: 'Too long' }), /2 to 10 digits/);
  assert.throws(() => insertExtension({ extension: '1', displayName: 'Too short' }), /2 to 10 digits/);
});

test('the default greeting names the business on the line', () => {
  const line = db_.get('SELECT * FROM extensions WHERE extension = ?', ['4132951200']);
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_mail_test']);
  // The line has its own name, and that is more useful to a caller than the
  // company name on the account.
  assert.equal(
    defaultGreeting(line, account),
    'You have reached Reception. Please leave a message after the tone.'
  );
  // The path is the mailbox folder Asterisk reads, under the shared spool.
  assert.equal(
    greetingPath(line.extension, 'unavail'),
    join(dataDir, 'spool', 'voicemail', 'default', '4132951200', 'unavail.wav')
  );
  assert.equal(hasGreeting(line.extension), false);
});

test('a mailbox is the first number, and every other number is an alias', async () => {
  assert.equal(primaryNumber('acc_mail_test').e164, '+14132951200');
  assert.equal(addressFor('acc_mail_test'), '4132951200@telno.tel');

  // Without Stalwart credentials the mailbox is recorded and shown as pending,
  // not lost: the address is what the customer will have once it is connected.
  const mailbox = await assignMailbox(db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_mail_test']));
  assert.equal(mailbox.address, '4132951200@telno.tel');
  assert.equal(mailbox.status, 'pending');
  assert.deepEqual(mailbox.aliases, ['4135612020@telno.tel']);
  assert.match(mailbox.password, /^[A-Za-z0-9_-]{10,}$/);
  assert.equal(mailboxRow('acc_mail_test').address, '4132951200@telno.tel');
});

test('a generated default is not mistaken for a custom greeting', () => {
  const line = db_.get('SELECT * FROM extensions WHERE extension = ?', ['4132951200']);
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_mail_test']);
  // The default text is stored on the row so a panel can show it; the flag is
  // what says a person did not write it. A rename therefore refreshes it.
  db_.run('UPDATE extensions SET greeting_unavail = ?, greeting_unavail_custom = 0 WHERE id = ?', [
    defaultGreeting(line, account),
    line.id,
  ]);
  const fresh = db_.get('SELECT * FROM extensions WHERE id = ?', [line.id]);
  assert.equal(greetingView(fresh, account).customUnavailable, false);
  db_.run('UPDATE extensions SET greeting_unavail = ?, greeting_unavail_custom = 1 WHERE id = ?', [
    'Ask for the front desk.',
    line.id,
  ]);
  assert.equal(
    greetingView(db_.get('SELECT * FROM extensions WHERE id = ?', [line.id]), account).customUnavailable,
    true
  );
});

test('the line carries the account contact address, not the mailbox name', () => {
  const line = db_.get('SELECT * FROM extensions WHERE extension = ?', ['4132951200']);
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_mail_test']);
  // The console promises that changing the contact email changes it everywhere;
  // a line therefore keeps the account's address, while mail is still read in
  // the mailbox named after the DID.
  assert.equal(line.email, account.email);
  assert.equal(deliveryEmail(account), '4132951200@telno.tel');
});

test('opting out routes mail to the personal address, and the address is kept', async () => {
  const account = db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_mail_test']);
  const mailbox = await optOut(account, 'me@example.test');
  assert.equal(mailbox.mode, 'personal');
  assert.equal(mailbox.personalEmail, 'me@example.test');
  assert.equal(deliveryEmail(account), 'me@example.test');
  // The Telno address still exists, so opting back in is not a new mailbox.
  assert.equal(mailboxRow('acc_mail_test').address, '4132951200@telno.tel');
  const line = db_.get('SELECT * FROM extensions WHERE extension = ?', ['4132951200']);
  assert.equal(line.email, 'me@example.test');
});

test('a mailbox without a number is refused instead of inventing an address', async () => {
  db_.run(
    'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
    ['acc_no_number', 'nonumber@example.test', 'No Number', 'x', 'owner', 'customer']
  );
  await assert.rejects(
    assignMailbox(db_.get('SELECT * FROM accounts WHERE id = ?', ['acc_no_number'])),
    /add a number to this account first/
  );
});

test('the schema carries the greeting columns on an upgraded database', () => {
  const columns = db_.all('PRAGMA table_info(extensions)').map((column) => column.name);
  for (const name of ['greeting_unavail', 'greeting_busy', 'greeting_voice', 'greeting_updated_at']) {
    assert.ok(columns.includes(name), `${name} should exist`);
  }
  // A read of the schema file itself, to keep a fresh install in step.
  const schema = readFileSync(new URL('../src/db/schema.sql', import.meta.url), 'utf8');
  assert.match(schema, /greeting_unavail/);
  assert.match(schema, /CREATE TABLE IF NOT EXISTS mail_accounts/);
});
