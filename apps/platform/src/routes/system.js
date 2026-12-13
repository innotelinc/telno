import { db_, now } from '../db/index.js';
import { config } from '../config.js';
import { telephonyStatus, applyConfiguration, previewConfiguration } from '../telephony/index.js';
import { engineAction, engineStatus } from '../telephony/engine.js';
import { consoleStatus, runCommand, COMMAND_LIMIT } from '../telephony/console.js';
import { newApiKey } from '../lib/security.js';
import { badRequest, notFound } from '../lib/errors.js';
import { recentEvents, logEvent } from '../lib/audit.js';
import { directoryStats } from '../lib/registry.js';
import { channelStatus, sendEmail, sendSms, twilioConfigured, twilioCredentials, twilioSource } from '../lib/channels.js';
import { listSecrets, putSecret, deleteSecret } from '../lib/vault.js';
import { paymentStatus } from '../lib/payments.js';
import { aiStatus, testAi } from '../lib/ai.js';
import { brand, saveBrand, publicBrand } from '../lib/brand.js';
import { bannerEnabled, saveBannerEnabled } from '../lib/usage-alerts.js';
import { saveTextTopup, textTopup, topupOffer } from '../lib/text-topups.js';
import { magnateUrl, publicPricing } from '../lib/subscriptions.js';
import {
  backupStatus,
  dbPath,
  deleteBackup,
  inspectBackup,
  listBackups,
  requestRestartAfterRestore,
  runBackup,
  stageRestore,
} from '../lib/backup.js';
import { resetEverything } from '../lib/reset.js';
import * as v from '../lib/validate.js';

const domainView = (row) => ({
  slug: row.slug,
  host: row.host,
  label: row.label,
  tagline: row.tagline,
  scope: row.scope,
  accent: row.accent,
  enabled: !!row.enabled,
  sortOrder: row.sort_order,
});

