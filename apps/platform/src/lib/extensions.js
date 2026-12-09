import { randomBytes } from 'node:crypto';
import { db_, newId, now } from '../db/index.js';
import { normalizeNumber } from './e164.js';
import { badRequest, conflict } from './errors.js';

/**
 * Where a call to this line should go instead: an internal extension, or a
 * phone number the switch can dial out.
 *
 * Stored without punctuation because the dialplan treats the value as a dial
 * string. A value that names an existing extension is that line; a short 2–6
 * digit value is another extension (which may not exist yet); anything else has
 * to be a number the platform can normalise, and it is kept as digits so
 * `[internal]` falls through to the carrier route for it.
 */
export function normalizeForwardTarget(raw, ownExtension = '') {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  const known = db_.get('SELECT id FROM extensions WHERE extension = ?', [value]);
  const target = known || /^\d{2,6}$/.test(value) ? value : null;
  const digits = target || (() => {
    const parsed = normalizeNumber(value);
    if (!parsed.ok) throw badRequest('Forward to an extension (2–10 digits) or a phone number');
    return parsed.e164.replace(/\D/g, '');
  })();
  // A line that forwards to itself would ring, then jump straight back to
  // itself: an endless loop instead of an answered call.
  if (ownExtension && digits === String(ownExtension)) {
    throw badRequest('A line cannot forward to itself');
  }
  return digits;
}

/**
 * The registry row's owner follows the line that answers it.
 *
 * Extension 501 saying it answers (413) 295-1200 is not enough if the registry
 * still says the admin holds that number: the portal, the directory and the
 * bill would disagree. The line is the answer, so its account is copied onto
 * the number whenever the two are linked.
 */
export function claimNumber(numberId, accountId) {
  // A staff line with no customer does not take a number away from one.
  if (!numberId || !accountId) return;
  db_.run('UPDATE numbers SET account_id = ?, updated_at = ? WHERE id = ?', [accountId || null, now(), numberId]);
}

/** A number no line answers returns to the pool, unless something else holds it. */
export function releaseNumber(numberId) {
  if (!numberId) return;
  const stillAnswered = db_.get(
    `SELECT 1 AS held FROM extensions WHERE number_id = ?
      UNION SELECT 1 AS held FROM extension_numbers WHERE number_id = ? LIMIT 1`,
    [numberId, numberId]
  );
  if (!stillAnswered) {
    db_.run('UPDATE numbers SET account_id = NULL, updated_at = ? WHERE id = ?', [now(), numberId]);
  }
}

/** Every other number that rings this line, not just the one it presents. */
export const secondaryNumbers = (extensionId) =>
  db_.all(
    `SELECT n.id, n.e164
       FROM extension_numbers en
       JOIN numbers n ON n.id = en.number_id
      WHERE en.extension_id = ?
      ORDER BY n.e164`,
    [String(extensionId ?? '')]
  );

/**
 * The line a number already answers, or null.
 *
 * A DID rings one line. The primary (`extensions.number_id`) and the extra ones
 * (`extension_numbers`) are the same answer to a caller, so the check has to
 * look at both before a number is attached or moved.
 */
export function lineAnswering(numberId) {
  if (!numberId) return null;
  return db_.get(
    `SELECT e.id, e.extension FROM extensions e WHERE e.number_id = ?
      UNION
     SELECT e.id, e.extension
       FROM extension_numbers en JOIN extensions e ON e.id = en.extension_id
      WHERE en.number_id = ?
      LIMIT 1`,
    [numberId, numberId]
  );
}

/**
 * Replace the extra numbers a line answers.
 *
 * The primary number is left alone: it is the caller ID, and removing it is a
 * different action ("remove the direct number"). An extra number that a voice
 * agent owns is refused for the same reason a primary one is — the agent
 * answers it, so a line that claimed it would promise a ring that never comes.
 */
export function setSecondaryNumbers(extensionId, numberIds = [], { accountId = null } = {}) {
  const line = db_.get('SELECT * FROM extensions WHERE id = ?', [extensionId]);
  if (!line) throw badRequest('That line does not exist');
  const ids = [...new Set((numberIds || []).filter(Boolean))];
  for (const numberId of ids) {
    if (numberId === line.number_id) continue;
    const number = db_.get('SELECT e164 FROM numbers WHERE id = ?', [numberId]);
    if (!number) throw badRequest('That number is not in the registry');
    const agent = db_.get(
      `SELECT a.name, n.e164 FROM interview_agents a
         JOIN numbers n ON n.id = a.number_id
        WHERE a.number_id = ? AND a.status = 'active' AND n.released_at IS NULL`,
      [numberId]
    );
    if (agent) {
      throw conflict(`${agent.e164} answers the AI agent "${agent.name}"; a line cannot claim it too`);
    }
    const holder = lineAnswering(numberId);
    if (holder && holder.id !== extensionId) {
      throw conflict(`${number.e164} already answers extension ${holder.extension}`);
    }
  }
  db_.run('DELETE FROM extension_numbers WHERE extension_id = ?', [extensionId]);
  for (const numberId of ids) {
    if (numberId === line.number_id) continue;
    db_.run('INSERT OR IGNORE INTO extension_numbers (extension_id, number_id) VALUES (?, ?)', [
      extensionId,
      numberId,
    ]);
    claimNumber(numberId, accountId ?? line.account_id);
  }
  return secondaryNumbers(extensionId);
}

