import { randomBytes } from 'node:crypto';
import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { badRequest } from './errors.js';
import { seal, unseal, getSecret } from './vault.js';
import * as stalwart from './stalwart.js';
import { ensureAccountGreetings } from './greetings.js';

/**
 * The customer mailbox: one address per account, every number as an alias.
 *
 *   numbers: (413) 295-1200, (413) 561-2020
 *   mailbox: 4132951200@telno.tel
 *   aliases: 4135612020@telno.tel
 *
 * The address is named after the number the customer holds rather than their
 * login, because the mailbox is for the phone: a caller is told to email the
 * number they already have. A customer who would rather use their own inbox
 * opts out and names a personal address, and can ask for the Telno address
 * later without losing anything.
 */

export const mailboxDomain = () =>
  String(getSecret('MAILBOX_DOMAIN') || config.mail.domain || 'telno.tel').toLowerCase();

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');

/**
 * The number as a person writes it, not as E.164 stores it.
 *
 * A US or Canadian DID is +1 NPA-NXX-XXXX; the mailbox is named after the
 * 10-digit national number, which is the one on the business card.
 */
const localDigits = (value) => {
  const digits = digitsOf(value);
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
};

/** The number a mailbox is named after: the one held longest. */
export function primaryNumber(accountId) {
  return db_.get(
    `SELECT id, e164 FROM numbers
      WHERE account_id = ? AND COALESCE(released_at, '') = ''
      ORDER BY COALESCE(rented_at, created_at), e164
      LIMIT 1`,
    [accountId]
  );
}

const numbersFor = (accountId) =>
  db_.all(
    `SELECT id, e164 FROM numbers
      WHERE account_id = ? AND COALESCE(released_at, '') = ''
      ORDER BY COALESCE(rented_at, created_at), e164`,
    [accountId]
  );

export const mailboxRow = (accountId) =>
  accountId ? db_.get('SELECT * FROM mail_accounts WHERE account_id = ?', [accountId]) : null;

const aliasRows = (mailboxId) =>
  db_.all('SELECT * FROM mail_aliases WHERE mail_account_id = ? ORDER BY address', [mailboxId]);

/** The address, whether or not the server has it yet. */
export function addressFor(accountId) {
  const row = mailboxRow(accountId);
  if (row) return row.address;
  const number = primaryNumber(accountId);
  return number ? `${localDigits(number.e164)}@${mailboxDomain()}` : '';
}

/** Staff share one internal inbox; their extension is the alias into it. */
export const staffMailboxAddress = () => `staff@${mailboxDomain()}`;

/** The extension alias a staff line has inside the staff inbox. */
export const staffMailboxAlias = (extension) => {
  const value = String(extension ?? '').trim();
  return /^\d{2,10}$/.test(value) ? `${value}@${mailboxDomain()}` : '';
};

/**
 * The account address a line shows, derived rather than typed.
 *
 * A customer's mailbox is named after the DID they bought; nobody picks it. A
 * staff line uses the shared staff inbox and the extension as its alias. Both
 * answers come from the number and the account, never from a field an operator
 * could get wrong.
 */
export function mailboxAddressForLine(line) {
  if (!line) return '';
  if (!line.account_id) return staffMailboxAddress();
  const account = db_.get('SELECT account_kind FROM accounts WHERE id = ?', [line.account_id]);
  if ((account?.account_kind || 'staff') !== 'customer') return staffMailboxAddress();
  const row = mailboxRow(line.account_id);
  if (row?.mode === 'telno' && row.address) return row.address;
  return addressFor(line.account_id);
}