export default async function systemRoutes(app) {
  /** Liveness for Docker/compose. No auth, no secrets, no data. */
  app.get('/healthz', async () => ({
    ok: true,
    version: '1.0.0',
    uptime: Math.round(process.uptime()),
    db: 'ok',
  }));

  app.get('/system/status', { preHandler: app.authenticate }, async () => {
    const counts = {
      extensions: db_.get('SELECT COUNT(*) AS n FROM extensions').n,
      trunks: db_.get('SELECT COUNT(*) AS n FROM trunks').n,
      ivr: db_.get('SELECT COUNT(*) AS n FROM ivr_flows').n,
      calls: db_.get('SELECT COUNT(*) AS n FROM calls').n,
      pending: db_.get("SELECT COUNT(*) AS n FROM submissions WHERE status IN ('awaiting_verification','verified')").n,
    };
    return {
      telephony: await telephonyStatus(),
      directory: directoryStats(),
      counts,
      channels: channelStatus(),
      // Whether card payment is on, which mode, and the URL Stripe has to call.
      // Settings shows this next to the vault fields that switch it on.
      payments: paymentStatus(),
      // The model behind grading and suggestions, and whether the catalog is
      // mirrored into the subscriber system of record.
      ai: aiStatus(),
      // What the console header, the public site and the signup page call this
      // deployment. Edited in Settings → Branding.
      brand: brand(),
      commerce: {
        magnateConfigured: !!magnateUrl(),
        subscribeUrl: config.subscribeUrl || '/subscribe',
        plans: publicPricing().plans.length,
      },
      catalog: {
        defaultCountry: config.defaultCountry,
        domains: config.directory.domains,
        canonical: config.directory.canonical,
        simulate: config.telephony.simulate,
      },
      storage: { dbFile: dbPath() },
    };
  });

  // ----------------------------------------------------------------- backups --
  // Owner-only: an archive is the whole database, and a restore replaces it.

  app.get('/system/backups', { preHandler: app.authenticate }, async () => ({
    status: backupStatus(),
    items: listBackups(),
  }));

  app.post('/system/backups', { preHandler: app.requireRole('owner') }, async (request) => {
    const result = await runBackup({ label: `manual:${request.account.email}` });
    if (!result.ok) {
      logEvent({ actor: request.account.email, action: 'backup.manual_failed', subject: result.name, detail: result.error });
      throw badRequest(`Backup failed: ${result.error}`);
    }
    logEvent({
      actor: request.account.email,
      action: 'backup.manual',
      subject: result.name,
      detail: `${Math.round(result.bytes / 1024)} kB, pruned ${result.pruned.length}`,
    });
    return { ...result, status: backupStatus(), items: listBackups() };
  });

  app.get('/system/backups/:name', { preHandler: app.requireRole('owner') }, async (request) => {
    const name = v.str(request.params?.name, { name: 'name', max: 80, required: true });
    const result = await inspectBackup(name);
    if (!result.ok) throw notFound(`No usable backup named ${name} (${result.error})`);
    return result;
  });

  /**
   * A restore cannot swap the database out from under the process serving this
   * request, so it is staged and applied at the next boot; the platform asks to
   * be restarted, which the container's supervisor does immediately.
   */
  app.post('/system/backups/restore', { preHandler: app.requireRole('owner') }, async (request) => {
    const name = v.str(request.body?.name, { name: 'name', max: 80, required: true });
    const preview = await inspectBackup(name);
    if (!preview.ok) throw badRequest(`Restore failed: no usable backup named ${name} (${preview.error})`);

    if (request.body?.dryRun === true) {
      logEvent({ actor: request.account.email, action: 'backup.restore_checked', subject: name });
      return { ok: true, dryRun: true, name, manifest: preview.manifest, records: preview.records };
    }

    const staged = stageRestore(name, { by: request.account.email });
    if (!staged.ok) throw badRequest(`Restore failed: ${staged.error}`);

    // The response is flushed before the process goes down, so the operator sees
    // the answer rather than a dropped connection.
    requestRestartAfterRestore();
    return { ...staged, records: preview.records, manifest: preview.manifest };
  });

  app.delete('/system/backups/:name', { preHandler: app.requireRole('owner') }, async (request) => {
    const name = v.str(request.params?.name, { name: 'name', max: 80, required: true });
    const result = deleteBackup(name);
    if (!result.ok) throw notFound(`No backup named ${name}`);
    logEvent({ actor: request.account.email, action: 'backup.deleted', subject: name });
    return { deleted: true, name, items: listBackups() };
  });

  /**
   * Wipe the platform back to a clean install.
   *
   * Owner-only and gated on a typed confirmation, because there is no undo in
   * the API: the route takes a backup first, keeps the acting owner and the
   * vault, and reports exactly what went. Anything less than the word RESET is
   * refused before a single row is touched.
   */
  app.post('/system/reset', { preHandler: app.requireRole('owner') }, async (request) => {
    const confirm = String(request.body?.confirm || '').trim().toUpperCase();
    if (confirm !== 'RESET') throw badRequest('Type RESET to confirm the wipe');
    const result = await resetEverything({
      by: request.account.email,
      keepAccountId: request.account.id,
    });
    return result;
  });

  app.post('/system/apply', { preHandler: app.requireRole('owner', 'operator') }, async (request) => {
    const result = await applyConfiguration(request.account.email);
    return { ...result, telephony: await telephonyStatus() };
  });

  /* ----------------------------------------------------------------- engine -- */
  // The switch's container, and the only three things done to it. A stop ends
  // every call on the host, so powering the engine is an operator action; being
  // able to read its state is part of the console.

  app.get('/system/engine', { preHandler: app.authenticate }, async () => engineStatus());

  app.post('/system/engine/:action', { preHandler: app.requireRole('owner', 'operator') }, async (request) => {
    const action = String(request.params?.action || '').toLowerCase();
    const subject = config.engine.container;
    let result;
    try {
      result = await engineAction(action);
    } catch (err) {
      logEvent({
        actor: request.account.email,
        action: 'engine.failed',
        subject,
        detail: `${action}: ${err.message}`,
        ip: request.ip,
      });
      throw badRequest(`Could not ${action} the engine: ${err.message}`);
    }
    if (!result.ok) throw badRequest(result.error);
    logEvent({
      actor: request.account.email,
      action: 'engine.powered',
      subject,
      detail: result.alreadyRunning ? 'start (already running)' : result.alreadyStopped ? 'stop (already stopped)' : action,
      ip: request.ip,
    });
    return result;
  });

  /* -------------------------------------------------------------- console -- */
  // Asterisk's own CLI, through the AMI session this platform already holds.
  // Reading the link is part of the console; typing a command can change the
  // switch, so it is an operator action and every command is audited.

  app.get('/system/asterisk', { preHandler: app.authenticate }, async () => consoleStatus());

  app.post('/system/asterisk/command', { preHandler: app.requireRole('owner', 'operator') }, async (request) => {
    const command = v.str(request.body?.command, { name: 'command', max: COMMAND_LIMIT });
    const result = await runCommand(command);
    logEvent({
      actor: request.account.email,
      action: result.ok ? 'asterisk.command' : 'asterisk.command_failed',
      subject: command.slice(0, 120),
      detail: result.ok ? `${result.response} in ${result.ms} ms` : result.error,
      ip: request.ip,
    });
    if (!result.ok) throw badRequest(result.error);
    return result;
  });

  app.get('/system/config-preview', { preHandler: app.authenticate }, async (request) => {
    const files = previewConfiguration();
    const only = v.str(request.query?.file, { name: 'file', max: 40, required: false });
    if (only) {
      if (!files[only]) throw notFound(`No generated file named ${only}`);
      return { file: only, content: files[only] };
    }
    return { files: Object.fromEntries(Object.entries(files).map(([name, content]) => [name, content])) };
  });

  app.get('/system/domains', { preHandler: app.authenticate }, async () => ({
    items: db_.all('SELECT * FROM domains ORDER BY sort_order, host').map(domainView),
    configured: config.directory.domains,
  }));

  app.patch('/system/domains/:slug', { preHandler: app.requireRole('owner') }, async (request) => {
    const row = db_.get('SELECT * FROM domains WHERE slug = ?', [request.params.slug]);
    if (!row) throw notFound('Domain not found');
    const body = request.body || {};
    const patch = {};
    if (body.label !== undefined) patch.label = v.str(body.label, { name: 'label', max: 80 });
    if (body.tagline !== undefined) patch.tagline = v.str(body.tagline, { name: 'tagline', max: 160, required: false });
    if (body.accent !== undefined) {
      patch.accent = v.str(body.accent, { name: 'accent', max: 9, pattern: /^#[0-9a-fA-F]{3,8}$/ });
    }
    if (body.scope !== undefined) patch.scope = v.str(body.scope, { name: 'scope', max: 2, required: false }) || 'world';
    if (body.enabled !== undefined) patch.enabled = v.bool(body.enabled) ? 1 : 0;
    if (body.sortOrder !== undefined) patch.sort_order = v.integer(body.sortOrder, { name: 'sortOrder', min: 0, max: 9999 });
    if (!Object.keys(patch).length) throw badRequest('Nothing to update');
    const sets = Object.keys(patch).map((k) => `${k} = ?`).join(', ');
    db_.run(`UPDATE domains SET ${sets} WHERE slug = ?`, [...Object.values(patch), row.slug]);
    logEvent({ actor: request.account.email, action: 'system.domain_updated', subject: row.slug, ip: request.ip });
    return { domain: domainView(db_.get('SELECT * FROM domains WHERE slug = ?', [row.slug])) };
  });

  app.get('/system/keys', { preHandler: app.authenticate }, async () => ({
    items: db_
      .all('SELECT id, label, prefix, scope, created_at, last_used_at, revoked_at FROM api_keys ORDER BY created_at DESC')
      .map((k) => ({
        id: k.id,
        label: k.label,
        prefix: k.prefix,
        scope: k.scope,
        createdAt: k.created_at,
        lastUsedAt: k.last_used_at,
        revokedAt: k.revoked_at,
      })),
  }));

  app.post('/system/keys', { preHandler: app.requireRole('owner') }, async (request, reply) => {
    const body = request.body || {};
    const label = v.str(body.label, { name: 'label', max: 80 });
    const scope = v.str(body.scope, { name: 'scope', max: 120, required: false, fallback: 'registry:read' });
    const { secret, prefix, hash } = newApiKey();
    db_.run('INSERT INTO api_keys (id, label, prefix, key_hash, scope) VALUES (?, ?, ?, ?, ?)', [
      `key_${Date.now().toString(36)}`,
      label,
      prefix,
      hash,
      scope,
    ]);
    logEvent({ actor: request.account.email, action: 'system.key_created', subject: label, ip: request.ip });
    reply.status(201);
    // The only time the secret is ever returned.
    return { key: secret, prefix, label, scope };
  });

  app.delete('/system/keys/:id', { preHandler: app.requireRole('owner') }, async (request) => {
    const row = db_.get('SELECT * FROM api_keys WHERE id = ?', [request.params.id]);
    if (!row) throw notFound('Key not found');
    db_.run('UPDATE api_keys SET revoked_at = ? WHERE id = ?', [now(), row.id]);
    logEvent({ actor: request.account.email, action: 'system.key_revoked', subject: row.label, ip: request.ip });
    return { ok: true };
  });

  /* ------------------------------------------------------------------ vault -- */
  // Credentials live here, not in the image. The API returns names, hints and
  // dates only: once a value is stored there is no endpoint that echoes it.

  app.get('/system/brand', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    brand: brand(),
    public: publicBrand(),
  }));

  /**
   * White-label edit. The accent color is validated as a hex value because it
   * is written into a stylesheet, and the logo as an http(s) URL because it is
   * fetched by every visitor's browser.
   */
  app.put('/system/brand', { preHandler: app.requireRole('owner') }, async (request) => {
    const result = saveBrand(request.body || {});
    if (!result.ok) throw badRequest(result.errors.join('; '));
    logEvent({
      actor: request.account.email,
      action: 'brand.updated',
      subject: result.brand.name,
      detail: result.brand.vendor,
      ip: request.ip,
    });
    return { brand: result.brand, public: publicBrand(), channels: channelStatus() };
  });

  /**
   * The on-screen low-allowance warning, and the switch that turns it off.
   *
   * The email warnings are the record and are not affected by this: an operator
   * may stop the in-product banner — a white-label deployment with its own
   * notifications, say — without going silent on a customer running out of
   * texts.
   */
  app.get('/system/ai-numbers', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    banner: { enabled: bannerEnabled() },
    // The price book reads the bundle from the same setting the portal charges
    // from, so a staff page cannot quote a size or price the buy button does
    // not use. The prorated figure is today's, not a stored price.
    topup: { ...textTopup(), prorated: topupOffer() },
  }));

  app.put('/system/ai-numbers', { preHandler: app.requireRole('owner') }, async (request) => {
    const enabled = v.bool(request.body?.banner, bannerEnabled());
    const body = request.body || {};
    let topup = textTopup();
    // The bundle is edited from the same row the portal sells, so this write is
    // owner-only and validated like a price anywhere else: a real count, whole
    // cents, and never a negative charge.
    if (body.bundle !== undefined) {
      const messages = v.integer(body.bundle?.messages, { name: 'bundle.messages', min: 1, max: 1_000_000 });
      const priceCents = v.integer(body.bundle?.priceCents, { name: 'bundle.priceCents', min: 0, max: 10_000_000 });
      topup = saveTextTopup({ messages, priceCents }, { actor: request.account.email, ip: request.ip });
    }
    return {
      banner: { enabled: saveBannerEnabled(enabled, { actor: request.account.email, ip: request.ip }) },
      topup: { ...topup, prorated: topupOffer() },
    };
  });

  /**
   * The model is a real round trip, not a key-shaped string in a field. A
   * gateway can hold a key that is wrong, expired or out of credit, and the
   * grader would silently fall back to rules for weeks.
   */
  app.post('/system/ai/test', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    status: aiStatus(),
    test: await testAi(),
  }));

  app.get('/system/vault', { preHandler: app.requireRole('owner') }, async () => ({
    items: listSecrets(),
    channels: channelStatus(),
  }));

  app.put('/system/vault/:name', { preHandler: app.requireRole('owner') }, async (request) => {
    const body = request.body || {};
    const value = v.str(body.value, { name: 'value', max: 4096 });
    const secret = putSecret(request.params.name, value, request.account.email);
    // The name and the hint are logged; the value is not, anywhere.
    logEvent({
      actor: request.account.email,
      action: 'system.secret_set',
      subject: secret.name,
      detail: secret.hint,
      ip: request.ip,
    });
    return { secret, channels: channelStatus() };
  });

  app.delete('/system/vault/:name', { preHandler: app.requireRole('owner') }, async (request) => {
    const removed = deleteSecret(request.params.name);
    if (!removed) throw notFound('No secret with that name');
    logEvent({
      actor: request.account.email,
      action: 'system.secret_deleted',
      subject: String(request.params.name).toUpperCase(),
      ip: request.ip,
    });
    return { ok: true, channels: channelStatus() };
  });

  /** Proves the stored key actually reaches the provider, from the container. */
  app.post('/system/email/test', { preHandler: app.requireRole('owner') }, async (request) => {
    const to = v.email(request.body?.to || request.account.email, { name: 'to' });
    const result = await sendEmail({
      to,
      subject: 'Telno test message',
      text:
        'This is a test from your Telno platform.\n\n' +
        'If it arrived, the mail key in Settings → Email delivery is working and invoice ' +
        'resends, directory verification codes and reports will use the same provider.',
    });
    logEvent({
      actor: request.account.email,
      action: 'system.email_tested',
      subject: to,
      detail: result.delivered ? `sent via ${result.provider}` : `failed: ${result.error}`,
      ip: request.ip,
    });
    return { sent: result.delivered, provider: result.provider, error: result.error || null, to };
  });

  /**
   * Proves the stored SMS credentials reach Twilio and that a handset answers.
   *
   * Same reasoning as the mail test: a SID and token can be wrong, expired or
   * belong to a trial account that has not verified this number, and none of
   * that shows up until somebody is waiting for a code that never arrives.
   */
  app.get('/system/sms', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    configured: twilioConfigured(),
    source: twilioSource(),
    from: twilioCredentials().from,
    provider: twilioConfigured() ? 'twilio' : 'console',
  }));

  app.post('/system/sms/test', { preHandler: app.requireRole('owner', 'operator') }, async (request) => {
    const to = v.str(request.body?.to, { name: 'to', min: 7, max: 24 });
    const result = await sendSms({
      to,
      body:
        'This is a test from your Telno platform. If it arrived, the Twilio credentials ' +
        'in Settings → Text messages are working, and verification codes will be texted the same way.',
    });
    logEvent({
      actor: request.account.email,
      action: 'system.sms_tested',
      subject: to,
      detail: result.delivered ? `sent via ${result.provider}` : `failed: ${result.error}`,
      ip: request.ip,
    });
    return { sent: result.delivered, provider: result.provider, error: result.error || null, to };
  });

  app.get('/system/events', { preHandler: app.authenticate }, async (request) => ({
    items: recentEvents(v.integer(request.query?.limit, { name: 'limit', min: 1, max: 200, required: false, fallback: 50 })),
  }));
}
