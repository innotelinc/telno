import { db_ } from '../db/index.js';
import { logEvent } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { deleteMessage } from '../lib/sms.js';
import { phoneTextsTokenMatches } from '../lib/phone-texts.js';

/**
 * Texts on a Yealink handset, as an XML Browser page.
 *
 * The handset's own SMS inbox is a local store with no remote delete: a text
 * removed in the console stays on the phone. This screen is the phone's second
 * view — it reads the same rows the console does, and the Delete softkey runs
 * the same `deleteMessage` the console runs, so a deletion reaches Telno and the
 * carrier from the handset too.
 *
 * Yealink fetches these pages over plain HTTP(S) from the phone itself, which
 * has no session, so the token in the URL is the credential. Only inbound texts
 * are listed: this is the phone's inbox, not the outbound log.
 */

const escapeXml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

const clipped = (value, max) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

const stamp = (value) => {
  const date = new Date(value || '');
  if (Number.isNaN(date.getTime())) return '';
  return date.toISOString().slice(5, 16).replace('T', ' ');
};

const xml = (body) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n${body}\n`;

/**
 * Absolute, because the handset does not resolve a relative URI: the XML
 * Browser opens whatever string is in `<URI>`, and `/api/...` is not a URL it
 * can fetch. The host is the one the phone used, so a LAN address stays a LAN
 * address even when the platform's public origin is something else.
 */
const origin = (request) => {
  const proto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() || 'http';
  const host = String(request.headers['x-forwarded-host'] || request.headers.host || '').trim();
  return host ? `${proto}://${host}` : '';
};

const listUrl = (request) => {
  const token = String(request.query?.token || '');
  return `${origin(request)}/api/public/phone/texts?token=${encodeURIComponent(token)}`;
};

function listScreen(rows, request, { title = 'Texts', beep = 'no' } = {}) {
  const items = rows
    .map(
      (row, index) => `  <MenuItem index="${index}">
    <Title>${escapeXml(clipped(`${row.direction === 'outbound' ? 'To ' : ''}${row.direction === 'outbound' ? row.to_e164 : row.from_e164} · ${stamp(row.sent_at)}`, 42))}</Title>
    <URI>${escapeXml(`${origin(request)}/api/public/phone/texts/${row.id}?token=${encodeURIComponent(String(request.query?.token || ''))}`)}</URI>
  </MenuItem>`
    )
    .join('\n');
  return xml(`<YealinkIPPhoneTextMenu defaultIndex="0" Beep="${beep}" timeout="60">
  <Title>${escapeXml(title)}</Title>
  <Prompt>${rows.length ? 'Press a text to read or delete' : 'No texts'}</Prompt>
${items}
</YealinkIPPhoneTextMenu>`);
}

function detailScreen(row, request) {
  const token = String(request.query?.token || '');
  const deleteUrl = `${origin(request)}/api/public/phone/texts/${row.id}/delete?token=${encodeURIComponent(token)}`;
  const body = clipped(row.body, 160);
  return xml(`<YealinkIPPhoneFormattedTextScreen Beep="no" timeout="60" CancelAction="${escapeXml(listUrl(request))}">
  <Line>${escapeXml(clipped(row.from_e164 || 'unknown', 36))}</Line>
  <Line>${escapeXml(stamp(row.sent_at))}</Line>
  <Line>${escapeXml(clipped(body.slice(0, 80), 80))}</Line>
  <Line>${escapeXml(clipped(body.slice(80, 160), 80))}</Line>
  <SoftKeyItem>
    <Name>Delete</Name>
    <URL>${escapeXml(deleteUrl)}</URL>
    <Position>4</Position>
  </SoftKeyItem>
  <SoftKeyItem>
    <Name>Back</Name>
    <URL>${escapeXml(listUrl(request))}</URL>
    <Position>1</Position>
  </SoftKeyItem>
</YealinkIPPhoneFormattedTextScreen>`);
}

function deletedScreen(request) {
  return xml(`<YealinkIPPhoneTextScreen Beep="yes" timeout="4">
  <Title>Deleted</Title>
  <Text>Removed from Telno and the carrier. The handset's own inbox copy is separate.</Text>
  <URI>${escapeXml(listUrl(request))}</URI>
</YealinkIPPhoneTextScreen>`);
}

export default async function phoneTextsRoutes(app) {
  /** A phone with no valid token gets 404, not a login page it cannot use. */
  const requireToken = async (request) => {
    if (!phoneTextsTokenMatches(request.query?.token)) throw notFound('Unknown texts page');
  };

  const recent = () =>
    db_.all(
      "SELECT * FROM messages WHERE direction = 'inbound' AND channel IN ('sms','mms') ORDER BY sent_at DESC LIMIT 20"
    );

  app.get('/public/phone/texts', { preHandler: requireToken }, async (request, reply) => {
    reply.type('text/xml').send(listScreen(recent(), request));
  });

  app.get('/public/phone/texts/:id', { preHandler: requireToken }, async (request, reply) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    if (!row) {
      reply.type('text/xml').send(listScreen(recent(), request, { title: 'Text not found', beep: 'yes' }));
      return;
    }
    reply.type('text/xml').send(detailScreen(row, request));
  });

  // A GET, because the XML Browser softkey can only fetch a URL. The token in
  // the query is what authorizes it; there is no method to make this a POST.
  app.get('/public/phone/texts/:id/delete', { preHandler: requireToken }, async (request, reply) => {
    const row = db_.get('SELECT * FROM messages WHERE id = ?', [request.params.id]);
    if (row) {
      const result = await deleteMessage(row, { actor: 'handset', ip: request.ip });
      logEvent({
        actor: 'handset',
        action: 'sms.deleted_from_handset',
        subject: row.id,
        detail: `carrier ${result.carrierDeleted ? 'deleted' : 'copy not held'}`,
        ip: request.ip,
      });
    }
    reply.type('text/xml').send(row ? deletedScreen(request) : listScreen(recent(), request, { title: 'Text not found', beep: 'yes' }));
  });
}