export function mailboxView(row, account = null) {
  if (!row) {
    const number = account ? primaryNumber(account.id) : null;
    return {
      assigned: false,
              address: number ? `${localDigits(number.e164)}@${mailboxDomain()}` : '',
      domain: mailboxDomain(),
      mode: 'telno',
      status: 'none',
      personalEmail: '',
      aliases: [],
      canAssign: !!number,
      configured: stalwart.configured(),
      webmailUrl: config.mail.webmailUrl,
      lastError: '',
      password: '',
    };
  }
  return {
    assigned: true,
    address: row.address,
    domain: row.domain,
    mode: row.mode,
    status: row.status,
    personalEmail: row.personal_email || '',
    aliases: aliasRows(row.id).map((alias) => alias.address),
    canAssign: true,
    configured: stalwart.configured(),
    webmailUrl: config.mail.webmailUrl,
    lastError: row.last_error || '',
    // The customer's own credential, sealed with the platform's vault key.
    password: row.password_cipher ? unseal(row.password_cipher) : '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export const mailboxViewFor = (account) => mailboxView(mailboxRow(account?.id), account);

/**
 * Which address gets the mail: the Telno mailbox unless the customer opted out,
 * in which case the personal address they gave.
 */
export function deliveryEmail(account) {
  if (!account) return '';
  const row = mailboxRow(account.id);
  if (!row) return account.email || '';
  if (row.mode === 'personal') return row.personal_email || account.email || '';
  return row.address || account.email || '';
}

/**
 * The contact address is the account's, on every line it owns.
 *
 * The mailbox is where mail is read; `deliveryEmail` already answers that.
 * Voicemail notifications and notices go to the address on the account, so a
 * change made once is a change everywhere — which is what the console promises.
 */
function pointLinesAt(accountId, email) {
  if (!accountId || !email) return;
  db_.run('UPDATE extensions SET email = ?, updated_at = ? WHERE account_id = ?', [email, now(), accountId]);
}

function writeAliases(mailboxId, numbers, primaryE164) {
  db_.run('DELETE FROM mail_aliases WHERE mail_account_id = ?', [mailboxId]);
  for (const number of numbers) {
    if (localDigits(number.e164) === localDigits(primaryE164)) continue;
    db_.run(
      `INSERT OR REPLACE INTO mail_aliases (address, mail_account_id, number_id, created_at) VALUES (?, ?, ?, ?)`,
      [`${localDigits(number.e164)}@${mailboxDomain()}`, mailboxId, number.id, now()]
    );
  }
}

/**
 * Create (or repair) the account's mailbox.
 *
 * Without Stalwart credentials the mailbox is still recorded as pending, with
 * the address shown to the customer and the reason shown to the operator: the
 * platform is ready, the server has simply not been connected yet.
 */
export async function assignMailbox(account, { localPart = '' } = {}) {
  if (!account?.id) throw badRequest('An account is required');
  const existing = mailboxRow(account.id);
  if (existing?.mode === 'telno' && existing.status === 'active') {
    return mailboxView(existing, account);
  }
  const number = primaryNumber(account.id);
  const wanted = localDigits(localPart) || (number ? localDigits(number.e164) : '');
  if (!/^[0-9]{2,15}$/.test(wanted)) {
    throw badRequest('A mailbox is named after a number; add a number to this account first');
  }
  const domain = mailboxDomain();
  const address = `${wanted}@${domain}`;
  const password = randomBytes(12).toString('base64url');
  const id = existing?.id || newId('mail_');
  const stamp = now();

  db_.run(
    `INSERT INTO mail_accounts (id, account_id, address, local_part, domain, mode, status, password_cipher, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'telno', 'pending', ?, ?, ?)
     ON CONFLICT (account_id) DO UPDATE SET
       address = excluded.address, local_part = excluded.local_part, domain = excluded.domain,
       mode = 'telno', status = 'pending', password_cipher = excluded.password_cipher,
       last_error = '', updated_at = excluded.updated_at`,
    [id, account.id, address, wanted, domain, seal(password), stamp, stamp]
  );
  const numbers = numbersFor(account.id);
  writeAliases(id, numbers, numbers[0]?.e164 || '');
  // Contact stays the account address; the mailbox is where mail is read.
  pointLinesAt(account.id, account.email || address);

  if (stalwart.configured()) {
    try {
      const made = await stalwart.ensureMailbox({
        localPart: wanted,
        password,
        displayName: account.company || account.name || address,
        aliases: numbers.slice(1).map((row) => ({ localPart: localDigits(row.e164) })),
        domainName: domain,
      });
      db_.run(
        `UPDATE mail_accounts SET status = 'active', provider_id = ?, password_cipher = ?, last_error = '', updated_at = ? WHERE id = ?`,
        // A mailbox the identity provider signs in keeps no password here, so
        // the portal does not offer one that the mail server would refuse.
        [String(made.id || ''), made.externalDirectory ? '' : seal(password), now(), id]
      );
    } catch (error) {
      db_.run(`UPDATE mail_accounts SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?`, [
        String(error.message).slice(0, 400),
        now(),
        id,
      ]);
    }
  } else {
    db_.run(`UPDATE mail_accounts SET last_error = ?, updated_at = ? WHERE id = ?`, [
      'The Stalwart admin credentials are not set yet',
      now(),
      id,
    ]);
  }

  // A greeting is the mailbox's voice; a new number should already have one.
  await ensureAccountGreetings(account.id).catch(() => []);
  return mailboxView(mailboxRow(account.id), account);
}

/**
 * Keep the mailbox in step with the numbers the account holds: an alias for a
 * new number, the alias removed when it is released, and a greeting for the
 * line that answers it.
 */
export async function syncMailboxNumbers(accountId) {
  if (!accountId) return null;
  const row = mailboxRow(accountId);
  if (!row) {
    const account = db_.get('SELECT * FROM accounts WHERE id = ?', [accountId]);
    if (!account) return null;
    try {
      return await assignMailbox(account);
    } catch {
      return null;
    }
  }
  if (row.mode !== 'telno') return mailboxView(row, null);
  const numbers = numbersFor(accountId);
  writeAliases(row.id, numbers, numbers[0]?.e164 || '');
  // A line that moved to this account still names the old account's address;
  // its contact address follows this account, not the inbox it came from.
  const account = db_.get('SELECT email FROM accounts WHERE id = ?', [accountId]);
  pointLinesAt(accountId, account?.email || row.address);
  if (stalwart.configured() && row.provider_id) {
    try {
      await stalwart.setAliases(
        row.provider_id,
        numbers.slice(1).map((number) => ({ localPart: localDigits(number.e164) })),
        row.domain
      );
      db_.run(`UPDATE mail_accounts SET status = 'active', last_error = '', updated_at = ? WHERE id = ?`, [now(), row.id]);
    } catch (error) {
      db_.run(`UPDATE mail_accounts SET last_error = ?, updated_at = ? WHERE id = ?`, [
        String(error.message).slice(0, 400),
        now(),
        row.id,
      ]);
    }
  }
  await ensureAccountGreetings(accountId).catch(() => []);
  return mailboxView(mailboxRow(accountId), null);
}

/** Opt out: keep using the customer's own inbox. The Telno mailbox is kept. */
export async function optOut(account, personalEmail) {
  const email = String(personalEmail || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) throw badRequest('A personal email address is required to opt out');
  let row = mailboxRow(account.id);
  const stamp = now();
  if (!row) {
    const number = primaryNumber(account.id);
    const localPart = number ? localDigits(number.e164) : digitsOf(account.id);
    db_.run(
      `INSERT INTO mail_accounts (id, account_id, address, local_part, domain, mode, personal_email, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'personal', ?, 'none', ?, ?)`,
      [newId('mail_'), account.id, `${localPart}@${mailboxDomain()}`, localPart, mailboxDomain(), email, stamp, stamp]
    );
  } else {
    db_.run(`UPDATE mail_accounts SET mode = 'personal', personal_email = ?, updated_at = ? WHERE id = ?`, [
      email,
      stamp,
      row.id,
    ]);
  }
  // Voicemail notifications now go where the customer reads mail.
  db_.run(
    `UPDATE extensions SET email = ?, updated_at = ? WHERE account_id = ? AND lower(email) <> lower(?)`,
    [email, stamp, account.id, email]
  );
  return mailboxView(mailboxRow(account.id), account);
}

/** Back on the Telno address, creating the mailbox now if it never existed. */
export async function useTelnoAddress(account) {
  const row = mailboxRow(account.id);
  if (row?.mode === 'telno' && row.status === 'active') {
    pointLinesAt(account.id, account.email || row.address);
    return mailboxView(row, account);
  }
  return assignMailbox(account);
}

export async function setMailboxPassword(account) {
  const row = mailboxRow(account.id);
  if (!row?.provider_id) throw badRequest('This mailbox does not exist on the mail server yet');
  const password = randomBytes(12).toString('base64url');
  await stalwart.changePassword(row.provider_id, password);
  db_.run(`UPDATE mail_accounts SET password_cipher = ?, updated_at = ? WHERE id = ?`, [seal(password), now(), row.id]);
  return mailboxView(mailboxRow(account.id), account);
}
