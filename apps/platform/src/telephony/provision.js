import { contextForNumberId, numberGreetingContexts } from '../lib/number-greetings.js';
import { writeFileSync, mkdirSync, existsSync, chmodSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { db_ } from '../db/index.js';
import { config } from '../config.js';
import { callerIdString } from '../lib/scif.js';
import { dograhConnection } from '../lib/dograh.js';
import { answeringAgents, coveringAgents, agentKindLabel } from '../lib/agent-numbers.js';

/**
 * The database is the source of truth; Asterisk config is generated, never
 * hand-edited. One `apply` produces a full, deterministic configuration, so a
 * broken file is always one click away from correct.
 */

const safe = (value, fallback = '') =>
  String(value ?? '')
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .slice(0, 64) || fallback;

const plain = (value) => String(value ?? '').replace(/[\r\n"]/g, ' ').slice(0, 80);
const phoneDigits = (value) => String(value ?? '').replace(/\D/g, '');
/**
 * The number the callee sees: a DID this account owns, carried in the trunk's
 * `from_user` column. The authenticated account is `username` and is a
 * different thing: VoIP.ms refuses an INVITE whose From user is not the
 * sub-account (403) and one whose caller ID it cannot verify (503).
 */
const trunkCallerId = (trunk) => {
  const digits = phoneDigits(trunk?.from_user);
  return digits.length >= 10 && digits.length <= 15 ? digits : '';
};
const sectionName = (prefix, value) => `${prefix}-${safe(value, 'x')}`;
/** SIP domain for From/To headers: never the container's hex hostname. */
const sipDomain = () => safe(config.telephony.sipDomain, 'localhost');

/**
 * The IANA name Asterisk can be handed, or ''. Empty means the argument is left
 * off and the switch's own clock decides. The name is checked through Intl
 * before it can reach a dialplan line: Asterisk loads a line naming a zone it
 * cannot resolve without any error and then evaluates that condition as false,
 * so a typo would silently never match.
 */
const resolvedZones = new Map();
export function dialplanTimeZone(value) {
  const zone = String(value ?? '').trim();
  if (!zone || zone.toLowerCase() === 'system') return '';
  if (resolvedZones.has(zone)) return resolvedZones.get(zone);
  let resolved = '';
  try {
    resolved = new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone || '';
  } catch {
    resolved = '';
  }
  resolvedZones.set(zone, resolved);
  return resolved;
}

/**
 * The zone a time group means when it does not name one: `telephony.timezone`.
 * Not set is a real answer — the switch's clock — and the generator says so
 * rather than guessing a region the platform does not have.
 */
const defaultDialplanTimeZone = () =>
  dialplanTimeZone(db_.get("SELECT value FROM settings WHERE key = 'telephony.timezone'")?.value);

/**
 * GotoIfTime takes `HH:MM` and weekday names, and `safe()` would eat the colon
 * (`09:00` → `0900`), so the two are matched against their own shapes instead.
 */
export const TIME_OF_DAY = /^([01]\d|2[0-3]):[0-5]\d$/;
const WEEKDAY = '(mon|tue|wed|thu|fri|sat|sun)';
export const DAYS = new RegExp(`^(\\*|${WEEKDAY}(-${WEEKDAY})?(&${WEEKDAY}(-${WEEKDAY})?)*)$`);

export function generateConfigs(options = {}) {
  // What the generator had to leave out of the files travels with them: the
  // switch still gets a valid dialplan, and `apply` can say what it is not
  // doing instead of looking clean.
  const warnings = Array.isArray(options.warnings) ? options.warnings : [];
  const extensions = db_.all('SELECT * FROM extensions WHERE enabled = 1 ORDER BY extension');
  const trunks = db_.all('SELECT * FROM trunks WHERE enabled = 1 ORDER BY name');
  const flows = db_.all('SELECT * FROM ivr_flows WHERE enabled = 1 ORDER BY extension');
  // Time conditions are read whole: a disabled one is simply not generated, and
  // a group with no condition pointing at it costs nothing.
  const timeGroups = db_.all('SELECT * FROM time_groups ORDER BY name');
  const timeConditions = db_.all('SELECT * FROM time_conditions WHERE enabled = 1 ORDER BY number');
  // Every number a line answers, not only the one it presents: a line holds one
  // primary DID and any number of extra ones, and a call to any of them rings it.
  const dids = db_.all(
    `SELECT n.id AS number_id, n.e164, n.fax_mode, e.extension, e.display_name, n.account_id,
            e.record_calls, e.scif
       FROM numbers n
       JOIN extensions e ON e.number_id = n.id
      WHERE e.enabled = 1
     UNION
     SELECT n.id, n.e164, n.fax_mode, e.extension, e.display_name, n.account_id,
            e.record_calls, e.scif
       FROM extension_numbers en
       JOIN numbers n ON n.id = en.number_id
       JOIN extensions e ON e.id = en.extension_id
      WHERE e.enabled = 1`
  );
  // A number marked as a fax line does not need an extension to be reachable:
  // the switch answers it, so a fax-only DID is a real destination on its own.
  if (config.fax.enabled) {
    dids.push(
      ...db_.all(
        `SELECT n.id AS number_id, n.e164, n.fax_mode, '' AS extension, '' AS display_name
           FROM numbers n
          WHERE n.fax_mode = 'fax'
            AND n.id NOT IN (SELECT number_id FROM extensions WHERE number_id IS NOT NULL)
            AND n.id NOT IN (SELECT number_id FROM extension_numbers)`
      )
    );
  }
  // Active voice agents own a recording policy for the number they answer: the
  // switch has to know it, because only the dialplan can start MixMonitor.
  const agents = db_.all(
    `SELECT name, number_id, record_inbound, record_outbound
       FROM voice_agents
      WHERE status = 'active' AND number_id IS NOT NULL`
  );
  const policy = new Map(agents.map((agent) => [agent.number_id, agent]));
  // Active interview agents own their DID outright: the call is the agent, not
  // a phone that happens to ring. That number stops following the extension's
  // ring (if any) and is handed to Dograh's Stasis application instead.
  const interviewAgents = db_.all(
    `SELECT a.*, n.e164
       FROM interview_agents a
       JOIN numbers n ON n.id = a.number_id
      WHERE a.status = 'active'`
  );
  const agentByNumber = new Map(interviewAgents.map((row) => [row.number_id, row]));
  // An active voice agent answers its number the same way. A persona attached
  // to a DID often has no extension behind it — the agent is the line — and
  // `dids` above only carries numbers an extension owns. Left out of the
  // registry, the carrier's INVITE matches no extension and the call is a
  // zero-second failure before Dograh is ever asked (measured 2026-12-10 on
  // +14138808180). Which numbers an agent answers, and why a line still rings,
  // is one rule shared with the console and the call history — see
  // `lib/agent-numbers.js`.
  const voiceAgents = answeringAgents().filter((agent) => agent.kind === 'voice');
  // A line's voice agent can also be its answering service: the desk rings
  // first, and only a call nobody picks up is handed to Stasis. Opt-in per
  // agent, because it changes what a missed call becomes.
  const fallbackByNumber = new Map(coveringAgents().map((row) => [row.number_id, row]));
  const routedDids = dids
    .filter((did) => !agentByNumber.has(did.number_id))
    .concat(
      interviewAgents.map((row) => ({
        number_id: row.number_id,
        e164: row.e164,
        fax_mode: 'voice',
        extension: '',
        display_name: row.name,
        agent: row,
        agentLabel: 'Interview agent',
      })),
      voiceAgents.map((row) => ({
        number_id: row.number_id,
        e164: row.e164,
        fax_mode: 'voice',
        extension: '',
        display_name: row.name,
        agent: row,
        agentLabel: agentKindLabel('voice'),
      }))
    );
  // A line with a registered phone is a line worth parking a call for: there is
  // a device for the push to wake, and the app needs a slot to dial.
  const parkedLines = new Set(
    config.parking.enabled && config.apns.enabled && config.apns.ringOnDial
      ? db_.all('SELECT DISTINCT extension FROM push_devices').map((row) => String(row.extension))
      : []
  );
  // Suspended accounts. Their DIDs answer with the suspension message instead
  // of ringing a phone or taking a voicemail, and this is read from the same
  // billing rows the console shows so the switch cannot disagree with it.
  const suspendedDids = db_.all(
    `SELECT n.id AS number_id, n.e164
       FROM numbers n
       LEFT JOIN extensions e ON e.number_id = n.id
       JOIN accounts a ON a.id = COALESCE(n.account_id, e.account_id)
       JOIN billing_accounts b ON b.email = lower(a.email)
      WHERE b.state = 'suspended' AND COALESCE(n.released_at, '') = ''
      GROUP BY n.id`
  );
  const tls = tlsPaths();

  return {
    'pjsip.conf': pjsip(extensions, trunks, tls),
    'extensions.conf': dialplan(
      extensions, trunks, flows, routedDids, policy, parkedLines,
      timeGroups, timeConditions, suspendedDids, warnings, fallbackByNumber
    ),
    'voicemail.conf': voicemail(extensions),
    'res_parking.conf': parking(),
    'musiconhold.conf': musicOnHold(),
    'manager.conf': manager(),
    'cdr_manager.conf': cdrManager(),
    'http.conf': http(tls),
    // Dograh reaches the switch over ARI and asks it to stream the audio to its
    // own WebSocket. Both files are generated even when nothing is configured:
    // a fresh install then has the door in place, and the setup panel only has
    // to fill it rather than also explain where the file lives.
    'ari.conf': ariConf(),
    'websocket_client.conf': websocketClientConf(),
    'rtp.conf': rtp(),
    // The fax engine's own settings. T.38 is preferred and G.711 passthrough is
    // the fallback, which is what makes a fax work over a plain SIP trunk with
    // no carrier fax service and no per-page charge.
    ...(config.fax.enabled ? { 'res_fax.conf': faxConf() } : {}),
  };
}

/**
 * The address clients reach this switch on. Explicit config wins; otherwise the
 * public URL's host, as long as it is not loopback (a laptop needs no NAT hint).
 */
export function externalAddress() {
  if (config.telephony.externalAddress) return config.telephony.externalAddress;
  try {
    const host = new URL(config.publicUrl).hostname;
    return ['localhost', '127.0.0.1', '::1'].includes(host) ? '' : host;
  } catch {
    return '';
  }
}

/**
 * Where the switch's TLS material lives. Generated on first apply, or supplied
 * with SOFTPHONE_TLS_CERT / SOFTPHONE_TLS_KEY when a real certificate exists.
 */
export function tlsPaths() {
  // In the container the switch reads /etc/asterisk; without a switch (dev on a
  // laptop) the same material lives on the data volume so previews are real.
  const dir = config.telephony.configDir || config.dataDir;
  const cert = config.softphone.tlsCert || (dir ? join(dir, 'keys', 'telno.crt') : '');
  const key = config.softphone.tlsKey || (dir ? join(dir, 'keys', 'telno.key') : '');
  return { cert, key, ready: !!(cert && key && existsSync(cert) && existsSync(key)) };
}

function pjsip(extensions, trunks, tls = tlsPaths()) {
  const external = externalAddress();
  const out = [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '',
    '[global]',
    'type=global',
    'user_agent=Telno',
    '',
    '[transport-udp]',
    'type=transport',
    'protocol=udp',
    'bind=0.0.0.0:5060',
    'allow_reload=yes',
    // A handset or softphone that reaches the switch across NAT needs the
    // public address in its SDP and Contact headers, or it registers and then
    // has no audio. LAN clients still get the local address, because local_net
    // covers the private ranges PJSIP matches the far end against.
    ...(external
      ? [
          `external_signaling_address=${external}`,
          `external_media_address=${external}`,
          ...config.telephony.localNets.map((net) => `local_net=${net}`)
        ]
      : []),
    '',
  ];

  // The browser softphone registers over secure WebSocket, so chan_pjsip needs a
  // WSS listener of its own. This is the whole media gateway: Asterisk terminates
  // DTLS-SRTP, and the platform never touches RTP.
  if (tls.cert && tls.key) {
    out.push(
      ';[softphone] secure WebSocket transport — DTLS is negotiated per media stream',
      '[transport-wss]',
      'type=transport',
      'protocol=wss',
      `bind=0.0.0.0:${config.softphone.wssPort}`,
      `cert_file=${tls.cert}`,
      `priv_key_file=${tls.key}`,
      'allow_reload=yes',
      // Behind Docker's bridge (or any NAT) the container address is useless to
      // the browser: advertise the address it actually reaches, and tell ICE
      // which ranges are local so it does not waste candidates on them.
      external ? `external_signaling_address=${external}` : '',
      external ? `external_media_address=${external}` : '',
      ...config.telephony.localNets.map((net) => `local_net=${net}`),
      ''
    );
  } else {
    out.push('; [transport-wss] omitted: no TLS certificate configured', '');
  }

  for (const trunk of trunks) {
    const id = sectionName('trunk', trunk.name);
    const host = safe(trunk.host, 'example.invalid');
    const codecs = String(trunk.codecs || 'ulaw,alaw')
      .split(',')
      .map((c) => safe(c, 'ulaw'));
    out.push(`;[trunk] ${plain(trunk.name)} (${plain(trunk.provider)})`);
    // A trunk that does not register still has an endpoint, an auth object and an
    // AOR: outbound calls authenticate on the INVITE. Only the REGISTER is left
    // out, which is what an account whose binding belongs to another endpoint
    // needs — the row stops claiming a registration it never wins.
    if (Number(trunk.register ?? 1) !== 0) {
      out.push(
        `[${id}-registration]`,
        'type=registration',
        `outbound_auth=${id}-auth`,
        `server_uri=sip:${host}`,
        `client_uri=sip:${safe(trunk.username)}@${host}`,
        'retry_interval=60',
        'forbidden_retry_interval=600',
        'expiration=3600',
        ''
      );
    }
    out.push(
      `[${id}-auth]`,
      'type=auth',
      'auth_type=userpass',
      `username=${safe(trunk.username, trunk.name)}`,
      `password=${plain(trunk.secret)}`,
      '',
      `[${id}]`,
      'type=aor',
      `contact=sip:${host}`,
      'qualify_frequency=30',
      '',
      `[${id}-endpoint]`,
      'type=endpoint',
      `context=${safe(trunk.context, 'from-trunk')}`,
      // A text is not a call, so there is no channel for chan_pjsip to hand an
      // inbound MESSAGE to: it looks up `message_context` on the endpoint that
      // identified the sender. Without it the switch answers with no route and
      // the text is dropped, while the call path looks perfectly healthy.
      'message_context=sms-in',
      // An endpoint callerid is not just the outbound default: chan_pjsip also
      // stamps it onto calls arriving on the trunk, which replaced the real
      // caller's number with the trunk DID. Take the identity the carrier sent;
      // [outbound] supplies the caller ID on the way out.
      'trust_id_inbound=yes',
      // A carrier judges an outbound call by its From header: the From user has
      // to be the SIP account that authenticated, and the From domain has to be
      // the carrier's own host, not this platform's SIP domain. A trunk that
      // sends `subaccount@telno.tel` is refused with 503 even though it
      // authenticated (VoIP.ms does exactly this), so the trunk's host is the
      // From domain and its username is the From user. The number the callee
      // sees is `callerid`, and it has to be a DID the account owns — the same
      // header cannot carry both without breaking one of the two checks.
      `from_domain=${host}`,
      'disallow=all',
      ...codecs.map((c) => `allow=${c}`),
      `outbound_auth=${id}-auth`,
      `aors=${id}`,
      // chan_pjsip lets an explicit from_user overwrite the channel caller ID,
      // including the display name, so a trunk with a DID must leave it unset and
      // let the outbound dialplan's CALLERID(name/num) fill the From header. The
      // SIP username is only the fallback when no caller ID is configured.
      ...(trunkCallerId(trunk) ? [] : [`from_user=${safe(trunk.username, trunk.name)}`]),
      // A fax over a carrier trunk is only reliable when the switch can offer
      // T.38 on the endpoint: res_fax renegotiates the media to it during the
      // call, and falls back to G.711 passthrough when the far end refuses.
      // Without these the endpoint can only pass it through as audio.
      ...(config.fax.enabled && config.fax.t38
        ? ['t38_udptl=yes', 't38_udptl_ec=redundancy', 't38_udptl_nat=yes']
        : []),
      'direct_media=no',
      'rtp_symmetric=yes',
      'force_rport=yes',
      'rewrite_contact=yes',
      'timers=no',
      '',
      `[${id}-identify]`,
      'type=identify',
      `endpoint=${id}-endpoint`,
      `match=${host}`,
      ''
    );
  }

  // The Cantus gateway is a SIP peer as well as a registrar on the carrier
  // side: an inbound DID whose rule names `sip:<extension>` is delivered here
  // as an ordinary call, and what rings is the extension — its SIP device and
  // its browser softphone, both. It is identified by address rather than a
  // password because the edge is configured with this switch's address, and a
  // call is only sent after the routing document approved it.
  if (config.cantus.sipEdge && config.cantus.edgeSecret) {
    const edgeHost = String(config.cantus.sipEdge).split(':')[0];
    out.push(
      ';[edge] the Cantus gateway, which delivers inbound DIDs to extensions',
      '[cantus-edge-auth]',
      'type=auth',
      'auth_type=userpass',
      'username=cantus-edge',
      `password=${plain(config.cantus.edgeSecret)}`,
      '',
      '[cantus-edge]',
      'type=endpoint',
      'transport=transport-udp',
      // As far as this switch is concerned the gateway is a carrier: it hands a
      // call over addressed to the number that was dialled, so it enters where a
      // carrier's call enters and `[registry]` decides which line rings.
      'context=from-trunk',
      // `auth` is the endpoint's inbound auth object: the address above only
      // selects the endpoint, and the digest is what makes it the edge. The
      // option is `auth`, not `inbound_auth` — this switch rejects the latter
      // and then drops the whole endpoint, which looks like a routing fault.
      'auth=cantus-edge-auth',
      'disallow=all',
      'allow=ulaw',
      'allow=alaw',
      'direct_media=no',
      'rtp_symmetric=yes',
      'force_rport=yes',
      'rewrite_contact=yes',
      'timers=no',
      '',
      '[cantus-edge-identify]',
      'type=identify',
      'endpoint=cantus-edge',
      `match=${edgeHost}`,
      ''
    );
  }

  for (const ext of extensions) {
    // The endpoint is named after the extension itself. chan_pjsip identifies a
    // registration by the user part of the request (`res_pjsip_endpoint_identifier_user`),
    // so the name the phone registers as and the endpoint name have to be the
    // same string — a prefixed name means "no matching endpoint found".
    const id = safe(ext.extension, 'x');
    out.push(
      `;[extension] ${safe(ext.extension)} ${plain(ext.display_name)}`,
      `[${id}]`,
      'type=endpoint',
      'context=internal',
      `from_domain=${sipDomain()}`,
      'disallow=all',
      'allow=ulaw',
      'allow=alaw',
      `auth=${id}-auth`,
      `aors=${id}`,
      `callerid=${callerIdString(ext)}`,
      ext.voicemail ? `mailboxes=${safe(ext.extension)}@default` : '',
      'device_state_busy_at=2',
      // chan_pjsip drops a P-Asserted-Identity the dialplan added unless the
      // endpoint may send one, and a phone told to trust PAI then falls back to
      // the bare number — hiding the handoff reason carried in the From name.
      'send_pai=yes',
      '',
      `[${id}-auth]`,
      'type=auth',
      'auth_type=userpass',
      `username=${safe(ext.extension)}`,
      `password=${plain(ext.secret) || `change-me-${safe(ext.extension)}`}`,
      '',
      `[${id}]`,
      'type=aor',
      'max_contacts=3',
      // A REGISTER is not a promise the handset will answer: a phone that is
      // switched off keeps its registration until it expires, so Asterisk dials
      // it anyway, the INVITE to the dead address never completes, and the call
      // log records "No route to destination" only after the full ring timeout.
      // Qualifying the contact makes reachability something the switch observes
      // (Reachable vs Unreachable) instead of assuming, and the console stops
      // showing a dead line as dialable. The browser leg is deliberately left
      // alone: some WebRTC stacks do not answer an OPTIONS, and marking a live
      // softphone unreachable would be worse than not knowing.
      'qualify_frequency=30',
      'qualify_timeout=3.0',
      'remove_existing=yes',
      'maximum_expiration=7200',
      ''
    );
  }

  // One WebRTC endpoint per extension, next to the desk-phone endpoint. A call
  // to the extension rings both, so an operator can answer in the browser and
  // the handset is not a separate number to remember.
  for (const ext of extensions) {
    const num = safe(ext.extension);
    const id = sectionName('webrtc', num);
    out.push(
      `;[softphone] ${num} ${plain(ext.display_name)} — DTLS-SRTP only`,
      `[${id}]`,
      'type=endpoint',
      'context=internal',
      `from_domain=${sipDomain()}`,
      'disallow=all',
      // PCMU and PCMA only. The browser encodes both natively, and every leg it
      // can be bridged to — the Cantus edge and the carrier trunk — is
      // ulaw/alaw. `opus` used to be listed first and won the negotiation with
      // Chrome, after which an answered DID could not be joined to the edge at
      // all: "No path to translate from PJSIP/webrtc-101 to
      // PJSIP/cantus-edge", and the call was dropped 23 seconds in. This image
      // ships res_format_attr_opus but no codec_opus, so there is no transcode
      // to fall back on; offering a codec nothing here can reach is a trap.
      'allow=ulaw',
      'allow=alaw',
      // H.264 before VP8: iPhone Safari cannot offer or answer VP8 in WebRTC.
      // With VP8 listed first, a video call an iPhone answered was accepted by
      // Safari and then dropped at once with SIP 488 (shown as "Bearer
      // capability not available"), while the same call placed from the iPhone
      // worked. Both Safari and Chrome support H.264, so it wins in both
      // directions.
      ...(config.softphone.video ? ['allow=h264', 'allow=vp8', 'max_video_streams=1'] : ['max_video_streams=0']),
      // `webrtc=yes` is the supported preset: ICE, AVPF, rtcp_mux and a
      // self-signed DTLS certificate. The explicit lines below are the parts we
      // never want a future Asterisk to default differently.
      'webrtc=yes',
      'media_encryption=dtls',
      'dtls_auto_generate_cert=yes',
      'media_use_received_transport=yes',
      'ice_support=yes',
      'rtcp_mux=yes',
      'use_avpf=yes',
      'timers=no',
      'direct_media=no',
      'rtp_symmetric=yes',
      'force_rport=yes',
      'rewrite_contact=yes',
      'send_pai=yes',
      `auth=${id}-auth`,
      `aors=${id}`,
      `callerid=${callerIdString(ext)}`,
      ext.voicemail ? `mailboxes=${num}@default` : '',
      '',
      `[${id}-auth]`,
      'type=auth',
      'auth_type=userpass',
      // The browser registers as `webrtc-<num>`, which is what makes chan_pjsip
      // match this endpoint rather than the desk-phone one.
      `username=${id}`,
      `password=${plain(ext.secret) || `change-me-${num}`}`,
      '',
      `[${id}]`,
      'type=aor',
      'max_contacts=2',
      'remove_existing=yes',
      'maximum_expiration=3600',
      ''
    );
  }

  return out.filter((line) => line !== undefined).join('\n');
}

/**
 * Both endpoints of one extension, for a parallel ring.
 *
 * A desk-phone endpoint is generated for every extension whether or not a
 * handset ever registers against it. Dialing it unconditionally makes Asterisk
 * invent a request URI for an AOR with no contact, and the only name it has to
 * fall back to is this container's own hostname — which does not resolve inside
 * the container — so every call logs `getaddrinfo("telno")` and "No route to
 * destination" before the browser leg is tried. `PJSIP_DIAL_CONTACTS` is empty
 * until a handset registers, so the desk leg is dialed only when there is
 * something to ring and the browser is not left waiting on a dead branch.
 */
const ringTargets = (num) =>
  `\${IF($["\${PJSIP_DIAL_CONTACTS(${safe(num)})}" != ""]?PJSIP/${safe(num)}&)}PJSIP/${sectionName('webrtc', num)}`;

/**
 * Whether anything at all would ring for this line.
 *
 * Both endpoints share one extension: the desk phone registers as `101` and the
 * browser as `webrtc-101`, and an idle line has neither. Dialing a line with
 * nothing registered does not ring — chan_pjsip looks for a request URI on an
 * empty AOR, fails with "Could not create dialog to invalid URI" and hands the
 * call back as `No route to destination`, which is a failure in the call log for
 * a line that was simply not there to answer. The guard below skips the ring
 * when the answer is already "nobody", and the call goes to voicemail instead.
 */
const anyContact = (num) =>
  `\${PJSIP_DIAL_CONTACTS(${safe(num)})}\${PJSIP_DIAL_CONTACTS(${sectionName('webrtc', num)})}`;

/** Where the switch keeps received documents and outbound staging files. */
export const faxDir = () => String(config.fax.dir || join(config.dataDir, 'faxes')).replace(/\/+$/, '');

/** Where the dialplan leaves a received text for the API's sweep to read. */
export const smsInboxPath = () =>
  `${String(config.sms.dir || join(config.dataDir, 'sms')).replace(/\/+$/, '')}/in`;

function faxConf() {
  return [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '[general]',
    `minrate=${config.fax.minRate}`,
    `maxrate=${config.fax.maxRate}`,
    // Without status events a send has no result to report, so the console could
    // only guess whether the other machine printed anything.
    'statusevents=yes',
    '',
  ].join('\n');
}

/**
 * The receiving half of fax: answer, hand the line to res_fax, and leave a
 * receipt the platform can read.
 *
 * A status file rather than an API call is deliberate. The dialplan has no way
 * to call back into Node, and polling a file the switch wrote is the one path
 * that still works when the API is restarting. Every value is quoted because a
 * caller ID is attacker-controlled input reaching a shell.
 */
function faxContexts() {
  const inbox = `${faxDir()}/in`;
  return [
    ';[fax] received documents land on the data volume; the platform reads the',
    ';      switch\'s fax events rather than a receipt the dialplan has to write',
    '[telno-fax-in]',
    'exten => s,1,NoOp(Inbound fax from ${CALLERID(num)} to ${TELNO_DID})',
    ' same => n,Answer()',
    ' same => n,Wait(1)',
    // ECM off on receive: a T.30 carrier that a lossy trunk drops is the single
    // most common way a fax fails end to end, and ECM retries make it worse on a
    // narrowband path. The document is no worse for it.
    ' same => n,Set(FAXOPT(ecm)=no)',
    ` same => n,Set(FAXOPT(maxrate)=${config.fax.maxRate})`,
    ` same => n,Set(FAXOPT(minrate)=${config.fax.minRate})`,
    // The DID is written into the file name. It comes from our own database, so
    // it cannot smuggle a path separator in — unlike a caller ID, which is why
    // the number is not part of this name. A document that arrives while the API
    // is down is still attributable when the sweep picks it up.
    ` same => n,ReceiveFax(${inbox}/\${UNIQUEID}__\${TELNO_DID}.tif)`,
    ' same => n,Hangup()',
    '',
  ];
}

function dialplan(
  extensions, trunks, flows, dids, agentPolicy = new Map(), parkedLines = new Set(),
  timeGroups = [], timeConditions = [], suspendedDids = [], warnings = [], fallbackAgents = new Map()
) {
  const trunkEndpoint = trunks[0] ? `${sectionName('trunk', trunks[0].name)}-endpoint` : '';
  // A DID marked `fax` belongs to the same machine as the auto line that owns
  // a handset: ring that phone first, and only then take the document. Without
  // this a fax-only DID answers straight into res_fax, so somebody dialling it
  // reaches a modem tone instead of the fax machine they expected.
  const faxRing =
    (
      dids.find((d) => d.fax_mode === 'auto' && d.extension && /fax/i.test(d.display_name || '')) ||
      dids.find((d) => d.fax_mode === 'auto' && d.extension)
    )?.extension || '';
  const recDir = String(config.softphone.recordingDir || '/data/recordings').replace(/\/+$/, '');
  // The third MixMonitor argument is a comment written into the file's metadata,
  // so it stays ASCII and comma-free: dialplan arguments are not quoted here.
  const record = (why) => `MixMonitor(${recDir}/\${UNIQUEID}.wav,b,${safe(why, 'recording').slice(0, 40)})`;
  const policyFor = (agent) => ({
    inbound: !!agent?.record_inbound,
    outbound: !!agent?.record_outbound,
    label: agent ? plain(agent.name) : '',
  });
  // Outbound calls are the same pattern for every caller, so the policy is
  // resolved at dial time from the calling line's own switch or the voice agent
  // on its number. A SCIF line is never recorded.
  const outboundRecording = extensions
    .map((ext) => ({ ext, agent: ext.number_id ? agentPolicy.get(ext.number_id) : null }))
    .map(({ ext, agent }) => ({ ext, policy: policyFor(agent), line: !!ext.record_calls }))
    .filter(({ ext, policy, line }) => (policy.outbound || line) && !ext.scif);

  // A line that has a voice agent as its fallback still rings first. [registry]
  // sets `__TELNO_AGENT_FALLBACK` only for a number whose agent asked for it, so
  // this is inert everywhere else. No DIALSTATUS at all (a do-not-disturb line,
  // where nothing was dialled) counts as unanswered too.
  const agentFallback = () =>
    `ExecIf($["\${TELNO_AGENT_FALLBACK}" != "" & "\${DIALSTATUS}" != "ANSWER"]?Goto(telno-agent-fallback,s,1))`;

  const out = [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '',
    '[general]',
    'static=yes',
    'writeprotect=no',
    'clearglobalvars=no',
    '',
    '[globals]',
    `TRUNK=${trunkEndpoint}`,
    '',
    '[internal]',
  ];

  // The box a failed call ends in: normally the line's own. When a call arrived
  // on a forward leg, `__TELNO_VMBOX` names the line that forward belongs to, so
  // the caller is never dropped into the voicemail of a phone that was only
  // asked to ring on the way.
  const mailbox = (num) => `\${IF($["\${TELNO_VMBOX}" != ""]?\${TELNO_VMBOX}:${num})}`;

  // Which voicemail context answers. A number with a greeting of its own sets
  // `__TELNO_VMCTX` in [registry] before the call reaches the line, so the
  // greeting a caller hears belongs to the number they dialled; every other
  // call uses the line's own mailbox.
  const vmContext = () => '\${IF($["\${TELNO_VMCTX}" != ""]?\${TELNO_VMCTX}:default)}';

  // A handset configured to read P-Asserted-Identity shows the number alone
  // when the header is missing, even though the From name is right there — and
  // a handoff reason travels in exactly that From name. Assert the identity the
  // call already carries, name and number, so both headers always agree.
  const assertCallerId = () =>
    `ExecIf($["\${CALLERID(name)}" != ""]?Set(PJSIP_HEADER(add,P-Asserted-Identity)="\${CALLERID(name)}" <sip:\${CALLERID(num)}@${sipDomain()}>))`;

  for (const ext of extensions) {
    const num = safe(ext.extension);
    const actions = [
      `NoOp(Call ${'${CALLERID(num)}'} -> ${num})`,
      `Set(__TELNO_EXT=${num})`,
      assertCallerId(),
    ];
    if (ext.dnd === 1) {
      // `s` skips the switch's own "please leave your message after the tone,
      // hang up or press # for more options". The line's greeting is the only
      // prompt a caller hears, then the beep and the recording.
      actions.push(agentFallback(), `VoiceMail(${mailbox(num)}@${vmContext()},bs)`);
    } else if (ext.forward_to) {
      // A forward is a fallback, not a diversion: the line rings first, the way
      // somebody standing beside the phone expects, and only an unanswered call
      // is handed to the target. `__TELNO_VMBOX` travels into that leg so the
      // target's voicemail is not used as this line's answering machine.
      actions.push(
        `ExecIf($["${anyContact(num)}" != ""]?Dial(${ringTargets(num)},18,tTb(telno-callid^s^1)))`,
        agentFallback(),
        `ExecIf($["\${DIALSTATUS}" != "ANSWER" & "\${TELNO_VMBOX}" = ""]?Set(__TELNO_VMBOX=${num}))`,
        `ExecIf($["\${DIALSTATUS}" != "ANSWER"]?Goto(internal,${safe(ext.forward_to)},1))`
      );
    } else if (parkedLines.has(num)) {
      // The line has a phone registered for calls, so an unanswered call is
      // parked rather than given up on: the desk phone and any open browser ring
      // first, then the caller waits in a slot whose number the push carries, so
      // the app can dial it and be bridged. If nobody retrieves it, the parking
      // lot hands the call to `telno-comeback` below.
      actions.push(
        `Set(__TELNO_PARK_EXT=${num})`,
        `Set(CHANNEL(parkinglot)=${parkingLot()})`,
        `Dial(${ringTargets(num)},${config.parking.ringSeconds},tTb(telno-callid^s^1))`,
        agentFallback(),
        'Park()'
      );
    } else {
      // Ring the handset and the browser together: the WebRTC endpoint is the
      // same extension, so an operator answers wherever they are. Dialing only
      // the desk endpoint alone would leave a browser-only extension unreachable.
      actions.push(
        `ExecIf($["${anyContact(num)}" != ""]?Dial(${ringTargets(num)},25,tTb(telno-callid^s^1)))`
      );
      actions.push(agentFallback());
      if (ext.voicemail) {
        actions.push(`VoiceMail(${mailbox(num)}@${vmContext()},us)`);
      } else {
        // A line with no box of its own is still a legal forward target, and a
        // call that reached it by forwarding belongs to the line that forwarded
        // it: that line's mailbox answers rather than the caller hearing a
        // hangup after the ring. An ordinary call has no inherited mailbox and
        // still hangs up, which is what a line with voicemail off asks for.
        actions.push('ExecIf($["${TELNO_VMBOX}" != ""]?VoiceMail(${TELNO_VMBOX}@default,us))');
      }
    }
    actions.push('Hangup()');
    out.push(
      ...actions.map((action, index) => `${index === 0 ? 'exten' : ' same'} => ${index === 0 ? num + ',1,' : 'n,'}${action}`),
      ''
    );
  }

  // Dialling one of this switch's own numbers from a handset has to reach the
  // line that answers it here, not leave on the trunk and come back. Without
  // these routes the call was offered to the carrier as an ordinary outbound
  // call to a DID the carrier routes back to this same account: measured
  // 2026-12-05 as "No route to destination" for (413) 295-1200 dialled from
  // extension 101. The registry entry is reused, so a ring, a forward and a
  // voicemail all behave exactly as they do for an inbound call.
  const claimed = new Set([
    ...extensions.map((ext) => safe(ext.extension)),
    ...flows.map((flow) => safe(flow.extension)),
    ...timeConditions.map((condition) => safe(condition.number)),
  ]);
  for (const did of dids) {
    const digits = String(did.e164 || '').replace(/\D/g, '');
    if (!did.extension || !digits || claimed.has(digits)) continue;
    out.push(
      `;[did] dialling ${plain(did.e164)} rings the line that answers it`,
      `exten => ${digits},1,Goto(registry,${digits},1)`,
      `exten => _+${digits},1,Goto(${digits},1)`,
      ''
    );
  }

  // Generic internal dialing for anything shaped like an extension. The
  // endpoint names are namespaced, so the pattern has to build them; a bare
  // `PJSIP/${EXTEN}` would ask for an endpoint that never exists.
  out.push(
    'exten => _1XX,1,Dial(${IF($["${PJSIP_DIAL_CONTACTS(${EXTEN})}" != ""]?PJSIP/${EXTEN}&)}PJSIP/webrtc-${EXTEN},25,tT)',
    ' same => n,Hangup()',
    ''
  );

  // `*97` is the code every desk phone expects for "my voicemail". The mailboxes
  // are generated into voicemail.conf (one per extension above), so the handler
  // resolves the caller's own number at dial time: pressing it on 101 opens
  // 101's box without typing a mailbox, and a caller whose number is not one of
  // ours gets the mailbox prompt instead of silence.
  out.push(
    'exten => *97,1,NoOp(Voicemail for ${CALLERID(num)})',
    ' same => n,GotoIf($["${CALLERID(num)}" = ""]?prompt)',
    ' same => n,VoiceMailMain(${CALLERID(num)}@default)',
    ' same => n,Hangup()',
    ' same => n(prompt),VoiceMailMain()',
    ' same => n,Hangup()',
    ''
  );

  // Retrieving a parked call. The phone that answered CallKit comes forward,
  // registers its WebRTC endpoint like any other session, and dials the slot the
  // push named — that dial is what bridges it to the waiting caller.
  if (parkedLines.size) {
    out.push(
      ';[parking] dial a space to take the call waiting in it',
      'exten => _7XXX,1,NoOp(Retrieve parked call ${EXTEN})',
      ` same => n,ParkedCall(\${EXTEN}@${parkingLot()})`,
      ' same => n,Hangup()',
      ''
    );
  }

  // A desk phone dials what a person types, and what a person types is often not
  // one of our extensions. Until this existed a bare number that was not a line
  // matched nothing in `internal`, and Asterisk answered "no route" — the handset
  // was fine, the trunk was fine, the dial plan had nowhere to send it. Exact
  // extensions, `_1XX` and the parking pattern above are all more specific than
  // `_X.`, so they still win; only a number that names nothing here reaches this.
  out.push(
    '; a number this switch does not own: offer it to the carrier',
    'exten => _X.,1,Goto(telno-outbound-number,${EXTEN},1)',
    ''
  );

  // IVR entry points live in `internal`; their menus live in their own context
  // so pressing "1" means something different in each flow.
  for (const flow of flows) {
    let options = [];
    try {
      options = JSON.parse(flow.options || '[]');
    } catch {
      options = [];
    }
    const num = safe(flow.extension);
    const menu = `ivr-${num}`;

    out.push(
      `;[ivr] ${plain(flow.name)}`,
      `exten => ${num},1,Answer()`,
      ' same => n,Wait(1)',
      ` same => n,Background(custom/telno-${num})`,
      ' same => n,WaitExten(4)',
      ` same => n,Goto(${menu},t,1)`,
      ''
    );

    out.push(`[${menu}]`);
    for (const option of options) {
      const digit = safe(option.digit, '').slice(0, 1);
      if (!digit) continue;
      out.push(
        `exten => ${digit},1,NoOp(IVR ${plain(flow.name)} option ${digit})`,
        ` same => n,Goto(internal,${safe(option.target, 's')},1)`
      );
    }
    out.push(
      'exten => i,1,Playback(pbx-invalid)',
      ` same => n,Goto(internal,${num},1)`,
      `exten => t,1,${flow.timeout_dest ? `Goto(internal,${safe(flow.timeout_dest)},1)` : 'Playback(vm-goodbye)'}`,
      ' same => n,Hangup()',
      ''
    );
  }

  // A time condition is dialled by its own number, exactly like an IVR entry
  // point: the code lives in `internal` and hands the call to the condition's
  // own context, which is where the hours are decided. Codes share one number
  // space with the lines and the IVRs, so a clash is reported rather than
  // written twice into the same context.
  const dialled = new Set([
    ...extensions.map((ext) => safe(ext.extension)),
    ...flows.map((flow) => safe(flow.extension)),
  ]);
  for (const condition of timeConditions) {
    const code = safe(condition.number);
    if (!code) {
      warnings.push(`Time condition ${plain(condition.name) || condition.id} has no number; skipped.`);
      continue;
    }
    if (dialled.has(code)) {
      warnings.push(`Time condition ${code} reuses a number that already answers; the line or IVR keeps it.`);
      continue;
    }
    out.push(`exten => ${code},1,Goto(timecondition-${code},s,1)`);
  }
  if (timeConditions.length) out.push('');

  out.push(
    '[from-trunk]',
    'exten => _+X.,1,NoOp(Inbound ${CALLERID(num)} -> ${EXTEN})',
    ' same => n,Goto(registry,${EXTEN},1)',
    ' same => n,Hangup()',
    'exten => _X.,1,Goto(registry,${EXTEN},1)',
    ' same => n,Hangup()',
    '',
    '[from-internal]',
    'exten => _X.,1,Goto(internal,${EXTEN},1)',
    'exten => _+X.,1,Goto(outbound,${EXTEN},1)',
    ''
  );

  // A received text never reaches [from-trunk]: it is a SIP MESSAGE, not a call,
  // and chan_pjsip runs it in the trunk endpoint's `message_context`. This is
  // that context. The switch cannot call the platform, so the text is written to
  // the data volume as a receipt the API sweeps up — the same hand-over fax
  // reception uses. `al` appends and ends the line, so a text is four header
  // lines followed by its body.
  out.push(
    ';[sms] texts the carrier delivered over SIP, handed to the platform',
    '[sms-in]',
    'exten => _X.,1,NoOp(SMS from ${MESSAGE(from)} to ${MESSAGE_DATA(X-SMS-To)})',
    ` same => n,Set(TELNO_SMS_FILE=${smsInboxPath()}/\${UNIQUEID}.msg)`,
    // The carrier names the DID it addressed; an X-SMS-To that is absent falls
    // back to the line the routing context recorded for this call.
    ' same => n,Set(TELNO_SMS_DID=${MESSAGE_DATA(X-SMS-To)})',
    ' same => n,Set(TELNO_SMS_DID=${IF($["${TELNO_SMS_DID}"=""]?${TELNO_DID}:${TELNO_SMS_DID})})',
    ' same => n,Set(FILE(${TELNO_SMS_FILE},,,al)=from: ${MESSAGE(from)})',
    ' same => n,Set(FILE(${TELNO_SMS_FILE},,,al)=to: ${TELNO_SMS_DID})',
    ' same => n,Set(FILE(${TELNO_SMS_FILE},,,al)=type: ${MESSAGE_DATA(Content-Type)})',
    ' same => n,Set(FILE(${TELNO_SMS_FILE},,,al)=body:)',
    ' same => n,Set(FILE(${TELNO_SMS_FILE},,,al)=${MESSAGE(body)})',
    ' same => n,Hangup()',
    ''
  );

  // The hours themselves. One GotoIfTime per range, each carrying the zone, so
  // a range means the same thing on a switch whose clock is somewhere else; the
  // first range that matches jumps to `tc-match` and the rest are not evaluated.
  // A condition with no ranges at all — or a group whose ranges did not survive
  // validation — goes where a match would have gone: an empty group is open, not
  // closed.
  //
  // A destination is a number in `internal`, so a condition can point at a line,
  // an IVR entry point or another condition without this function knowing which.
  // Empty is a hangup: `Goto` with no target would answer the call and say
  // nothing at all.
  const hop = (value) => {
    const number = safe(value, '');
    return number ? `Goto(internal,${number},1)` : 'Hangup()';
  };
  const defaultZone = defaultDialplanTimeZone();
  for (const condition of timeConditions) {
    const code = safe(condition.number);
    if (!code || dialled.has(code)) continue;
    const group = timeGroups.find((row) => row.id === condition.time_group_id);
    let ranges = [];
    try {
      ranges = JSON.parse(group?.ranges || '[]');
    } catch {
      warnings.push(
        `Time group ${plain(group?.name) || condition.time_group_id} is not valid JSON; time condition ${code} matches nothing.`
      );
      ranges = [];
    }
    if (!Array.isArray(ranges)) ranges = [];
    // The group's own zone, else the platform setting, else no argument and a
    // warning: GotoIfTime then follows the switch's clock, which is a fact the
    // operator has to be told rather than a default this file should invent.
    const zone = dialplanTimeZone(group?.timezone) || defaultZone;
    if (!zone) {
      warnings.push(`Time condition ${code} has no usable timezone; GotoIfTime follows the switch's own clock.`);
    }
    out.push(
      `;[time condition] ${plain(condition.name)} (${code})`,
      `[timecondition-${code}]`,
      `exten => s,1,NoOp(Time condition ${plain(condition.name)})`
    );
    let emitted = 0;
    for (const range of ranges) {
      const start = String(range?.start || '00:00').trim();
      const end = String(range?.end || '23:59').trim();
      const days = String(range?.days || '*').trim();
      if (!TIME_OF_DAY.test(start) || !TIME_OF_DAY.test(end)) {
        warnings.push(`Time condition ${code} has a range "${plain(start)}-${plain(end)}" that is not HH:MM; skipped.`);
        continue;
      }
      if (!DAYS.test(days)) {
        warnings.push(`Time condition ${code} has days "${plain(days)}" that are not weekday names; skipped.`);
        continue;
      }
      out.push(` same => n,GotoIfTime(${start}-${end},${days},*,*${zone ? `,${zone}` : ''}?tc-match)`);
      emitted += 1;
    }
    if (emitted === 0) {
      out.push(` same => n,${hop(condition.true_target)}`);
    } else {
      out.push(` same => n,${hop(condition.false_target)}`);
      out.push(` same => n(tc-match),${hop(condition.true_target)}`);
    }
    out.push('');
  }

  // What a person typed, in the form the carrier expects. Ten digits is a North
  // American number without its country code; eleven starting with `1` is the
  // same number with it; a leading `+` is already E.164, and the carrier takes it
  // as it is. Anything else cannot be dialled on this trunk, so the caller hears
  // "no service" rather than a "no route" that names nothing.
  out.push(
    '[telno-outbound-number]',
    'exten => _X.,1,NoOp(Dialed ${EXTEN})',
    ' same => n,Set(TELNO_DIALED=${EXTEN})',
    ' same => n,ExecIf($["${LEN(${TELNO_DIALED})}" = "10"]?Set(TELNO_DIALED=+1${TELNO_DIALED}))',
    ' same => n,ExecIf($["${LEN(${TELNO_DIALED})}" = "11" & "${TELNO_DIALED:0:1}" = "1"]?Set(TELNO_DIALED=+${TELNO_DIALED}))',
    ' same => n,GotoIf($["${TELNO_DIALED:0:1}" = "+"]?outbound,${TELNO_DIALED},1)',
    ' same => n,Playback(ss-noservice)',
    ' same => n,Hangup()',
    ''
  );

  // The carrier's Call-ID is the one identifier that survives the whole
  // path, but chan_pjsip makes a new one for the leg to the browser. The
  // inbound value is stamped on the outbound INVITE, so the page can say
  // which call it just answered; without it a record can only be guessed at
  // by the clock.
  out.push(
    '[telno-callid]',
    'exten => s,1,GotoIf($["${TELNO_CALL}" = ""]?done)',
    ' same => n,Set(PJSIP_HEADER(add,X-Telno-Call)=${TELNO_CALL})',
    ' same => n(done),Return()',
    ''
  );

  // A synthetic call for proving the stamp without waiting for a real DID
  // call: `scripts/probe-callid.py` originates Local/<extension>@telno-probe
  // and reads the INVITE back out of the switch log. It sets its own marker,
  // so a header seen in the log can be tied to the run that asked for it, and
  // nothing routes here on its own.
  out.push(
    '[telno-probe]',
    'exten => _X.,1,Set(__TELNO_CALL=probe-${EPOCH})',
    ' same => n,Dial(PJSIP/webrtc-${EXTEN},10,tTb(telno-callid^s^1))',
    ' same => n,Hangup()',
    ''
  );

  out.push('[registry]');
  // A suspended account answers first. Its extension may have been switched
  // back on by hand, and a billing suspension is not something a desk phone
  // should be able to override: the caller hears why the line is off.
  if (suspendedDids.length) {
    for (const did of suspendedDids) {
      const digits = String(did.e164 || '').replace(/\D/g, '');
      if (!digits) continue;
      if (digits.length === 11 && digits.startsWith('1')) {
        out.push(`exten => ${digits.slice(1)},1,Goto(${digits},1)`);
      }
      out.push(
        ';[billing] suspended line — the caller hears why',
        `exten => ${digits},1,NoOp(Service suspended <- ${plain(did.e164)})`,
        ` same => n,Set(__TELNO_DID=${plain(did.e164)})`,
        ` same => n,Set(__TELNO_CALL=\${PJSIP_HEADER(read,call-id)})`,
        ' same => n,Goto(telno-suspended,s,1)',
        `exten => _+${digits},1,Goto(${digits},1)`
      );
    }
    out.push('');
  }
  if (dids.length) {
    const dograh = dograhConnection();
    for (const did of dids) {
      const digits = String(did.e164).replace(/\D/g, '');
      // Carriers differ on what they put in the request URI for a North
      // American number: some send all eleven digits, some only ten. The
      // registry is keyed on the full national number, so the short form is
      // aliased to it rather than falling through to `s` and a busy tone.
      if (digits.length === 11 && digits.startsWith('1')) {
        out.push(`exten => ${digits.slice(1)},1,Goto(${digits},1)`);
      }

      // An interview agent answers this DID. `Stasis` hands the channel to
      // Dograh, which looks the number up in its own telephony configuration
      // and starts the workflow attached to it. Without a Stasis name the call
      // cannot be answered by anybody, so it says so instead of ringing a desk
      // phone that no longer owns the line.
      if (did.agent) {
        const stasis = safe(did.agent.dograh_stasis_app || dograh.stasisApp, '');
        const label = did.agentLabel || 'Interview agent';
        // A voice agent that owns its number is the line, so its inbound
        // recording policy has to start MixMonitor here, before Stasis takes
        // the channel. An interview agent keeps its own recording rules in
        // Dograh and is not touched by this policy.
        const policy = policyFor(agentPolicy.get(did.number_id));
        const recordLines = did.agent.kind === 'voice' && policy.inbound
          ? [
              ` same => n,Set(__TELNO_AGENT=${safe(did.agent.name, 'agent')})`,
              ` same => n,${record(`inbound-${safe(did.agent.name, 'agent')}`)}`,
            ]
          : [];
        out.push(
          `;[agent] ${plain(did.agent.name)} <- ${plain(did.e164)}`,
          `exten => ${digits},1,NoOp(${label} ${plain(did.agent.name)} <- ${plain(did.e164)})`,
          ` same => n,Set(__TELNO_DID=${plain(did.e164)})`,
          ` same => n,Set(__TELNO_CALL=\${PJSIP_HEADER(read,call-id)})`,
          ...recordLines,
          stasis ? ` same => n,Stasis(${stasis})` : ' same => n,Playback(ss-noservice)',
          ' same => n,Hangup()',
          `exten => _+${digits},1,Goto(${digits},1)`
        );
        continue;
      }

      const agent = agentPolicy.get(did.number_id);
      const policy = policyFor(agent);
      // A SCIF line is never recorded, whatever its switches say. The dialplan
      // is where recording actually happens, so this is the check that matters
      // — a console badge is not a guarantee.
      const inboundScif =
        !!did.scif ||
        extensions.some((ext) => ext.scif && String(ext.extension) === String(did.extension));
      // Recording is either the line's own switch or the voice agent on its
      // number. It is a policy decision made in the console, so it has to reach
      // the switch: no dialplan line means no recording, whatever the UI says.
      const recordLines = (did.record_calls || policy.inbound) && !inboundScif
        ? [
            ...(agent ? [` same => n,Set(__TELNO_AGENT=${safe(agent.name, 'agent')})`] : []),
            ` same => n,${record(agent ? `inbound-${safe(agent.name, 'agent')}` : `line-${safe(did.extension, 'line')}`)}`,
          ]
        : [];
      const isFax = did.fax_mode === 'fax' && config.fax.enabled;
      const isAuto = did.fax_mode === 'auto' && config.fax.enabled && did.extension;
      const isFaxLine = isFax && !!faxRing;
      const target = isFax && !isFaxLine ? 'telno-fax-in' : `internal,${safe(did.extension)}`;
      const goto = `Goto(${target.includes(',') ? target : `${target},s`},1)`;
      if (isAuto || isFaxLine) {
        // Ring the line first, and only if nobody answers treat the call as the
        // fax it probably was. A fax terminal is patient; a person who wanted a
        // person has already given up by then.
        const ringTo = isFaxLine ? faxRing : did.extension;
        out.push(
          `exten => ${digits},1,NoOp(${plain(did.display_name)} <- ${plain(did.e164)})`,
          ` same => n,Set(__TELNO_DID=${plain(did.e164)})`,
        ` same => n,Set(__TELNO_CALL=\${PJSIP_HEADER(read,call-id)})`,
          ...recordLines,
          ` same => n,Dial(${ringTargets(safe(ringTo))},20,tTb(telno-callid^s^1))`,
          ' same => n,GotoIf($["${DIALSTATUS}"="ANSWER"]?answered)',
          ' same => n,Goto(telno-fax-in,s,1)',
          ' same => n(answered),Hangup()',
          `exten => _+${digits},1,Goto(${digits},1)`
        );
        continue;
      }
      // A number with a greeting of its own answers through its own voicemail
      // context; the folders behind it are the line's, so the message still
      // lands in the mailbox the console reads.
      const numberContext = contextForNumberId(did.number_id);
      // The line rings first; a call it does not answer goes to the number's
      // voice agent when that agent asked to cover missed calls. Without a
      // Stasis app there is nowhere to hand the channel, so the line's own
      // voicemail keeps the call and the generator says why.
      const covering = fallbackAgents.get(did.number_id);
      const coverApp = covering ? safe(dograh.stasisApp, '') : '';
      if (covering && !coverApp) {
        warnings.push(
          `Voice agent ${plain(covering.name)} covers ${plain(did.e164)}, but no Stasis app is configured; the line's voicemail answers instead.`
        );
      }
      out.push(
        `exten => ${digits},1,NoOp(${plain(did.display_name)} <- ${plain(did.e164)})`,
        ` same => n,Set(__TELNO_DID=${plain(did.e164)})`,
        ` same => n,Set(__TELNO_CALL=\${PJSIP_HEADER(read,call-id)})`,
        ...(coverApp
          ? [
              ` same => n,Set(__TELNO_AGENT_FALLBACK=${coverApp})`,
              ` same => n,Set(__TELNO_AGENT_FALLBACK_NAME=${plain(covering.name) || 'agent'})`,
            ]
          : []),
        ...(numberContext ? [` same => n,Set(__TELNO_VMCTX=${numberContext})`] : []),
        ...(isFax ? [] : recordLines),
        ` same => n,${goto}`,
        `exten => _+${digits},1,Goto(${digits},1)`
      );
    }
    if (agentPolicy.size) {
      const named = [...agentPolicy.values()].map((agent) => plain(agent.name)).join(', ');
      out.push(`; voice agent policy in force for: ${named}`);
    }
  } else {
    out.push('; no DIDs are assigned to extensions yet');
  }
  // A terminal that negotiates T.38 mid-call is a fax machine, not a caller:
  // chan_pjsip moves it here, and the receiver takes over.
  if (config.fax.enabled) {
    out.push('exten => fax,1,NoOp(Fax detected from ${CALLERID(num)})', ' same => n,Goto(telno-fax-in,s,1)', '');
  }
  out.push('exten => s,1,Answer()', ' same => n,Wait(1)', ' same => n,Playback(ss-noservice)', ' same => n,Hangup()', '');

  if (config.fax.enabled) {
    out.push(...faxContexts());
  }

  // The suspension message. Always generated: it is spoken once by the
  // platform's own voice into the switch's sounds directory, so answering a
  // suspended line costs the carrier's minute and nothing else. A missing file
  // is an operator problem the console can fix, never a reason to answer with a
  // busy tone instead.
  const suspensionSound = `${String(config.voicemailSpool || '/var/spool/asterisk').replace(/\/+$/, '')}/telno/telno-suspension`;
  out.push(
    ';[billing] what a caller hears on a suspended line',
    '[telno-suspended]',
    'exten => s,1,Answer()',
    ' same => n,Wait(1)',
    // The spool is shared with the switch and its own sounds tree is not, so
    // the message is played by absolute path.
    ` same => n,Playback(${suspensionSound})`,
    ' same => n,Wait(1)',
    ' same => n,Hangup()',
    '',
    ';[agent fallback] the line rang out; the number\'s voice agent takes the call',
    '[telno-agent-fallback]',
    'exten => s,1,NoOp(Voice agent ${TELNO_AGENT_FALLBACK_NAME} takes an unanswered call)',
    // The app name was resolved from config by [registry]; an empty one was
    // never written there, and hanging up beats answering silence.
    ' same => n,ExecIf($["${TELNO_AGENT_FALLBACK}" = ""]?Hangup())',
    ' same => n,Stasis(${TELNO_AGENT_FALLBACK})',
    ' same => n,Hangup()',
    ''
  );

  // Each line presents the number assigned to it — the customer's own DID. An
  // explicit custom caller ID is an override (masking a SCIF line, say), but a
  // line with no assignment at all has no number to present and cannot call:
  // borrowing the trunk's DID would put the platform's own line on a call the
  // customer made.
  const callerIdDigits = (value) => {
    const digits = phoneDigits(value);
    // VoIP.ms and US handsets present the national 10-digit form; an E.164 +1
    // prefix is redundant on this trunk and makes the same line look like a
    // different number.
    return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  };
  const callerIdFor = (ext) => {
    const custom = ext.caller_id_mode === 'custom' ? callerIdDigits(ext.caller_id_number) : '';
    const assigned = callerIdDigits(dids.find((did) => did.number_id === ext.number_id)?.e164);
    const cid = custom.length >= 10 && custom.length <= 15 ? custom : assigned;
    return cid.length >= 10 && cid.length <= 15 ? cid : '';
  };
  const outboundCallerIds = extensions
    .map((ext) => {
      const cid = callerIdFor(ext);
      if (!cid) return '';
      return ` same => n,ExecIf($["\${TELNO_CID}"="${safe(ext.extension)}"]?Set(CALLERID(num)=${cid}))`;
    })
    .filter(Boolean);

  out.push('[outbound]');
  if (trunks.length) {
    if (extensions.some((ext) => ext.scif)) {
    out.push(
      `; SCIF lines never record: ${extensions
        .filter((ext) => ext.scif)
        .map((ext) => safe(ext.extension))
        .join(', ')}`,
      ''
    );
  }
  const outRecord = outboundRecording.length
      ? [
          ' same => n,Set(__TELNO_RECORD_OUT=0)',
          ...outboundRecording.map(
            ({ ext }) =>
              ` same => n,ExecIf($["\${CALLERID(num)}"="${safe(ext.extension)}"]?Set(__TELNO_RECORD_OUT=1))`
          ),
          ` same => n,ExecIf($["\${TELNO_RECORD_OUT}"="1"]?${record('outbound')})`,
        ]
      : [];
    if (outboundRecording.length) {
      out.push(
        `; outbound recording follows the line or agent policy for: ${outboundRecording
          .map(({ ext, policy, line }) => `${safe(ext.extension)} (${line ? 'line recording' : policy.label})`)
          .join(', ')}`
      );
    }
    out.push(
      'exten => _+X.,1,NoOp(Outbound ${CALLERID(num)} -> ${EXTEN})',
      ...outRecord,
      // Remember which line originated the call before replacing its number.
      // The carrier's notation is not this switch's. Measured against the
      // estate's VoIP.ms trunk on 2026-12-01: the same call to 1-800-444-4444
      // drew `404 Not Found` as `+18004444444` and `100 Trying` + a routing
      // decision as `18004444444`. The plus is how the dialplan says "already
      // national"; the trunk is handed the number without it, because that is
      // what it routes.
      ' same => n,Set(TELNO_CID=${CALLERID(num)})',
      ...outboundCallerIds,
      // No number, no call. A line without an assigned DID cannot present one,
      // and the trunk's number is not this line's to give out — dialling anyway
      // would either be refused by the carrier or impersonate the platform.
      ' same => n,GotoIf($["${LEN(${CALLERID(num)})}" >= "10"]?identified)',
      ' same => n,Playback(ss-noservice)',
      ' same => n,Hangup()',
      ' same => n(identified),Set(CALLERID(name)=Telno)',
      ' same => n,Set(TELNO_TRUNK_NUMBER=${EXTEN:1})',
      ` same => n,Dial(PJSIP/\${TELNO_TRUNK_NUMBER}@${trunkEndpoint},60,tT)`,
      // A forwarded call that could not reach an outside number still belongs
      // to the line that forwarded it: its voicemail answers instead of the
      // caller hearing congestion after waiting through two dial attempts.
      ' same => n,GotoIf($["${DIALSTATUS}"="ANSWER"]?answered)',
      ' same => n,GotoIf($["${TELNO_VMBOX}"=""]?failed)',
      ' same => n,VoiceMail(${TELNO_VMBOX}@default,us)',
      ' same => n,Hangup()',
      ' same => n(failed),Congestion()',
      ' same => n(answered),Hangup()'
    );
  } else {
    out.push('exten => _+X.,1,NoOp(No trunk configured)', ' same => n,Playback(ss-noservice)', ' same => n,Hangup()');
  }
  out.push('');

  // Click-to-call from the console. The line that works a campaign rings first,
  // and the contact is dialled only once somebody answers — a call nobody picked
  // up must not reach a customer. `TELNO_CONTACT` is set by the originate that
  // starts the call, so one context per line serves every campaign it works.
  if (trunks.length) {
    let marketingContexts = 0;
    for (const ext of extensions) {
      const cid = callerIdFor(ext);
      const num = safe(ext.extension);
      if (!cid || !num) continue;
      marketingContexts += 1;
      out.push(
        `;[marketing] ${num} — ring this line, then dial the contact it was asked to call`,
        `[marketing-${num}]`,
        'exten => s,1,NoOp(Click-to-call ${TELNO_CONTACT} from ${CALLERID(num)})',
        // The contact sees the line's own DID, never the operator's extension,
        // and it has to travel on the channel that dials the contact.
        ` same => n,Set(__TELNO_CID=${cid})`,
        // The console can name the account's own number; the line's number is
        // only the fallback. A carrier refuses a caller ID it cannot verify.
        ` same => n,ExecIf($["\${TELNO_CID_OVERRIDE}" != ""]?Set(__TELNO_CID=\${TELNO_CID_OVERRIDE}))`,
        // `Dial` bridges the instant the handset answers, so nothing written
        // after it runs on the answered leg: the old `GotoIf` on DIALSTATUS
        // could never fire, and the contact was never dialled at all. `G`
        // hands the answered handset to `marketing-contact`, which is the only
        // place the contact dial can run.
        ` same => n,Dial(${ringTargets(num)},25,tTG(marketing-contact^s^1))`,
        ' same => n,Hangup()',
        ''
      );
    }
    if (marketingContexts) {
      out.push(
        ';[marketing-contact] a line was answered: dial the contact it was asked to call',
        '[marketing-contact]',
        'exten => s,1,NoOp(Line answered, dialling ${TELNO_CONTACT})',
        // An originate with no contact number is a broken caller, not a caller
        // worth keeping on the line.
        ' same => n,GotoIf($["${TELNO_CONTACT}"=""]?nocontact)',
        ' same => n,Set(CALLERID(num)=${TELNO_CID})',
        ` same => n,Dial(PJSIP/\${TELNO_CONTACT}@${trunkEndpoint},60,tT)`,
        ' same => n,Hangup()',
        'exten => nocontact,1,Playback(ss-noservice)',
        ' same => n,Hangup()',
        ''
      );
    }
  }

  // A parked call nobody retrieved comes back here instead of into the dialplan:
  // the line's own voicemail answers, so parking costs the caller a wait and
  // nothing else.
  if (parkedLines.size) {
    out.push(
      ';[parking] nobody picked the parked call up: the line\'s voicemail answers',
      '[telno-comeback]',
      'exten => s,1,NoOp(Parked call was not retrieved)',
      ' same => n,GotoIf($["${TELNO_PARK_EXT}"=""]?unaddressed)',
      ' same => n,VoiceMail(${TELNO_PARK_EXT}@default,us)',
      ' same => n,Hangup()',
      'exten => unaddressed,1,Playback(vm-goodbye)',
      ' same => n,Hangup()',
      ''
    );
  }

  return out.join('\n');
}

const parkingLot = () => safe(config.parking.lot, 'telno');

/**
 * The parking lot, in res_parking's own language.
 *
 * A slot is a numbered extension, which is the whole point: the app does not
 * need a special protocol to take a waiting call, it dials 7001 like any other
 * number. `parkingtime` is how long the caller waits before `telno-comeback`
 * hands them to the line's voicemail, and `comebackdialtime=0` keeps them from
 * being returned to a desk phone that already failed to answer.
 */
function parking() {
  const start = Math.min(config.parking.start, config.parking.end);
  const end = Math.max(config.parking.start, config.parking.end);
  return [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '[general]',
    '',
    `[${parkingLot()}]`,
    // The spaces. res_parking calls the range `parkpos`; `parking_start` is not
    // an option this switch accepts, and a rejected file means no parking at all.
    `parkpos=${start}-${end}`,
    `parkingtime=${config.parking.timeoutSeconds}`,
    // Back to the line's own voicemail, not to the desk phone that has already
    // failed to answer: comebackdialtime=0 is what makes that immediate.
    'comebacktoorigin=no',
    'comebackcontext=telno-comeback',
    'comebackdialtime=0',
    `parkedmusicclass=${config.parking.mohClass}`,
    // Lowest free space, so the slot announced and the slot pushed are the same.
    'findslot=first',
    // The waiting caller hears music; whoever retrieves hears nothing extra.
    'parkedplay=caller',
    // The caller may transfer a parked call on and re-park it; the retriever may
    // not, so a slot cannot be left occupied by somebody else's handoff.
    'parkedcalltransfers=caller',
    'parkedcallreparking=caller',
    'parkedcallhangup=caller',
    'parkedcallrecording=caller',
    '',
  ].join('\n');
}

/**
 * Music on hold, in res_musiconhold's own language.
 *
 * The class is served from the shared data volume, not from
 * /var/lib/asterisk/moh (bind-mounted read-only from the host, and empty on a
 * fresh install): the bundled loop is seeded into <data>/moh/default on boot
 * and both containers see it. PARKING_MOH chooses the class the parking lot
 * uses; it is defined beside [default] so a renamed class is never empty.
 */
function musicOnHold() {
  const directory = join(config.dataDir, 'moh', 'default');
  const klass = safe(config.parking.mohClass, 'default');
  const lines = [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '[default]',
    'mode=files',
    `directory=${directory}`,
  ];
  if (klass !== 'default') {
    lines.push('', `[${klass}]`, 'mode=files', `directory=${directory}`);
  }
  lines.push('');
  return lines.join('\n');
}

function voicemail(extensions) {
  const lines = [
    '; generated by telno',
    '',
    '[general]',
    // The engine container's /etc/localtime is UTC even though its TZ says New
    // York, so without this Asterisk announces a message left at 6:53pm as
    // "yesterday at 11:53pm". The zone is explicit here because it is what the
    // voicemail prompts and the email date use, not the Node process clock.
    'tz=America/New_York',
    'format=wav',
    'serveremail=voicemail@localhost',
    'attach=no',
    'maxmsg=100',
    'maxsecs=180',
    'saycid=yes',
    'review=yes',
    '',
    '[default]',
  ];
  const withVm = extensions.filter((e) => e.voicemail);
  if (!withVm.length) lines.push('; no voicemail boxes configured');
  for (const ext of withVm) {
    // The PIN is the extension number: `*97` is a keypad, so it can only
    // collect digits, and the caller already knows their own extension. The
    // email is a delivery address and belongs in the third column.
    lines.push(
      `${safe(ext.extension)} => ${safe(ext.extension)},${plain(ext.display_name)},${plain(ext.email) || 'voicemail@localhost'}`
    );
  }
  // One context per number that greets its callers itself. The mailbox keeps the
  // line's own id and credentials, so a message left here belongs to the line.
  for (const entry of numberGreetingContexts()) {
    const context = contextForNumberId(entry.number_id);
    if (!context) continue;
    lines.push(
      '',
      `; ${plain(entry.e164)} greets its own callers, messages stay with the line`,
      `[${context}]`,
      `${safe(entry.extension)} => ${safe(entry.extension)},${plain(entry.display_name)},${plain(entry.email) || 'voicemail@localhost'}`
    );
  }
  return lines.join('\n') + '\n';
}

function manager() {
  return [
    '; generated by telno',
    '[general]',
    'enabled = yes',
    'port = 5038',
    'bindaddr = 0.0.0.0',
    'displayconnects = no',
    '',
    `[${config.telephony.amiUser}]`,
    `secret = ${config.telephony.amiSecret}`,
    'read = all',
    'write = all',
    'eventfilter=!Event: Newexten',
    'eventfilter=!Event: VarSet',
    '',
  ].join('\n');
}

/**
 * Completed calls, as AMI events.
 *
 * `loguniqueid` is what makes the record nameable: without it the CDR arrives
 * with a source and a start time and nothing to match it to, so every call's
 * record can open a second row. `usegmtime` keeps the timestamps in the same
 * zone the platform reads them in, so a record and the hangup beside it are
 * never hours apart.
 *
 * Generated rather than shipped as a file in the image: the switch's config
 * directory is a volume, so a file baked into a new image never replaces the
 * copy an existing install created on its first boot.
 */
function cdrManager() {
  return [
    '; generated by telno — do not edit, changes are overwritten on apply',
    '[general]',
    'enabled = yes',
    'usegmtime = yes',
    'loguniqueid = yes',
    '',
  ].join('\n');
}

/**
 * The ARI door Dograh connects to.
 *
 * `http.conf` already enables the HTTP server on 8088; this is the user Dograh
 * authenticates as. The password comes from the deployment (DOGRAH_ARI_SECRET)
 * rather than the database, because it also has to be typed into Dograh's
 * telephony configuration and the two have to match exactly. With no secret
 * configured the file still exists and says what is missing.
 */
function ariConf() {
  const connection = dograhConnection();
  const out = ['; generated by telno — do not edit, changes are overwritten on apply', '[general]', 'enabled = yes', ''];
  if (connection.ariSecret) {
    out.push(
      `[${safe(connection.ariUser, 'dograh')}]`,
      'type = user',
      'read_only = no',
      `password = ${plain(connection.ariSecret)}`,
      ''
    );
  } else {
    out.push('; no ARI user: store an ARI password in Interview agents → Dograh setup (or DOGRAH_ARI_SECRET)');
  }
  return out.join('\n');
}

/**
 * The media socket Asterisk opens to Dograh.
 *
 * Dograh uses ARI external media: the switch creates a channel, connects it to
 * this WebSocket, and appends workflow_id / organization_id / workflow_run_id
 * to the URL for that call. The name here (`dograh`) is the "WebSocket client
 * name" its telephony configuration asks for.
 */
function websocketClientConf() {
  const connection = dograhConnection();
  const out = ['; generated by telno — do not edit, changes are overwritten on apply'];
  if (!connection.url) {
    out.push('; no Dograh URL configured: add it in Interview agents → Dograh setup', '');
    return out.join('\n');
  }
  let uri;
  try {
    const parsed = new URL(connection.url);
    parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/api/v1/telephony/ws/ari`;
    parsed.search = '';
    parsed.hash = '';
    uri = parsed.toString();
  } catch {
    out.push('; the configured Dograh URL is not a URL', '');
    return out.join('\n');
  }
  out.push(
    '[dograh]',
    'type = websocket_client',
    `uri = ${uri}`,
    'protocols = media',
    // Asterisk 22.12 defaults a media WebSocket write to 100 ms. The agent's
    // process can be busy for longer than that on a single turn (TTS behind a
    // network call, the model answering), and when the write times out the
    // socket is closed and the channel is hung up — heard on the call as a
    // word cut in half. Two seconds is longer than any stall seen in the
    // switch or agent logs, and still fails fast against a dead agent.
    'write_timeout = 2000',
    // A half-open connection is otherwise discovered by the next call failing
    // instead of between calls, when it costs nothing to notice.
    'enable_tcp_keepalives = yes',
    'tcp_keepalive_time = 20',
    'tcp_keepalive_interval = 10',
    'tcp_keepalive_probes = 3',
    '',
  );
  return out.join('\n');
}

function http(tls = tlsPaths()) {
  const out = ['; generated by telno', '[general]', 'enabled=yes', 'bindaddr=0.0.0.0', 'bindport=8088'];
  // ARI (8088) stays plain and container-local; the WebSocket the browser uses
  // is the TLS listener, so softphone signaling is encrypted on the wire.
  if (tls.cert && tls.key) {
    out.push(
      'tlsenable=yes',
      `tlsbindaddr=0.0.0.0:${config.softphone.wssPort}`,
      `tlscertfile=${tls.cert}`,
      `tlsprivatekey=${tls.key}`
    );
  } else {
    out.push('; tlsenable omitted: no TLS certificate configured');
  }
  out.push('', '[post_mappings]', '');
  return out.join('\n');
}

function rtp() {
  return ['; generated by telno', '[general]', 'rtpstart=10000', 'rtpend=10100', 'strictrtp=yes', ''].join('\n');
}

/**
 * The switch needs a certificate before it can listen on WSS. Generate a
 * self-signed one on first apply so a fresh container has a working softphone
 * without an operator running openssl by hand; a real certificate is expected
 * in production (SOFTPHONE_TLS_CERT / SOFTPHONE_TLS_KEY).
 */
export function ensureTlsMaterial() {
  const dir = config.telephony.configDir || config.dataDir;
  const paths = tlsPaths();
  if (!dir || !paths.cert || !paths.key) {
    return { ok: false, reason: 'no TLS paths configured' };
  }
  if (paths.ready) return { ok: true, generated: false, cert: paths.cert, key: paths.key };

  const keyDir = join(dir, 'keys');
  mkdirSync(keyDir, { recursive: true });
  const host = (() => {
    try {
      return new URL(config.publicUrl).hostname;
    } catch {
      return 'localhost';
    }
  })();
  const args = [
    'req', '-x509', '-newkey', 'rsa:2048', '-sha256', '-days', '825', '-nodes',
    '-keyout', paths.key,
    '-out', paths.cert,
    '-subj', '/CN=telno',
    '-addext', `subjectAltName=DNS:${host},DNS:localhost,IP:127.0.0.1`,
  ];
  let result = spawnSync('openssl', args, { encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    // `-addext` needs OpenSSL 1.1.1+; retry without it rather than fail.
    result = spawnSync('openssl', args.filter((a) => a !== '-addext' && !a.startsWith('subjectAltName')), {
      encoding: 'utf8',
    });
  }
  if (result.error || result.status !== 0) {
    return { ok: false, reason: 'openssl unavailable', detail: (result.stderr || result.error?.message || '').slice(0, 200) };
  }
  // The switch and this process run as the same unprivileged user in the
  // container, so the key only needs to be readable by its owner. Group read is
  // kept for a deployment that runs Asterisk as a separate account, where a
  // root-only chown is the one thing that can fix ownership.
  for (const file of [paths.cert, paths.key]) {
    try {
      chmodSync(file, 0o640);
    } catch {
      /* the volume may already carry the right mode */
    }
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      spawnSync('chown', [`${config.telephony.runAs || 'telno'}:${config.telephony.runAs || 'telno'}`, file], {
        stdio: 'ignore',
      });
    }
  }
  return { ok: true, generated: true, cert: paths.cert, key: paths.key };
}

/** Fingerprint of the listener certificate, shown in the console for pinning. */
export function tlsFingerprint() {
  const { cert, ready } = tlsPaths();
  if (!ready) return null;
  try {
    const pem = readFileSync(cert, 'utf8');
    const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
    return createHash('sha256').update(Buffer.from(body, 'base64')).digest('hex');
  } catch {
    return null;
  }
}

/** Write the generated files where Asterisk reads them. */
export function writeConfigs() {
  if (!config.telephony.configDir) {
    return { written: false, reason: 'ASTERISK_CONFIG_DIR not set' };
  }
  mkdirSync(config.telephony.configDir, { recursive: true });
  mkdirSync(join(config.dataDir, 'moh', 'default'), { recursive: true });
  if (config.fax.enabled) {
    // The switch writes here as its own user; the platform reads what it leaves.
    for (const sub of ['in', 'out', 'status']) mkdirSync(join(faxDir(), sub), { recursive: true });
  }
  const tls = ensureTlsMaterial();
  const warnings = [];
  const files = generateConfigs({ warnings });
  for (const [name, content] of Object.entries(files)) {
    const path = join(config.telephony.configDir, name);
    try {
      writeFileSync(path, content, 'utf8');
    } catch (err) {
      // A file left behind by another user — a config copied in by hand, or a
      // volume written by an image that ran as root — cannot be opened for
      // writing, but the directory itself is ours, so replacing the entry works.
      // Without this the whole platform refuses to boot over one stale file.
      if (err.code !== 'EACCES' && err.code !== 'EPERM') throw err;
      rmSync(path, { force: true });
      writeFileSync(path, content, 'utf8');
    }
  }
  return {
    written: true,
    dir: config.telephony.configDir,
    files: Object.keys(files),
    // Anything left out of the files, so `apply` reports it instead of looking
    // like a clean write.
    warnings,
    softphone: { tls: tls.ok, generated: !!tls.generated, reason: tls.reason || null },
  };
}
