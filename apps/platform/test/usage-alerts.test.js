/**
 * Text allowance warnings: one per line, per rung, per month.
 *
 * The count itself is proved next door (ai-number-usage). These tests pin the
 * warning built on it: nothing is sent below the rung, a line that jumps past
 * both rungs gets one email rather than two, a restart does not re-send it, a
 * failed delivery is retried, and the next month is a new allowance.
 *
 *   npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.NODE_ENV = 'test';
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'telno-usage-alerts-'));
process.env.SESSION_SECRET = 'test-only-session-secret';
process.env.USAGE_ALERT_PERCENT = '80';

const { db_, newId } = await import('../src/db/index.js');
const { seedCommerce } = await import('../src/lib/subscriptions.js');
const { runUsageAlertSweep, alertHistory } = await import('../src/lib/usage-alerts.js');
const { usageWindow } = await import('../src/lib/ai-number-usage.js');

seedCommerce();
// A ten-text allowance keeps the fixtures readable: 8 of 10 is the low rung,
// 10 of 10 is the allowance used up.
db_.run("UPDATE plans SET included_messages = 10 WHERE slug = 'ai-numbers'");

const accountId = newId('acc_');
db_.run(
  'INSERT INTO accounts (id, email, name, password_hash, role, account_kind) VALUES (?, ?, ?, ?, ?, ?)',
  [accountId, 'meter@example.test', 'Meter Co', 'x', 'owner', 'customer']
);

const { start, end } = usageWindow();
const thisMonth = new Date(Date.parse(start) + 3_600_000).toISOString();
const nextMonth = new Date(Date.parse(start) + 32 * 86_400_000).toISOString();

function makeLine(label, e164) {
  const numberId = newId('num_');
  db_.run("INSERT INTO numbers (id, e164, status, account_id) VALUES (?, ?, 'active', ?)", [
    numberId,
    e164,
    accountId,
  ]);
  db_.run(
    `INSERT INTO voice_agents (id, name, greeting, number_id, status)
     VALUES (?, ?, 'Thanks for calling.', ?, 'active')`,
    [newId('vag_'), label, numberId]
  );
  const addTexts = (count, { direction = 'outbound', sentAt = thisMonth } = {}) => {
    for (let index = 0; index < count; index += 1) {
      db_.run(
        `INSERT INTO messages (id, channel, direction, number_id, from_e164, to_e164, body, status, sent_at)
         VALUES (?, 'sms', ?, ?, '', '', 'hello', ?, ?)`,
        [newId('msg_'), direction, numberId, direction === 'inbound' ? 'received' : 'sent', sentAt]
      );
    }
  };
  return { numberId, addTexts };
}

const atRung = makeLine('At the rung', '+14135550101');
const usedUp = makeLine('Used up', '+14135550102');
const quiet = makeLine('Quiet', '+14135550103');

atRung.addTexts(7);
atRung.addTexts(1, { direction: 'inbound' }); // inbound texts count too
usedUp.addTexts(10);
quiet.addTexts(3);

const sent = [];
const workingSend = async (message) => {
  sent.push(message);
  return { delivered: true, provider: 'test' };
};

test('a line below the rung is not warned; a line at it is warned once', async () => {
  const result = await runUsageAlertSweep({ reference: new Date(start), send: workingSend });
  assert.equal(result.failed, 0);
  assert.equal(result.sent, 2, 'only the line at 80% and the line at 100% are written to');

  const atRungMail = sent.find((message) => message.to === 'meter@example.test' && message.subject.includes('80%'));
  assert.ok(atRungMail, 'the 80% rung should be announced');
  assert.match(atRungMail.text, /8 of the 10 texts/);
  assert.match(atRungMail.text, /2 left/);
  // The number is named in the message: an account may hold several lines.
  assert.match(atRungMail.subject, /\+1/);
  assert.ok(atRungMail.html.includes('Left this month'), 'the card carries the remaining count');
  assert.ok(!sent.some((message) => message.subject.includes('Quiet')), 'a quiet line is left alone');
});

test('a line that jumps past both rungs gets one email, and a restart sends nothing', async () => {
  const usedUpMail = sent.find((message) => message.subject.includes('allowance used'));
  assert.ok(usedUpMail, 'the used-up line should be announced');
  assert.equal(sent.length, 2, 'one email for the line that passed both rungs, not two');

  const history = alertHistory(usedUp.numberId);
  assert.deepEqual(
    history.map((row) => [row.threshold, row.status]).sort((a, b) => a[0] - b[0]),
    [
      [80, 'covered'],
      [100, 'sent'],
    ]
  );

  const before = sent.length;
  const second = await runUsageAlertSweep({ reference: new Date(start), send: workingSend });
  assert.equal(second.sent, 0, 'the same month must not be warned twice');
  assert.equal(sent.length, before, 'no second email on a restart');
});

test('a new month is a new allowance, so the warning becomes due again', async () => {
  atRung.addTexts(8, { sentAt: nextMonth });
  const before = sent.length;
  const result = await runUsageAlertSweep({ reference: new Date(nextMonth), send: workingSend });
  assert.ok(result.sent >= 1, 'the line over the rung in the new month is warned again');
  const again = sent.slice(before).find((message) => message.subject.includes('80%'));
  assert.ok(again, 'the low rung is announced in the new period');
  assert.equal(
    alertHistory(atRung.numberId).filter((row) => row.status === 'sent' && row.threshold === 80).length,
    2,
    'one warning per month, not one per line'
  );
});

test('a failed delivery writes no record and is retried on the next sweep', async () => {
  // Built here, so the earlier sweeps did not already warn about it.
  const undeliverable = makeLine('Undeliverable', '+14135550104');
  undeliverable.addTexts(9);

  const failing = async () => ({ delivered: false, provider: 'test', error: 'provider_down' });
  const first = await runUsageAlertSweep({ reference: new Date(start), send: failing });
  assert.equal(first.failed, 1);
  assert.equal(alertHistory(undeliverable.numberId).length, 0, 'a send that never landed is not recorded as warned');

  const retry = await runUsageAlertSweep({ reference: new Date(start), send: workingSend });
  assert.equal(retry.sent, 1);
  assert.equal(alertHistory(undeliverable.numberId)[0].status, 'sent');
  assert.equal(alertHistory(undeliverable.numberId)[0].to, 'meter@example.test');
});
