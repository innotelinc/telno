import { buildApp } from './app.js';
import { config, assertConfig } from './config.js';
import { getDb, db_, newId, now } from './db/index.js';
import { hashPassword } from './lib/security.js';
import { logEvent } from './lib/audit.js';
import { startTelephony } from './telephony/index.js';
import { ami } from './telephony/ami.js';
import { startLineEvents } from './routes/softphone.js';
import { startFax } from './lib/fax.js';
import { startSms } from './lib/sms.js';
import { writeConfigs } from './telephony/provision.js';
import { startReminderSweep } from './lib/reminders.js';
import { ensureSuspensionAudio } from './lib/suspension.js';
import { startRentalSweep } from './lib/rentals.js';
import { startMonthlyInvoicing } from './lib/invoicing.js';
import { startUsageAlertSweep } from './lib/usage-alerts.js';
import { startInterviewGrading } from './lib/interview-grader.js';
import { startCampaignSweep } from './lib/marketing.js';
import { applyStagedRestore, startBackupSchedule, setRestoreHandler } from './lib/backup.js';
import { ensureStaffSubscriptions, seedCommerce } from './lib/subscriptions.js';
import { seedBrand } from './lib/brand.js';
import { ensureConnectedSystems } from './lib/systems.js';
import { writeFirstRunPassword } from './lib/firstRun.js';
import { sendWelcome } from './lib/onboarding.js';
import { randomBytes } from 'node:crypto';

assertConfig();

// A restore staged from the console (Settings → Data backups) is applied here,
// before anything opens the database — the one moment the file can be swapped
// without a live connection pointing at the old one.
const stagedRestore = await applyStagedRestore();
getDb();
if (stagedRestore.applied) {
  console.log(`[backup] restored ${stagedRestore.name} (staged by ${stagedRestore.stagedBy}); ${stagedRestore.records?.calls ?? 0} calls in the archive`);
} else if (stagedRestore.failed) {
  console.error(`[backup] staged restore failed: ${stagedRestore.error} ${stagedRestore.detail || ''}`);
}

/** First boot must work without a manual step: create the owner account. */
function ensureOwner() {
  const { n } = db_.get('SELECT COUNT(*) AS n FROM accounts') || { n: 0 };
  if (n > 0) return;

  const password = config.adminPassword || randomBytes(9).toString('base64url');
  const id = newId('acc_');
  db_.run('INSERT INTO accounts (id, email, name, password_hash, role) VALUES (?, ?, ?, ?, ?)', [
    id,
    config.adminEmail,
    'Owner',
    hashPassword(password),
    'owner',
  ]);
  logEvent({ actor: 'system', action: 'account.bootstrap', subject: config.adminEmail });

  // The first message this platform ever sends: what the account is and what to
  // do first. Not awaited — a boot must not wait on a mail provider, and the row
  // it belongs to is already committed — and never sent twice, which the stamp
  // on the row is what makes true.
  sendWelcome(db_.get('SELECT * FROM accounts WHERE id = ?', [id]))
    .then((result) => {
      if (result.sent) console.log(`[welcome] sent to ${config.adminEmail} via ${result.channel}`);
      else if (!result.skipped) console.warn(`[welcome] not delivered: ${result.error}`);
    })
    .catch((err) => console.warn(`[welcome] could not send: ${err.message}`));

  if (!config.adminPassword) {
    // Written to the data volume rather than printed: a log is copied into
    // scrollbacks, log drivers and tickets, and the one person who needs this
    // password is the one who can read the volume. Setting your own password
    // deletes the file (see auth.js), because the generated one dies then.
    const file = writeFirstRunPassword(config.adminEmail, password);
    console.log('\n' + '='.repeat(64));
    console.log('  First run — owner account created');
    console.log(`  Email:    ${config.adminEmail}`);
    console.log(`  Password: written to ${file}`);
    console.log('  Change it under Account in the console — that deletes this file.');
    console.log('  Set ADMIN_PASSWORD in .env to choose one up front instead.');
    console.log('='.repeat(64) + '\n');
  } else {
    console.log(`[bootstrap] owner account ready: ${config.adminEmail}`);
  }
}

ensureOwner();
// A fresh install has something to sell: the starter plans and the feature
// catalog are inserted only when they are missing, so an operator's edits are
// never overwritten by a restart.
seedCommerce();
// A staff seat is comped onto the Staff plan rather than sold to. The sweep
// catches accounts made before that rule (or by a path that does not know about
// billing) so the portal never answers "No plan" on the owner's own screen.
const comped = ensureStaffSubscriptions();
if (comped.created) console.log(`[billing] comped ${comped.created} staff seat(s) onto the Staff plan`);
// The brand defaults are rows too: a white-label deployment edits them in
// Settings, and a restart must never overwrite that edit.
seedBrand();
// The consoles this platform sits beside — including the interview dashboard,
// which owns its own records — are linked rather than remembered.
ensureConnectedSystems();

