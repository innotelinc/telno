/**
 * Provider adapters.
 *
 * Telno is the provider: every fax is handed to the console's switch, which
 * transmits it with res_fax over the SIP trunk. The simulator is not a product
 * option — it exists only under FAXLINE_DEV_TOOLS so the test suite can run
 * without a phone line.
 *
 *   { id, name, mode, requiredEnv, isConfigured(), send({fax, files, callbackUrl}), cancel(fax) }
 */
import { digits, money } from './util.js';

const env = (key) => String(process.env[key] ?? '').trim();

const simulator = {
  id: 'simulator',
  name: 'Local test simulator',
  mode: 'simulated',
  docsUrl: 'https://example.com/faxline/providers',
  requiredEnv: [],
  isConfigured: () => true,
  describe: () =>
    'Test transport: registered only under FAXLINE_DEV_TOOLS. Renders here and marks delivery without a phone line; never used by a deployment.',
  async send({ fax }) {
    return {
      providerRef: `sim_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      accepted: true,
      transport: 'simulated',
      note: `Simulated ${fax.pages} page(s) at ${fax.quality} quality.`,
    };
  },
  async cancel() {
    return true;
  },
};

const telnyx = {
  id: 'telnyx',
  name: 'Telnyx Programmable Fax',
  mode: 'live',
  docsUrl: 'https://developers.telnyx.com/docs/fax',
  requiredEnv: ['TELNYX_API_KEY', 'TELNYX_CONNECTION_ID'],
  isConfigured: () => Boolean(env('TELNYX_API_KEY') && env('TELNYX_CONNECTION_ID')),
  describe: () => 'Live: sends the rendered PDF to Telnyx, which delivers it to the PSTN and reports status by webhook.',
  async send({ fax, files, callbackUrl }) {
    const form = new FormData();
    form.set('connection_id', env('TELNYX_CONNECTION_ID'));
    form.set('from', digits(env('FAX_FROM_NUMBER') || fax.from_number));
    form.set('to', digits(fax.to_number));
    form.set('webhook_url', callbackUrl);
    form.set('webhook_failover_url', callbackUrl);
    form.set('monochrome', 'true');
    const document = files[0];
    if (!document) throw new Error('Telnyx requires at least one document to transmit.');
    form.append(
      'media',
      new Blob([document.buffer], { type: document.mime || 'application/pdf' }),
      document.name || 'fax.pdf',
    );

    const response = await fetch('https://api.telnyx.com/v2/faxes', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('TELNYX_API_KEY')}` },
      body: form,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = payload?.errors?.[0]?.detail || payload?.errors?.[0]?.title || `Telnyx responded ${response.status}`;
      throw new Error(detail);
    }
    return { providerRef: payload?.data?.id ?? null, accepted: true, transport: 'telnyx' };
  },
  async cancel(fax) {
    if (!fax.provider_ref) return false;
    const response = await fetch(`https://api.telnyx.com/v2/faxes/${fax.provider_ref}/actions/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env('TELNYX_API_KEY')}` },
    });
    return response.ok;
  },
};

