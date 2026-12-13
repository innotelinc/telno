import { db_, newId, now } from '../db/index.js';
import { config } from '../config.js';
import { includedMessages, messageUsageByNumber, usageView, usageWindow } from './ai-number-usage.js';
import { topupMessagesByNumber } from './text-topups.js';
import { formatNumber } from './e164.js';
import { usageAlertEmail } from './mail.js';
import { sendEmail } from './channels.js';
import { logEvent } from './audit.js';

/**
 * Tell a customer their AI Number is running out of texts.
 *
 * The allowance is already visible in the portal, but a meter nobody opens is
 * not a warning: a line that quietly runs through its bundle and starts
 * carrying billable texts is a surprise on the invoice. So the platform watches
 * the same count the meter shows and writes once when a line reaches the low
 * rung (80% by default) and once more when the allowance is used up.
 *
 * The sweep is deliberately not tied to sending: inbound texts count too, and a
 * quiet month can cross the line at 3am. It is also not tied to a single
 * threshold — a line that jumps straight past 80% gets the 100% message with
 * the lower rung marked covered, rather than two emails in one sweep.
 */

/** The rung a line is warned at, and the rung it is warned at again. */
export const ALERT_THRESHOLDS = () => {
  const low = Math.min(Math.max(Number(config.billing.usageAlertPercent) || 80, 50), 99);
  return [low, 100];
};

const accountForNumber = (numberId) =>
  db_.get(
    `SELECT a.id, a.email, a.name FROM numbers n
       JOIN accounts a ON a.id = n.account_id
      WHERE n.id = ?`,
    [numberId]
  ) ||
  // A number attached to an extension belongs to the account that owns the
  // extension even when the number row itself was never stamped with an owner.
  db_.get(
    `SELECT a.id, a.email, a.name FROM extensions e
       JOIN accounts a ON a.id = e.account_id
      WHERE e.number_id = ?
      ORDER BY e.created_at
      LIMIT 1`,
    [numberId]
  ) ||
  null;

const alreadyWarned = (numberId, threshold, periodStart) =>
  !!db_.get('SELECT id FROM usage_alerts WHERE number_id = ? AND threshold = ? AND period_start = ?', [
    numberId,
    threshold,
    periodStart,
  ]);

const portalUrl = () => `${String(config.publicUrl || '').replace(/\/+$/, '')}/portal`;

/* ---------------------------------------------------------------- banner -- */

const BANNER_KEY = 'ai_numbers.banner';

/**
 * Whether the on-screen warning is shown at all.
 *
 * The email warnings are the record and always go out; this is the in-product
 * notice, and an operator may turn it off without turning the emails off. The
 * setting is stored the same way the brand is, so it is a row an operator can
 * change rather than a constant a deploy would have to carry.
 */
export function bannerEnabled() {
  const value = db_.get('SELECT value FROM settings WHERE key = ?', [BANNER_KEY])?.value;
  return String(value || 'on') !== 'off';
}