// Generate Asterisk configuration up front so a fresh container can register
// endpoints before anyone opens the UI.
if (config.telephony.configDir) {
  const written = writeConfigs();
  console.log(`[telephony] generated Asterisk config in ${written.dir || config.telephony.configDir}`);
}

// `node src/index.js --provision-only` boots the switch from the database and
// exits — the container entrypoint uses it before Asterisk starts.
if (process.argv.includes('--provision-only')) {
  console.log('[provision] configuration written, exiting');
  process.exit(0);
}

startTelephony();
// The files above were written a moment ago, but the switch reads them when *it*
// starts. When only this process restarts — the usual deploy, with the engine
// container left running — Asterisk is still on the previous dialplan, which is
// why a regenerated call flow used to need a manual `dialplan reload`. Ask it
// once, as soon as the manager login has been answered, so the files written at
// this boot are the files the switch is using.
ami().once('connected', async () => {
  const [reply] = await ami().reload('dialplan');
  const detail = (reply?.Output || '').trim().split('\n').filter(Boolean).pop();
  console.log(`[telephony] dialplan re-read after boot${detail ? `: ${detail}` : ''}`);
  // Hold music lives in musiconhold.conf, which only res_musiconhold reads. An
  // app restart leaves the engine running, so it has to be told to read it too.
  const [moh] = await ami().reload('musiconhold');
  const mohDetail = (moh?.Output || '').trim().split('\n').filter(Boolean).pop();
  console.log(`[telephony] music on hold re-read after boot${mohDetail ? `: ${mohDetail}` : ''}`);
});
// Fax reception is handed over as a receipt file by the dialplan, so a sweep
// turns what the switch already received into rows — including anything that
// arrived while the API was restarting.
startFax();
// Texts are handed over the same way a fax is, so the inbox is swept from boot:
// a text that arrived while the API was restarting is still on the volume.
startSms();
// A suspended line answers with this message, so the file has to exist before
// the first suspension rather than on the day one happens. Spoken once by the
// platform's own voice; a deployment that cannot speak it says so in the log.
ensureSuspensionAudio()
  .then((result) => {
    if (!result.ok) console.warn(`[billing] suspension message not spoken: ${result.error}`);
  })
  .catch((err) => console.warn(`[billing] suspension message failed: ${err.message}`));
// Line events (a call ringing, a call parked) drive the push that wakes a
// phone. They are followed from boot because the phone that is not in the
// console is the one that most needs the call.
startLineEvents();

const app = await buildApp();

let stopReminders = () => {};
let stopBackups = () => {};
let stopRentals = () => {};
let stopInvoicing = () => {};
let stopInterviewGrading = () => {};
let stopCampaignSweep = () => {};
let stopUsageAlerts = () => {};

try {
  await app.listen({ port: config.port, host: config.host });
  // Billing automation starts with the process: a restart resumes reminding
  // without an operator remembering to switch it back on.
  stopReminders = startReminderSweep();
  // Rented numbers accrue rent whether or not anybody opens the console, so the
  // month is recorded on its own — and idempotently, so a restart is harmless.
  // Rent then becomes a line on the account's invoice, which is the difference
  // between the platform knowing what a number costs and the customer seeing it.
  const stopRentSweep = startRentalSweep();
  stopRentals = stopRentSweep;
  stopInvoicing = startMonthlyInvoicing();
  // Backups too, and for the same reason. The first one waits a full interval.
  stopBackups = startBackupSchedule();
  // Mock interviews are graded from the switch's own runs. The sweep starts on
  // its own so a call that ended a minute ago gets a report without anyone
  // pressing a button — and an incomplete call is graded too.
  stopInterviewGrading = startInterviewGrading();
  // A running AI campaign dials, settles and grades with nobody watching. The
  // sweep is also what closes a finished campaign and emails its report.
  stopCampaignSweep = startCampaignSweep();
  // An AI Number that crosses its monthly text rung while the console is closed
  // still needs to be said out loud, so the warning is on its own sweep too.
  stopUsageAlerts = startUsageAlertSweep();
  console.log(
    `[telno] ${config.isProd ? 'production' : 'development'} on http://${config.host}:${config.port} ` +
      `(${config.directory.domains.length} directory hosts, telephony ${config.telephony.simulate ? 'simulated' : 'AMI'})`
  );
} catch (err) {
  app.log.error(err);
  process.exit(1);
}

let closing = false;
const shutdown = async (signal) => {
  if (closing) return;
  closing = true;
  console.log(`[telno] ${signal} received, shutting down`);
  stopReminders();
  stopRentals();
  stopInvoicing();
  stopBackups();
  stopInterviewGrading();
  stopCampaignSweep();
  stopUsageAlerts();
  try {
    await app.close();
  } catch (err) {
    console.error('[telno] close failed', err.message);
  }
  process.exit(0);
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// A restore replaces the database file on disk, which the running process still
// has open. The safe end to that is a restart, and under the container's
// supervisor that restart is immediate — so the platform does it rather than
// asking an operator to remember. The response is flushed first.
setRestoreHandler(() => {
  console.log('[telno] restore written; restarting to load it');
  setTimeout(() => shutdown('restore'), 1000);
});