const webhook = {
  id: 'webhook',
  name: 'Custom HTTP provider',
  mode: 'live',
  docsUrl: '',
  requiredEnv: ['FAX_SEND_URL'],
  isConfigured: () => Boolean(env('FAX_SEND_URL')),
  describe: () =>
    'Live: POSTs the fax envelope and base64 document to your own gateway, which must reply with { "providerRef", "status" }. Report progress to /api/webhooks/provider.',
  async send({ fax, files, callbackUrl }) {
    const document = files[0];
    const response = await fetch(env('FAX_SEND_URL'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env('FAX_SEND_TOKEN') ? { Authorization: `Bearer ${env('FAX_SEND_TOKEN')}` } : {}),
      },
      body: JSON.stringify({
        faxId: fax.id,
        from: digits(fax.from_number),
        to: digits(fax.to_number),
        subject: fax.subject,
        pages: fax.pages,
        quality: fax.quality,
        callbackUrl,
        document: document
          ? { name: document.name, mime: document.mime, base64: document.buffer.toString('base64') }
          : null,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(payload?.error || `Provider gateway responded ${response.status}`);
    return {
      providerRef: payload.providerRef ?? payload.id ?? null,
      accepted: payload.status !== 'failed',
      transport: 'custom',
    };
  },
  async cancel(fax) {
    if (!env('FAX_CANCEL_URL') || !fax.provider_ref) return false;
    const response = await fetch(env('FAX_CANCEL_URL'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(env('FAX_SEND_TOKEN') ? { Authorization: `Bearer ${env('FAX_SEND_TOKEN')}` } : {}),
      },
      body: JSON.stringify({ providerRef: fax.provider_ref }),
    });
    return response.ok;
  },
};

/**
 * The switch, through the console.
 *
 * Telno owns the wire: it stages the document and dials it with res_fax over the
 * SIP trunk voice already uses, so a fax sent here and one sent from the console
 * take the same path and appear in both histories. There is no carrier and no
 * per-page charge, which is the whole reason the console exists.
 *
 * `poll` is how a result comes back: the switch reports the transmission on its
 * own AMI events, so the workspace asks the console which way its row went
 * rather than waiting for a webhook that would be a second opinion about the
 * same call.
 */
const telnoBase = () => (env('TELNO_URL') || 'http://127.0.0.1:8080').replace(/\/+$/, '');

const telno = {
  id: 'telno',
  name: 'Telno switch (res_fax)',
  mode: 'live',
  docsUrl: '',
  requiredEnv: ['TELNO_URL', 'FAXLINE_TOKEN'],
  isConfigured: () => Boolean(env('TELNO_URL') && env('FAXLINE_TOKEN')),
  describe: () =>
    'Live: hands the document to the Telno switch, which transmits it with res_fax over the SIP trunk — no carrier, no per-page fee — and reports the result back here.',
  async send({ fax, files, coverPdf }) {
    const attachments = (files || []).filter((file) => file && file.buffer);
    // The cover page goes first, then the attachments in the order the sender
    // arranged them. The console joins PDFs with ghostscript; anything it cannot
    // join stays on the old single-document path rather than losing the cover.
    const mergeable = Boolean(coverPdf) && attachments.every((file) => String(file.mime || '') === 'application/pdf');
    const documents = mergeable ? [coverPdf, ...attachments] : attachments;
    const asDocument = (file) => ({ name: file.name, mime: file.mime, base64: file.buffer.toString('base64') });
    const response = await fetch(`${telnoBase()}/api/faxline/outbound`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-faxline-token': env('FAXLINE_TOKEN'),
      },
      body: JSON.stringify({
        // The workspace's own id, stable across a restart: the console treats a
        // second POST carrying it as the same fax and does not dial again. A
        // retry is a different transmission, so it carries its own ref; reusing
        // the first one would be answered with the old row and never dial.
        ref: fax.attempts > 1 ? `${fax.id}.${fax.attempts}` : fax.id,
        from: digits(fax.from_number),
        to: digits(fax.to_number),
        subject: fax.subject,
        body: fax.note,
        pages: fax.pages,
        documents: documents.length > 1 ? documents.map(asDocument) : null,
        document: documents.length === 1 ? asDocument(documents[0]) : null,
      }),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = payload?.error?.message || payload?.error || `the console answered ${response.status}`;
      throw new Error(String(detail));
    }
    const id = payload?.fax?.id;
    if (!id) throw new Error('the console accepted the fax but returned no id to follow.');
    return { providerRef: id, accepted: payload?.fax?.status !== 'failed', transport: 'telno' };
  },
  /** The console's own row for this transmission: queued, sending, delivered, failed. */
  async poll(fax) {
    if (!fax.provider_ref) return { status: 'pending' };
    const response = await fetch(
      `${telnoBase()}/api/faxline/outbound/${encodeURIComponent(fax.provider_ref)}`,
      { headers: { 'x-faxline-token': env('FAXLINE_TOKEN') } },
    );
    // A 404 is not "not yet": the console has no such row, so no result can
    // ever arrive. Saying so settles the row now instead of leaving it sending
    // until the poll window runs out.
    if (response.status === 404) {
      return { status: 'failed', error: 'The switch no longer has this transmission — send it again.' };
    }
    if (!response.ok) return { status: 'pending' };
    const payload = await response.json().catch(() => ({}));
    const state = payload?.fax || {};
    return { status: state.status || 'pending', error: state.error || '', pages: state.pages || null };
  },
  async cancel() {
    // Once res_fax has the channel, hanging it up from here would be a second
    // control path for the same call. The workspace row is cancelled; the
    // console's history keeps what the switch actually did.
    return false;
  },
};