/**
 * Create a line.
 *
 * One insert, because a line now comes from two directions — the Extensions
 * screen and the first-run setup — and the switch reads this row. A line that
 * differs depending on where it was made is a support call waiting to happen:
 * the same defaults (voicemail on, enabled, a generated SIP secret) have to
 * apply either way.
 */
export function insertExtension({
  extension,
  displayName,
  email = '',
  secret = '',
  voicemail = true,
  dnd = false,
  forwardTo = '',
  enabled = true,
  numberId = null,
  numberIds = [],
  accountId = null,
} = {}) {
  const value = String(extension ?? '').trim();
  if (!/^\d{2,10}$/.test(value)) throw badRequest('An extension is 2 to 10 digits, for example 101 or 4132951200');
  if (db_.get('SELECT id FROM extensions WHERE extension = ?', [value])) {
    throw conflict(`Extension ${value} already exists`);
  }
  // A number that answers an AI agent is not a line's number. The dialplan gives
  // the agent precedence, so attaching it here would promise inbound calls that
  // never ring — and the line's own screen would show a number it cannot answer.
  if (numberId) {
    const agent = db_.get(
      `SELECT a.name, n.e164 FROM interview_agents a
         JOIN numbers n ON n.id = a.number_id
        WHERE a.number_id = ? AND a.status = 'active' AND n.released_at IS NULL`,
      [numberId]
    );
    if (agent) {
      throw conflict(`${agent.e164} answers the AI agent "${agent.name}"; a line cannot claim it too`);
    }
  }
  const password = secret || randomBytes(9).toString('base64url');
  const id = newId('ext_');
  db_.run(
    `INSERT INTO extensions (id, extension, display_name, number_id, email, secret, voicemail, dnd,
                             forward_to, enabled, account_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      value,
      displayName,
      numberId,
      email,
      password,
      voicemail ? 1 : 0,
      dnd ? 1 : 0,
      forwardTo,
      enabled ? 1 : 0,
      accountId,
    ]
  );
  // A new line can be created with every number it should answer, so a customer
  // does not have to be saved twice before their second DID rings.
  if (numberIds?.length) setSecondaryNumbers(id, numberIds, { accountId });
  return db_.get('SELECT * FROM extensions WHERE id = ?', [id]);
}

/**
 * The line a newly bought number rings.
 *
 * A customer may hold more than one line, and buying a second number is how
 * they get one: the new DID becomes that line's number instead of being bolted
 * onto whichever extension happened to exist first. The first number on an
 * account creates line one; every number after it creates the next line, named
 * after the account so the console reads "Acme — line 2" rather than a bare
 * extension.
 */
export function lineForNewNumber({ accountId, email = '', numberId = null, displayName = '' } = {}) {
  if (!accountId) return null;
  const lines = db_.all(
    `SELECT e.id, e.display_name, e.number_id,
            (SELECT COUNT(*) FROM extension_numbers en WHERE en.extension_id = e.id) AS extra
       FROM extensions e
      WHERE e.account_id = ?
      ORDER BY e.extension`,
    [accountId]
  );
  // Onboarding makes a line before a number is bought. That line is where the
  // first number belongs; a second line is only made once one already answers
  // something.
  const empty = lines.length === 1 && !lines[0].number_id && !lines[0].extra ? lines[0] : null;
  if (empty && numberId) {
    db_.run('UPDATE extensions SET number_id = ?, updated_at = ? WHERE id = ?', [numberId, now(), empty.id]);
    claimNumber(numberId, accountId);
    return db_.get('SELECT * FROM extensions WHERE id = ?', [empty.id]);
  }
  const extension = suggestExtension();
  if (!extension) return null;
  const base = String(displayName || email || 'Line').trim() || 'Line';
  return insertExtension({
    extension,
    displayName: lines.length ? `${base} — line ${lines.length + 1}`.slice(0, 80) : base.slice(0, 80),
    email,
    numberId,
    accountId,
  });
}

/** Look a line up the way an operator names it: by its extension number. */
export const extensionByNumber = (extension) =>
  db_.get('SELECT * FROM extensions WHERE extension = ?', [String(extension ?? '').trim()]);

/**
 * The next free extension.
 *
 * A fresh install should offer the number an operator expects to dial — 101 —
 * rather than making them pick one and then discover it is taken. If the 1xx
 * range is full the search continues, and an empty string means there is
 * nothing left to suggest (999 lines is a switch, not a startup).
 */
export function suggestExtension() {
  const taken = new Set(db_.all('SELECT extension FROM extensions').map((row) => String(row.extension)));
  for (let candidate = 101; candidate <= 999; candidate += 1) {
    if (!taken.has(String(candidate))) return String(candidate);
  }
  return '';
}
