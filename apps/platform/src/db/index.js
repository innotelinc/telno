import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, randomBytes } from 'node:crypto';
import { config } from '../config.js';

const here = dirname(fileURLToPath(import.meta.url));

export const newId = (prefix = '') => prefix + randomUUID().replace(/-/g, '').slice(0, 24);
export const now = () => new Date().toISOString();

let db;

/** Open (and migrate) the single SQLite database. Safe to call repeatedly. */
export function getDb() {
  if (db) return db;
  const file = config.dbFile || resolve(config.dataDir, 'telno.db');
  mkdirSync(dirname(file), { recursive: true });

  db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  migrate(db);
  return db;
}

function migrate(db) {
  const schema = readFileSync(resolve(here, 'schema.sql'), 'utf8');
  db.exec(schema);

  // v-latest: plans can be add-ons. SQLite cannot alter a CHECK constraint, so
  // the table is rebuilt once. Child tables reference `plans` by name and keep
  // their rows: foreign keys are off for the swap and the new table takes the
  // same name before they come back on.
  const plansSql =
    db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'plans'").get()?.sql || '';
  if (plansSql.includes("audience IN ('business', 'residential')")) {
    db.exec('PRAGMA foreign_keys = OFF');
    db.exec('BEGIN');
    db.exec(`
      CREATE TABLE plans_addon (
        id                TEXT PRIMARY KEY,
        slug              TEXT NOT NULL UNIQUE,
        name              TEXT NOT NULL,
        tagline           TEXT NOT NULL DEFAULT '',
        description       TEXT NOT NULL DEFAULT '',
        price_cents       INTEGER NOT NULL DEFAULT 0 CHECK (price_cents >= 0),
        currency          TEXT NOT NULL DEFAULT 'USD',
        interval          TEXT NOT NULL DEFAULT 'month' CHECK (interval IN ('month', 'year')),
        seats             INTEGER NOT NULL DEFAULT 1,
        included_minutes  INTEGER NOT NULL DEFAULT 0,
        minutes_unlimited INTEGER NOT NULL DEFAULT 1,
        audience          TEXT NOT NULL DEFAULT 'business'
                          CHECK (audience IN ('business', 'residential', 'addon')),
        stripe_price_id   TEXT NOT NULL DEFAULT '',
        stripe_product_id TEXT NOT NULL DEFAULT '',
        is_default        INTEGER NOT NULL DEFAULT 0,
        active            INTEGER NOT NULL DEFAULT 1,
        sort_order        INTEGER NOT NULL DEFAULT 100,
        created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
        updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      )
    `);
    db.exec(`
      INSERT INTO plans_addon
        (id, slug, name, tagline, description, price_cents, currency, interval, seats,
         included_minutes, minutes_unlimited, audience, stripe_price_id, stripe_product_id,
         is_default, active, sort_order, created_at, updated_at)
      SELECT
        id, slug, name, tagline, description, price_cents, currency, interval, seats,
        included_minutes, minutes_unlimited, audience, stripe_price_id, stripe_product_id,
        is_default, active, sort_order, created_at, updated_at
      FROM plans
    `);
    db.exec('DROP TABLE plans');
    db.exec('ALTER TABLE plans_addon RENAME TO plans');
    db.exec('CREATE INDEX IF NOT EXISTS idx_plans_active ON plans (active, sort_order)');
    db.exec('COMMIT');
    db.exec('PRAGMA foreign_keys = ON');
  }

  // v2: a site's device count became a real inventory table. Drop the counter
  // column from older databases so nothing can read a number that no longer
  // describes what is actually installed at the site.
  if (db.prepare('PRAGMA table_info(sites)').all().some((column) => column.name === 'devices')) {
    db.exec('ALTER TABLE sites DROP COLUMN devices');
  }

  // v3: devices authenticate their own check-ins with a hashed token. The
  // column and its index are added here so an existing inventory keeps working.
  if (!db.prepare('PRAGMA table_info(devices)').all().some((column) => column.name === 'token_hash')) {
    db.exec("ALTER TABLE devices ADD COLUMN token_hash TEXT NOT NULL DEFAULT ''");
  }
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_devices_token ON devices (token_hash) WHERE token_hash <> ''");

  // v4: recording choices, media files and fax content are columns added after
  // these tables first shipped. Add them in place so an upgrade keeps its data.
  const additions = [
    ['voice_agents', 'record_inbound', 'INTEGER NOT NULL DEFAULT 0'],
    ['voice_agents', 'record_outbound', 'INTEGER NOT NULL DEFAULT 0'],
    ['voice_agents', 'answer_unanswered', 'INTEGER NOT NULL DEFAULT 0'],
    ['voicemails', 'recording', "TEXT NOT NULL DEFAULT ''"],
    ['faxes', 'body', "TEXT NOT NULL DEFAULT ''"],
    ['faxes', 'attachment', "TEXT NOT NULL DEFAULT ''"],
    ['faxes', 'attachment_name', "TEXT NOT NULL DEFAULT ''"],
    ['invoices', 'email', "TEXT NOT NULL DEFAULT ''"],
    ['invoices', 'last_sent_at', 'TEXT'],
    // v5: automatic payment reminders. Pausing one invoice is a column, not a
    // separate table, so a sweep can decide without a join.
    ['invoices', 'reminders_paused', 'INTEGER NOT NULL DEFAULT 0'],
    ['invoices', 'last_reminded_at', 'TEXT'],
    // v6: escalation. A final notice is a kind of ledger row, and suspending a
    // customer is a flag on the login account and on the extension it switched
    // off — so reinstatement can tell its own work from an operator's.
    ['invoice_reminders', 'kind', "TEXT NOT NULL DEFAULT 'reminder'"],
    ['extensions', 'suspended_by_billing', 'INTEGER NOT NULL DEFAULT 0'],
    ['accounts', 'suspended_at', 'TEXT'],
    // v7: paying a notice online. The session and payment reference are kept on
    // the invoice as a receipt so a paid bill can be reconciled with Stripe.
    ['invoices', 'stripe_session_id', "TEXT NOT NULL DEFAULT ''"],
    ['invoices', 'payment_ref', "TEXT NOT NULL DEFAULT ''"],
    // v8: which provider carried the last invoice email, and the reason if it
    // did not. The reminder ledger already records this per rung; the invoice
    // row now says the same for the invoice itself, so "sent" can be traced to
    // a provider without reading the log.
    ['invoices', 'last_provider', "TEXT NOT NULL DEFAULT ''"],
    ['invoices', 'last_send_error', "TEXT NOT NULL DEFAULT ''"],
    // v9: marketing runs. The dialer extension is the line that places the
    // calls, and the run timestamp lets the console show when a list was last
    // worked instead of guessing from the contacts.
    ['campaigns', 'dialer_extension', "TEXT NOT NULL DEFAULT ''"],
    ['campaigns', 'last_run_at', 'TEXT'],
    // v10: the subscriber portal. A customer account is not a staff account:
    // it exists to hold a subscription, and it is the only kind that is gated
    // on paying. Staff are never locked out by the commerce side.
    ['accounts', 'account_kind', "TEXT NOT NULL DEFAULT 'staff'"],
    // v11: flat-rate plans. Selling per seat gave way to one price with
    // unlimited calling, and the catalog gained a residential audience that
    // the public pages group separately from the business ladder. Defaulting
    // minutes_unlimited to 1 stamps the plans that already exist.
    ['plans', 'minutes_unlimited', 'INTEGER NOT NULL DEFAULT 1'],
    ['plans', 'audience', "TEXT NOT NULL DEFAULT 'business'"],
    // v-mail: the comped staff plan. An internal plan is unlimited and carries
    // every feature, but is never sold, so the commerce queries filter it out.
    ['plans', 'internal', 'INTEGER NOT NULL DEFAULT 0'],
    // v-feature: the plan a pricing page leads with. Separate from is_default,
    // which decides where an account with no subscription lands, so a featured
    // plan can be prominent without becoming everybody's default.
    ['plans', 'featured', 'INTEGER NOT NULL DEFAULT 0'],
    // v12: a line belongs to somebody. Extensions and numbers carry the account
    // that holds them, so a customer's portal can show their own line — and so
    // the softphone can refuse to mint a session for a line that is not theirs.
    ['extensions', 'account_id', 'TEXT'],
    ['numbers', 'account_id', 'TEXT'],
    // v13: numbers can be bought from a carrier instead of typed in. The
    // provider link and its cost live on the row, so a release knows which DID
    // to cancel and the bill knows what the line costs.
    ['numbers', 'provider', "TEXT NOT NULL DEFAULT ''"],
    ['numbers', 'provider_ref', "TEXT NOT NULL DEFAULT ''"],
    ['numbers', 'monthly_cost_cents', 'INTEGER NOT NULL DEFAULT 0'],
    ['numbers', 'cost_currency', "TEXT NOT NULL DEFAULT 'USD'"],
    ['numbers', 'next_billing_at', 'TEXT'],
    ['numbers', 'rented_at', 'TEXT'],
    ['numbers', 'released_at', 'TEXT'],
    // v14: rent on the bill, not only in the ledger. An invoice now names the
    // account it bills and the month it bills rent for, and its amount is the
    // sum of the line items a customer can read.
    ['invoices', 'account_id', 'TEXT'],
    ['invoices', 'rent_period', "TEXT NOT NULL DEFAULT ''"],
    // v15: the first-login confirmation. What the customer says about themselves
    // and whether their numbers may appear in the public directory.
    ['accounts', 'company', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'address', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'city', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'country', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'website', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'listing_kind', "TEXT NOT NULL DEFAULT 'business'"],
    ['accounts', 'directory_opt_in', 'INTEGER NOT NULL DEFAULT 0'],
    ['accounts', 'profile_confirmed_at', 'TEXT'],
    // v16: SCIF. A line can withhold its caller ID, never record, ask for a
    // masked voice and have identifiers redacted in the app.
    ['extensions', 'scif', 'INTEGER NOT NULL DEFAULT 0'],
    ['extensions', 'caller_id_mode', "TEXT NOT NULL DEFAULT 'own'"],
    ['extensions', 'caller_id_number', "TEXT NOT NULL DEFAULT ''"],
    ['extensions', 'voice_mask', "TEXT NOT NULL DEFAULT 'off'"],
    ['extensions', 'mask_text', 'INTEGER NOT NULL DEFAULT 0'],
    // v17: one monthly invoice per account. A line says whether it is payable on
    // the bill or already collected by a card subscription.
    ['invoice_items', 'settled_by', "TEXT NOT NULL DEFAULT 'invoice'"],
    // v18: a line can require a recent voiceprint check before it hands out SIP
    // credentials, and the native app registers a push token per line.
    ['extensions', 'voice_auth', 'INTEGER NOT NULL DEFAULT 0'],
    // v19: the required first login. Accepting the terms is recorded with the
    // version that was accepted, so a later revision can ask again instead of
    // inheriting an old yes; the address and the phone are proven, not asserted;
    // and the welcome message is stamped so a restart cannot repeat it.
    ['accounts', 'terms_accepted_at', 'TEXT'],
    ['accounts', 'terms_version', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'email_verified_at', 'TEXT'],
    ['accounts', 'phone', "TEXT NOT NULL DEFAULT ''"],
    ['accounts', 'phone_verified_at', 'TEXT'],
    ['accounts', 'welcome_sent_at', 'TEXT'],
    // v21: fax on the switch. A number says whether it answers as voice or as a
    // fax machine, and a fax row records why a transmission failed instead of
    // only that it did.
    ['numbers', 'fax_mode', "TEXT NOT NULL DEFAULT 'voice'"],
    ['faxes', 'error', "TEXT NOT NULL DEFAULT ''"],
    // The switch's own file for a fax: the TIFF staged for a send, or the
    // document a receive produced, so the row points at the artifact.
    ['faxes', 'station_id', "TEXT NOT NULL DEFAULT ''"],
    // The Faxline workspace names its own fax when it hands one over, so a
    // retry after a restart finds the row the first attempt made instead of
    // dialling the recipient a second time.
    ['faxes', 'client_ref', "TEXT NOT NULL DEFAULT ''"],
    // A received document someone has finished with. Empty means it is still
    // in the history the Fax screen opens on; a timestamp moves it to the
    // archived view instead of deleting the page record and its file.
    ['faxes', 'archived_at', "TEXT NOT NULL DEFAULT ''"],
    // Registering is a property of the trunk, not of its usefulness: a carrier
    // account that another endpoint holds the binding for can still place calls
    // from here, and the routing document still allows outbound because the
    // trunk stays enabled. Existing trunks keep registering, as they did.
    ['trunks', 'register', 'INTEGER NOT NULL DEFAULT 1'],
    // A graded interview that is finished with moves out of the working list
    // without losing the only record of the call it grades.
    ['interviews', 'archived', 'INTEGER NOT NULL DEFAULT 0'],
    // A graded report keeps the audio it was written from and the state whose
    // notice was played, so the record of the call is not only the transcript.
    ['interviews', 'recording_url', "TEXT NOT NULL DEFAULT ''"],
    ['interviews', 'consent_state', "TEXT NOT NULL DEFAULT ''"],
    // The notice the caller heard, as it appears in the transcript, so a report
    // keeps saying what was said even after the agent's wording changes.
    ['interviews', 'disclaimer', "TEXT NOT NULL DEFAULT ''"],
    // An interview may be recorded, but only after the caller has been told —
    // and, in an all-party state, has agreed. The notice is stored with the
    // agent so the report can show what was actually said, not what the law
    // would have said in a template.
    ['interview_agents', 'record_calls', 'INTEGER NOT NULL DEFAULT 0'],
    ['interview_agents', 'consent_state', "TEXT NOT NULL DEFAULT ''"],
    ['interview_agents', 'disclaimer', "TEXT NOT NULL DEFAULT ''"],
    // The caller's own answer to "where are you?", which is what the law
    // follows; the area code only suggests it.
    ['interviews', 'caller_location', "TEXT NOT NULL DEFAULT ''"],
    ['interviews', 'confirmed_state', "TEXT NOT NULL DEFAULT ''"],
    // A per-agent choice for an all-party "no": close the call, or run the
    // interview without recording it. Dograh cannot stop mid-run, so the second
    // means recording is off for this agent from the start.
    ['interview_agents', 'decline_action', "TEXT NOT NULL DEFAULT 'end'"],
    // What the workflow last sent to Dograh does after a refusal. The agent's
    // own option and the platform-wide switch are resolved at sync time, so a
    // report can say which decision kept the recording rather than reading the
    // switch long after the call and guessing.
    ['interview_agents', 'override_applied', 'INTEGER NOT NULL DEFAULT 0'],
    ['interview_agents', 'override_scope', "TEXT NOT NULL DEFAULT ''"],
    ['interview_agents', 'override_actor', "TEXT NOT NULL DEFAULT ''"],
    ['interview_agents', 'override_at', "TEXT NOT NULL DEFAULT ''"],
    // The override in force when the recorded call was graded, copied onto the
    // report so the document names the decision and the operator who made it.
    ['interviews', 'override_applied', 'INTEGER NOT NULL DEFAULT 0'],
    ['interviews', 'override_scope', "TEXT NOT NULL DEFAULT ''"],
    ['interviews', 'override_actor', "TEXT NOT NULL DEFAULT ''"],
    ['interviews', 'override_at', "TEXT NOT NULL DEFAULT ''"],
    // A caller should hear who they reached. The greeting is text on the line,
    // spoken into the mailbox's own WAV files; an existing install gets the
    // columns and its next regeneration fills them.
    // A line's own recording switch: every call on it is recorded at the
    // switch, unless the line is SCIF.
    ['extensions', 'record_calls', 'INTEGER NOT NULL DEFAULT 0'],
    ['extensions', 'greeting_unavail', "TEXT NOT NULL DEFAULT ''"],
    ['extensions', 'greeting_busy', "TEXT NOT NULL DEFAULT ''"],
    ['extensions', 'greeting_voice', "TEXT NOT NULL DEFAULT ''"],
    ['extensions', 'greeting_updated_at', 'TEXT'],
    // Voice agents are included on every service as a value-added default, with
    // an opt-out. The flag lives on the account because the agent answers the
    // account's numbers, not one handset.
    ['accounts', 'voice_agents_opt_out', 'INTEGER NOT NULL DEFAULT 0'],
    // An uploaded recording wins over the spoken text, and a later rename or
    // number change must not replace it with a generated voice.
    ['extensions', 'greeting_unavail_upload', 'INTEGER NOT NULL DEFAULT 0'],
    ['extensions', 'greeting_busy_upload', 'INTEGER NOT NULL DEFAULT 0'],
    // A default that was saved into the text column is not a custom greeting.
    // The flag is what lets a rename refresh the platform's own words without
    // touching what a customer wrote.
    ['extensions', 'greeting_unavail_custom', 'INTEGER NOT NULL DEFAULT 0'],
    ['extensions', 'greeting_busy_custom', 'INTEGER NOT NULL DEFAULT 0'],
    // How a fax page is rendered before it is transmitted, and the default a
    // fax line sends with. Existing rows get the text preset.
    ['faxes', 'preset', "TEXT NOT NULL DEFAULT 'letter'"],
    ['numbers', 'fax_preset', "TEXT NOT NULL DEFAULT 'letter'"],
    // The carrier's (or the switch's) own name for a text. Unique, so the same
    // text arriving over SIP and over the carrier's callback — or a callback the
    // carrier retried — is one row rather than two unread messages.
    ['messages', 'provider_id', 'TEXT'],
    // The workflow a persona became in the Voice Agent GUI. Stored so a re-push
    // updates that workflow instead of creating a second one with the same name.
    ['voice_agents', 'dograh_workflow_id', 'INTEGER'],
    // The last sync outcome, so the Voice page can say whether the workflow is
    // in step with this row instead of guessing from an id alone.
    ['voice_agents', 'dograh_status', "TEXT NOT NULL DEFAULT ''"],
    ['voice_agents', 'dograh_error', "TEXT NOT NULL DEFAULT ''"],
    ['voice_agents', 'synced_at', 'TEXT'],
    // A vanity deposit is answered once: applied to the number when it is found,
    // credited back when it is not. The timestamp is what stops a second answer
    // — a decline after a fulfil, or a double click — crediting the account
    // twice for money it only paid once.
    ['number_requests', 'deposit_returned_at', 'TEXT'],
    // An AI Number may authenticate as itself. The hash is what the platform
    // checks; the last four characters are what an operator can read back to
    // tell two issued keys apart. The key itself is shown once, when issued.
    ['voice_agents', 'agent_key_hash', 'TEXT'],
    ['voice_agents', 'agent_key_hint', "TEXT NOT NULL DEFAULT ''"],
    // A persona created from a purchased template belongs to the customer
    // account, so My Telno can list it even before a number is attached.
    ['voice_agents', 'account_id', 'TEXT'],
    ['voice_agents', 'template_id', 'TEXT'],
    // The AI Numbers plan includes a monthly text allowance. It lives on the
    // plan so the bundle can change without a deploy, and so every surface that
    // reads a plan reads the allowance from the same row as its price.
    ['plans', 'included_messages', 'INTEGER NOT NULL DEFAULT 0'],
    // The Dograh run behind one campaign call. The run is created before the
    // switch dials, so the call has somewhere to land; the sweep that settles it
    // reads the transcript from this id.
    ['campaign_contacts', 'dograh_run_id', 'INTEGER'],
    // Where a finished campaign's report goes, and when it was sent. A stamp is
    // what stops a completed campaign emailing its report on every sweep.
    ['campaigns', 'report_email', "TEXT NOT NULL DEFAULT ''"],
    ['campaigns', 'report_sent_at', 'TEXT'],
    // Voice clones carry the consent statement, who gave it and when, plus the
    // speaker's own recorded consent when the voice belongs to someone else.
    ['voice_clones', 'consent_statement', "TEXT NOT NULL DEFAULT ''"],
    ['voice_clones', 'consent_speaker', "TEXT NOT NULL DEFAULT ''"],
    ['voice_clones', 'consent_by', "TEXT NOT NULL DEFAULT ''"],
    ['voice_clones', 'consent_at', "TEXT NOT NULL DEFAULT ''"],
    ['voice_clones', 'consent_evidence', "TEXT NOT NULL DEFAULT ''"],
    // Where a clone came from: a recording on this platform or an Echo voice.
    ['voice_clones', 'source', "TEXT NOT NULL DEFAULT 'telno'"],
    ['voice_clones', 'source_id', "TEXT NOT NULL DEFAULT ''"],
    // How the caller gave live-call consent: spoken codeword, touch-tone 1 or
    // an operator override. The audit trail keeps which one was used.
    ['voice_call_consents', 'consent_method', "TEXT NOT NULL DEFAULT 'spoken'"],
  ];
  for (const [table, column, type] of additions) {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some((existing) => existing.name === column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    }
  }
  // Inbound texts are deduplicated on the carrier's id. NULLs are allowed to
  // repeat in SQLite's unique index, so the outbound rows and the texts that
  // arrived without an id are unaffected.
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_provider ON messages (provider_id)');

  // Existing rows predate the custom flag. A greeting that is the platform's
  // own two-sentence default is marked not-custom, so it can be refreshed;
  // anything else was written or recorded by somebody and is kept.
  db.exec(`
    UPDATE extensions SET greeting_unavail_custom = 1
     WHERE greeting_unavail <> ''
       AND greeting_unavail NOT LIKE 'You have reached %Please leave a message after the tone.'
  `);
  db.exec(`
    UPDATE extensions SET greeting_busy_custom = 1
     WHERE greeting_busy <> ''
       AND greeting_busy NOT LIKE 'The line for % is busy. Please leave a message after the tone.'
  `);

  // Two retries of the same Faxline submission must not both dial. A lookup in
  // the route cannot promise that; the index can. Rows written before it
  // existed may carry a duplicate ref, so the earliest one keeps it.
  db.exec(
    `UPDATE faxes SET client_ref = ''
      WHERE client_ref <> ''
        AND rowid NOT IN (SELECT MIN(rowid) FROM faxes WHERE client_ref <> '' GROUP BY client_ref)`
  );
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_faxes_client_ref ON faxes (client_ref) WHERE client_ref <> ''"
  );

  // A plan sold before flat-rate plans existed has no audience and no unlimited
  // flag of its own: give it both once, so an upgrade keeps selling the same
  // three plans under the new pricing instead of leaving them metered.
  db.exec("UPDATE plans SET minutes_unlimited = 1 WHERE minutes_unlimited IS NULL");
  db.exec("UPDATE plans SET audience = 'business' WHERE audience IS NULL OR audience = ''");

  // v20: the first-login wizard asks which line is yours, so the switch's own
  // inventory has to have an owner. Lines and numbers made before accounts owned
  // them carry no account at all, and an install that upgraded into the wizard
  // would otherwise be told to add a line it already has — forever, because the
  // step counts lines that belong to the account.
  //
  // Ownership is granted once, to the owner account, and only to numbers that
  // are attached to one of those lines: a registry row that nobody holds is not
  // the owner's number and stays unowned.
  const inventoryOwner = db.prepare("SELECT id FROM accounts WHERE role = 'owner' ORDER BY created_at LIMIT 1").get();
  if (inventoryOwner) {
    db.prepare('UPDATE extensions SET account_id = ? WHERE account_id IS NULL').run(inventoryOwner.id);
    db.prepare(
      `UPDATE numbers SET account_id = ?
        WHERE account_id IS NULL AND id IN (SELECT number_id FROM extensions WHERE number_id IS NOT NULL)`
    ).run(inventoryOwner.id);
  }

  // Customer mailboxes: one row per account, named after the number held, with
  // every other number as an alias. Created here as well as in schema.sql so a
  // database from before mailboxes existed gets them on the next boot.
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_accounts (
      id              TEXT PRIMARY KEY,
      account_id      TEXT NOT NULL UNIQUE REFERENCES accounts (id) ON DELETE CASCADE,
      address         TEXT NOT NULL UNIQUE,
      local_part      TEXT NOT NULL,
      domain          TEXT NOT NULL,
      mode            TEXT NOT NULL DEFAULT 'telno' CHECK (mode IN ('telno', 'personal')),
      personal_email  TEXT NOT NULL DEFAULT '',
      status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('none', 'pending', 'active', 'error')),
      password_cipher TEXT NOT NULL DEFAULT '',
      provider_id     TEXT NOT NULL DEFAULT '',
      last_error      TEXT NOT NULL DEFAULT '',
      created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS mail_aliases (
      address         TEXT PRIMARY KEY,
      mail_account_id TEXT NOT NULL REFERENCES mail_accounts (id) ON DELETE CASCADE,
      number_id       TEXT REFERENCES numbers (id) ON DELETE SET NULL,
      created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    )
  `);

  // Ownership lookups are per account and happen on every portal load. Created
  // here, after the columns above, so an upgrade never indexes a column that
  // does not exist yet.
  db.exec('CREATE INDEX IF NOT EXISTS idx_extensions_account ON extensions (account_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_numbers_account ON numbers (account_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_invoices_account ON invoices (account_id)');
  // One invoice per account per rent month. Created here rather than in the
  // schema so an existing database has the columns before it is indexed.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_rent_period ON invoices (account_id, rent_period) WHERE rent_period <> ''"
  );
  // One rent line per number per month on a given invoice. Scoped to the invoice
  // rather than globally, so a voided bill keeps the lines it printed while a
  // corrected invoice can carry the same month.
  db.exec('DROP INDEX IF EXISTS idx_invoice_items_rent');
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_items_rent ON invoice_items (invoice_id, number_id, period) WHERE kind = 'number_rent'"
  );
  // One plan line per monthly invoice, whatever a rerun or a retry does. A
  // database that already carries two plan lines on a bill was edited by hand;
  // that is left alone rather than failed on at boot, and the engine's own
  // check still stops it adding a third.
  const duplicatePlans = db
    .prepare("SELECT invoice_id FROM invoice_items WHERE kind = 'plan' GROUP BY invoice_id HAVING COUNT(*) > 1 LIMIT 1")
    .get();
  if (!duplicatePlans) {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_invoice_items_plan ON invoice_items (invoice_id) WHERE kind = 'plan'"
    );
  } else {
    console.warn(`[db] leaving ${duplicatePlans.invoice_id} with more than one plan line; not indexing it`);
  }

  // Money that moved before the ledger existed. A bill marked paid with no
  // payment row is a gap the customer panel would show as "settled for free",
  // so each one gets its row once. The partial unique index is what makes the
  // backfill idempotent, and what stops two Stripe events ever paying one bill
  // twice on the ledger.
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_stripe_invoice ON payments (invoice_id) WHERE method = 'stripe' AND invoice_id IS NOT NULL"
  );
  // A plan charge mirrored from Stripe has no local invoice to hang uniqueness
  // on: its identity is Stripe's own invoice id, kept as the reference. The
  // partial index is what makes a retried webhook, and a backfill of a charge
  // the webhook already recorded, the same row instead of two. A database that
  // already carries the same charge twice was edited by hand or by an older
  // build, so it is reported rather than failed on at boot.
  const duplicateCharge = db
    .prepare(
      "SELECT reference FROM payments WHERE method = 'stripe' AND invoice_id IS NULL AND reference <> '' GROUP BY reference HAVING COUNT(*) > 1 LIMIT 1"
    )
    .get();
  if (!duplicateCharge) {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_stripe_charge ON payments (reference) WHERE method = 'stripe' AND invoice_id IS NULL AND reference <> ''"
    );
  } else {
    console.warn(`[db] leaving duplicate Stripe charge ${duplicateCharge.reference}; not indexing it`);
  }
  const settled = db
    .prepare(
      `SELECT i.id, i.account_id, i.email, i.amount_cents, i.currency, i.paid_at, i.payment_ref
         FROM invoices i
        WHERE i.status = 'paid'
          AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.invoice_id = i.id AND p.method = 'stripe')`
    )
    .all();
  if (settled.length) {
    const ownerOf = db.prepare('SELECT id FROM accounts WHERE lower(email) = lower(?)');
    const insertPayment = db.prepare(
      `INSERT OR IGNORE INTO payments
         (id, account_id, invoice_id, amount_cents, currency, method, reference, note, received_at, created_by)
       VALUES (?, ?, ?, ?, ?, 'stripe', ?, 'backfilled from a bill already marked paid', ?, 'system')`
    );
    for (const row of settled) {
      insertPayment.run(
        newId('pay_'),
        row.account_id || ownerOf.get(row.email || '')?.id || null,
        row.id,
        row.amount_cents,
        row.currency || 'USD',
        row.payment_ref || '',
        row.paid_at || now()
      );
    }
    console.log(`[db] recorded ${settled.length} payment(s) for bills already marked paid`);
  }

  const current = db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").get();
  if (!current) {
    db.prepare("INSERT INTO settings (key, value) VALUES ('schema_version', '2')").run();
  }

  // Built-in directory hostnames. Insert-if-missing so an operator's edits stick.
  const domains = [
    ['telno.directory', 'Telno Directory', 'The worldwide phonebook, one number at a time.', '#635bff', 10],
    ['num.directory', 'Num Directory', 'Look up any number, anywhere.', '#22d3ee', 20],
    ['number.directory', 'Number Directory', 'Every listing, verified and de-duplicated.', '#34d399', 30],
    ['directory.telno.services', 'Telno Services', 'Business and service lines worldwide.', '#f59e0b', 40],
    ['directory.pbx.services', 'PBX Services', 'Numbers behind hosted and on-premise PBX.', '#a78bfa', 50],
    ['directory.pbx.technology', 'PBX Technology', 'Carrier, SIP and trunk registry.', '#f472b6', 60],
  ];
  const insert = db.prepare(
    `INSERT INTO domains (slug, host, label, tagline, accent, sort_order)
     VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (slug) DO NOTHING`
  );
  for (const [host, label, tagline, accent, order] of domains) {
    insert.run(host, host, label, tagline, accent, order);
  }

  // Only hosts from DIRECTORY_DOMAINS are served by the public directory.
  for (const host of config.directory.domains) {
    if (!db.prepare('SELECT 1 FROM domains WHERE host = ?').get(host)) {
      const slug = host;
      insert.run(slug, host, host, '', '#635bff', 500);
    }
  }
}

export const db_ = {
  all(sql, params = []) {
    return getDb().prepare(sql).all(...params);
  },
  get(sql, params = []) {
    return getDb().prepare(sql).get(...params);
  },
  run(sql, params = []) {
    return getDb().prepare(sql).run(...params);
  },
  exec(sql) {
    return getDb().exec(sql);
  },
  /** Synchronous transaction. SQLite is single-writer, so keep these short. */
  tx(fn) {
    const d = getDb();
    d.exec('BEGIN IMMEDIATE');
    try {
      const out = fn(d);
      d.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        d.exec('ROLLBACK');
      } catch {}
      throw err;
    }
  },
};

export const sha256 = async (value) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(String(value)).digest('hex');
};

export const randomToken = (bytes = 24) => randomBytes(bytes).toString('base64url');

export function closeDb() {
  if (db) {
    db.close();
    db = undefined;
  }
}