/** Test-only adapters are registered when the environment asks for them. */
const devTools = () => env('FAXLINE_DEV_TOOLS') === '1';
const adapters = () => (devTools() ? [simulator, telno, telnyx, webhook] : [telno, telnyx, webhook]);
const REGISTRY = () => Object.fromEntries(adapters().map((provider) => [provider.id, provider]));

/** True when this workspace is wired to the console's own switch. */
const internalSwitchConfigured = () => Boolean(env('TELNO_URL') && env('FAXLINE_TOKEN'));

/**
 * What a requested provider with no credentials is: a refusal, not a
 * simulation.
 *
 * Falling back to the simulator made a misconfigured deployment look healthy —
 * rows marked delivered that never reached a phone line. A send now fails with
 * the reason, and the row says so.
 */
function unavailable(requested) {
  const name = requested || 'The requested provider';
  return {
    id: 'unavailable',
    name: `${name} (not configured)`,
    mode: 'unconfigured',
    docsUrl: '',
    requiredEnv: [],
    isConfigured: () => false,
    describe: () => `${name} has no credentials in this environment, so no fax will be transmitted.`,
    async send() {
      throw new Error(`${name} is not configured; the fax was not transmitted.`);
    },
    async cancel() {
      return false;
    },
  };
}

/**
 * The adapter this deployment sends through.
 *
 * The internal switch is the platform's own wire, not an optional carrier: when
 * the console bridge is configured (`TELNO_URL` and `FAXLINE_TOKEN`), it is the
 * provider unless an external adapter is named. With no bridge configured there
 * is no carrier at all, so a send says so instead of pretending to deliver.
 * `FAX_PROVIDER=simulator` does nothing outside FAXLINE_DEV_TOOLS.
 */
export function getProvider() {
  const requested = (env('FAX_PROVIDER') || '').toLowerCase();
  if (!requested || requested === 'simulator') {
    if (internalSwitchConfigured()) return telno;
    if (devTools() && requested === 'simulator') return simulator;
    return unavailable('telno');
  }
  const provider = REGISTRY()[requested];
  if (!provider || !provider.isConfigured()) return unavailable(requested);
  return provider;
}

export function providerStatus() {
  const named = (env('FAX_PROVIDER') || '').toLowerCase();
  const requested = named && !(named === 'simulator' && (internalSwitchConfigured() || !devTools()))
    ? named
    : internalSwitchConfigured()
      ? 'telno'
      : devTools() && named === 'simulator'
        ? 'simulator'
        : 'telno';
  const active = getProvider();
  return {
    requested,
    active: active.id,
    name: active.name,
    mode: active.mode,
    configured: active.isConfigured(),
    description: active.describe(),
    docsUrl: active.docsUrl,
    requiredEnv: active.requiredEnv,
    configuredEnv: active.requiredEnv.filter((key) => Boolean(env(key))),
    fallback: requested !== active.id,
    available: adapters().map((provider) => ({
      id: provider.id,
      name: provider.name,
      mode: provider.mode,
      requiredEnv: provider.requiredEnv,
      configured: provider.isConfigured(),
      description: provider.describe(),
    })),
  };
}

export function estimateCost(pages, quality) {
  const rates = { standard: 7, fine: 9, ultra: 12 };
  const rate = rates[quality] ?? rates.standard;
  return { cents: pages * rate, rate, label: money(pages * rate) };
}
