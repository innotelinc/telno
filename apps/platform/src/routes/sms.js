/**
 * Inbound texts, from the carrier and from the switch.
 *
 * The switch path needs no route at all: the dialplan writes the text to the
 * inbox and `sweepSmsInbox` picks it up. This route is the other way in — the
 * carrier posting to a URL it was given — which works even on a trunk whose
 * SIP MESSAGE handling is not set up yet.
 *
 * A carrier has no session, so this is under `/api/public`: the token in the URL
 * is what proves the caller is the carrier, and it is compared in constant time.
 * Both paths end in `recordInbound`, which is what makes a text that arrives
 * twice one row.
 */
import { config } from '../config.js';
import { logEvent } from '../lib/audit.js';
import { notFound } from '../lib/errors.js';
import { recordInbound, smsStatus, tokenMatches } from '../lib/sms.js';
import { clearConsent, optOutList } from '../lib/sms-optout.js';

export default async function smsRoutes(app) {
  await app.register(async (scope) => {
    // VoIP.ms posts a form, not JSON. Parsing it here keeps the rest of the API
    // strict about content types.
    scope.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (request, body, done) => {
      try {
        done(null, Object.fromEntries(new URLSearchParams(body || '')));
      } catch (err) {
        done(err);
      }
    });

    // VoIP.ms saves this URL by asking it for a page, then delivers every text by
    // substituting the message into that same URL's query ({ID}, {TO}, {FROM},
    // {MESSAGE}) and sending a GET. A GET with no message is the save check:
    // answer `ok` and store nothing. A GET carrying one is a delivery and takes
    // the same path as the POST, so a retry is one row and not two. The body is
    // the literal `ok` because URL Callback Retry is driven by that text, not by
    // the status code.
    scope.get('/public/sms/voipms', async (request, reply) => {
      const query = request.query && typeof request.query === 'object' ? request.query : {};
      const token = String(request.headers['x-sms-token'] || query.token || '');
      const carriesText = Boolean(query.from || query.src || query.to || query.did || query.message);
      if (!carriesText) return reply.type('text/plain').send('ok');
      if (!tokenMatches(token)) {
        logEvent({ actor: 'carrier', action: 'sms.webhook_rejected', detail: 'bad token', ip: request.ip });
        reply.status(401);
        return reply.type('text/plain').send('bad token');
      }
      recordInbound({
        from: query.from || query.src || query.caller || query.sender,
        to: query.to || query.did || query.dst,
        body: query.message || query.body || query.text || query.content,
        type: query.type || query.content_type || '',
        media: query.media || query.mediaUrl || query.files,
        providerId: query.id || query.message_id || query.uid,
      });
      return reply.type('text/plain').send('ok');
    });

    scope.post(
      '/public/sms/voipms',
      { config: { rateLimit: { max: 120, timeWindow: '1 minute' } } },
      async (request, reply) => {
        const body = request.body && typeof request.body === 'object' ? request.body : {};
        const token = String(request.headers['x-sms-token'] || request.query?.token || body.token || '');
        if (!tokenMatches(token)) {
          // 401 rather than 200: a wrong token is a configuration fault an
          // operator has to see, not a delivery that silently vanishes.
          logEvent({ actor: 'carrier', action: 'sms.webhook_rejected', detail: 'bad token', ip: request.ip });
          reply.status(401);
          return { error: { code: 'bad_token', message: 'The SMS callback token does not match' } };
        }
        const result = recordInbound({
          from: body.from || body.src || body.caller || body.sender,
          to: body.to || body.did || body.dst,
          body: body.message || body.body || body.text || body.content,
          type: body.type || body.content_type || '',
          media: body.media || body.media_url || body.mediaUrl,
          providerId: body.id || body.message_id || body.uid,
        });
        // A retry the carrier made after it already succeeded is answered 200:
        // the text is stored, and asking it to try again would only repeat that.
        reply.status(result.duplicate ? 200 : 201);
        return { ok: true, kind: result.channel, id: result.id, duplicate: result.duplicate };
      }
    );
  });

  /**
   * What the Messages and Health screens can say about this install.
   *
   * Staff only: the answer carries the callback URL, and that URL carries the
   * token. Left open, anyone on the internet could read the token and post
   * texts into the console as if they were the carrier.
   */
  app.get('/sms/health', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    ...(await smsStatus()),
    publicUrl: config.publicUrl,
  }));

  /**
   * Who has asked not to be texted.
   *
   * A STOP is invisible unless someone can read it: the send path refuses the
   * number, and this is where an operator finds out why a customer cannot be
   * reached. Staff only, because the list is the set of numbers this platform
   * has texted and been told to stop.
   */
  app.get('/sms/optouts', { preHandler: app.requireRole('owner', 'operator') }, async () => ({
    items: optOutList(),
  }));

  /**
   * Clear a request by hand.
   *
   * For a STOP sent to the wrong number, or a customer who asked for texts to
   * resume in person. Consent given out loud is still consent; the platform
   * should not need a database edit to accept it.
   */
  app.delete(
    '/sms/optouts/:number',
    { preHandler: app.requireRole('owner', 'operator') },
    async (request) => {
      const number = String(request.params.number || '').trim();
      if (!clearConsent(number)) throw notFound(`${number} has not asked to stop receiving texts`);
      logEvent({
        actor: request.account.email,
        action: 'sms.optout_cleared',
        subject: number,
        ip: request.ip,
      });
      return { ok: true };
    }
  );
}