export function saveBannerEnabled(enabled, { actor = '', ip = '' } = {}) {
  db_.run(
    `INSERT INTO settings (key, value) VALUES (?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    [BANNER_KEY, enabled ? 'on' : 'off']
  );
  logEvent({
    actor: actor || 'system',
    action: 'ai_numbers.banner_set',
    subject: enabled ? 'on' : 'off',
    ip,
  });
  return bannerEnabled();
}

/**
 * The banner for one line, or null when there is nothing to say.
 *
 * Filtered on the server so the two consoles cannot disagree about when a line
 * is running low, and so turning the banner off means the client has nothing to
 * render rather than a flag it has to remember to check.
 */
export function usageBanner(view) {
  if (!bannerEnabled() || !view) return null;
  const low = ALERT_THRESHOLDS()[0];
  if (!(view.percent >= low)) return null;
  const usedUp = view.percent >= 100;
  return {
    level: usedUp ? 'used' : 'low',
    threshold: usedUp ? 100 : low,
    percent: view.percent,
    total: view.total,
    allowance: view.allowance,
    remaining: view.remaining,
    message: usedUp
      ? `All ${Number(view.allowance).toLocaleString()} included texts are used this month.`
      : `${Number(view.remaining).toLocaleString()} of ${Number(view.allowance).toLocaleString()} texts left this month (${view.percent}% used).`,
  };
}

/**
 * One pass over every AI Number.
 *
 * `send` is injectable so a test can prove the decision without a mail provider,
 * and `reference` pins the month so the same sweep can be replayed.
 */
export async function runUsageAlertSweep({ actor = 'system', reference = new Date(), send = sendEmail } = {}) {
  const thresholdList = ALERT_THRESHOLDS();
  const summary = { checked: 0, sent: 0, failed: 0, skipped: 0 };
  const allowance = includedMessages(db_.get("SELECT * FROM plans WHERE slug = 'ai-numbers'"));
  if (!allowance) return summary;

  const lines = db_.all(
    `SELECT n.id, n.e164 FROM numbers n
       JOIN voice_agents a ON a.number_id = n.id
      WHERE n.status != 'retired'
      ORDER BY n.e164`
  );
  summary.checked = lines.length;
  if (!lines.length) return summary;

  const usage = messageUsageByNumber(lines.map((row) => row.id), reference);
  // A line that bought extra texts this month has a higher rung to reach; the
  // warning follows the allowance the customer actually has.
  const topups = topupMessagesByNumber(lines.map((row) => row.id), reference);
  const { start, end } = usageWindow(reference);

  for (const line of lines) {
    const lineAllowance = allowance + (topups.get(line.id) || 0);
    const view = usageView(usage.get(line.id), lineAllowance, reference);
    const reached = thresholdList.filter((threshold) => view.percent >= threshold);
    if (!reached.length) continue;
    // A line already warned at its highest rung this month has nothing new to
    // hear; the month rolling over is what makes it due again.
    const highest = reached[reached.length - 1];
    if (alreadyWarned(line.id, highest, start)) continue;

    const owner = accountForNumber(line.id);
    if (!owner?.email) {
      summary.skipped += 1;
      continue;
    }

    const message = usageAlertEmail({
      number: formatNumber(line.e164),
      usage: view,
      threshold: highest,
      resetsOn: end,
      portalUrl: portalUrl(),
      accountName: owner.name || owner.email,
    });

    let delivery;
    try {
      delivery = await send({ to: owner.email, ...message });
    } catch (err) {
      delivery = { delivered: false, provider: 'unknown', error: err.message };
    }
    if (!delivery?.delivered) {
      // No row is written for a failed send: the next sweep sees the same
      // customer still over the rung and tries again. A broken provider may
      // therefore retry each sweep, which is visible in the log.
      summary.failed += 1;
      console.warn(`[usage-alerts] ${line.e164} not delivered to ${owner.email}: ${delivery?.error || delivery?.provider || 'unknown'}`);
      continue;
    }

    // The highest rung is what this message said; any lower rung it passed on
    // the way is recorded too, with a status that keeps the history honest and
    // stops a second email if the count is read again before it moves.
    for (const threshold of reached) {
      db_.run(
        `INSERT OR IGNORE INTO usage_alerts (id, number_id, threshold, period_start, to_email, status, provider, sent_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          newId('ual_'),
          line.id,
          threshold,
          start,
          owner.email,
          threshold === highest ? 'sent' : 'covered',
          delivery.provider || '',
          now(),
        ]
      );
    }
    summary.sent += 1;
    logEvent({
      actor,
      action: 'usage.alert_sent',
      subject: owner.email,
      detail: `${line.e164} at ${view.percent}% of ${lineAllowance} texts (threshold ${highest}%)`,
    });
  }

  return summary;
}

/** Alerts already written for a line, newest first — the console's history. */
export function alertHistory(numberId, limit = 12) {
  return db_
    .all(
      `SELECT threshold, period_start, to_email, status, provider, sent_at
         FROM usage_alerts WHERE number_id = ?
        ORDER BY sent_at DESC, rowid DESC LIMIT ?`,
      [numberId, Math.min(Math.max(Number(limit) || 12, 1), 50)]
    )
    .map((row) => ({
      threshold: row.threshold,
      periodStart: row.period_start,
      to: row.to_email,
      status: row.status,
      provider: row.provider,
      at: row.sent_at,
    }));
}

/**
 * The background sweep, in the same shape as the billing one: once shortly
 * after boot — a restart is how a deploy reaches a line that crossed the rung
 * while the process was down — then on its interval.
 */
export function startUsageAlertSweep() {
  if (!config.billing.usageAlerts) {
    console.log('[usage-alerts] text allowance warnings are disabled');
    return () => {};
  }
  let stopped = false;
  let first = null;
  let timer = null;

  const tick = async () => {
    if (stopped) return;
    try {
      const result = await runUsageAlertSweep();
      if (result.sent || result.failed || result.skipped) {
        console.log(
          `[usage-alerts] ${result.checked} line(s) checked, ${result.sent} warning(s) sent, ` +
            `${result.failed} failed, ${result.skipped} with no owner`
        );
      }
    } catch (err) {
      // A sweep that throws must not take the process down or stop the timer.
      console.error('[usage-alerts] sweep failed:', err.message);
    }
  };

  first = setTimeout(tick, 15_000);
  first.unref?.();
  timer = setInterval(tick, config.billing.usageAlertSweepMinutes * 60_000);
  timer.unref?.();
  console.log(
    `[usage-alerts] every ${config.billing.usageAlertSweepMinutes} min, ` +
      `warn at ${ALERT_THRESHOLDS().join('% and ')}% of the monthly texts`
  );

  return () => {
    stopped = true;
    if (first) clearTimeout(first);
    if (timer) clearInterval(timer);
  };
}
