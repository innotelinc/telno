import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const bool = (v, d = false) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(String(v)));
const int = (v, d) => (v === undefined || v === '' || !Number.isFinite(Number(v)) ? d : Number(v));
const list = (v, fallback = '') =>
  String(v ?? fallback)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

/** Minimal .env loader. Real environment variables always win over the file. */
function loadDotEnv(file = resolve(process.cwd(), '.env')) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return;
  }
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    const key = line.slice(0, i).trim();
    if (!key || key in process.env) continue;
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    process.env[key] = value;
  }
}
loadDotEnv();

const env = process.env;

export const config = {
  env: env.NODE_ENV || 'development',
  isProd: env.NODE_ENV === 'production',
  port: int(env.PORT, 8080),
  host: env.HOST || '0.0.0.0',
  dataDir: resolve(env.DATA_DIR || './data'),
  dbFile: env.DB_FILE || '',
  defaultCountry: (env.DEFAULT_COUNTRY || 'US').toUpperCase(),
  publicUrl: env.PUBLIC_URL || `http://localhost:${int(env.PORT, 8080)}`,
  // The public pricing page. One container serves it, but it is linked as its
  // own hostname so the subscriber never lands in the console.
  subscribeUrl: env.SUBSCRIBE_URL || '',
  // Cerulean Authentik is the only way in. The edge (oauth2-proxy behind
  // nginx) proves who the person is and states it in a header; the platform
  // trusts that header only from the proxy's own address. Passwords are not
  // accepted at all while this is on. The two classes are host-scoped:
  // administrators reach the operator console, customers reach their portal.
  // Customer identities live in Cerulean Authentik, not in this database: a
  // signup creates the person there, puts them in the customers group and
  // emails the credential. The token is a service credential.
  authentik: {
    url: String(env.AUTHENTIK_URL || 'https://auth.innotel.us').replace(/\/+$/, ''),
    token: env.AUTHENTIK_TOKEN || '',
    customerGroup: env.AUTHENTIK_CUSTOMER_GROUP || 'customers',
    // The group the Stalwart WebUI application is bound to. A mailbox is only
    // signed in by a member, so the identity that reads mail belongs here.
    mailGroup: env.AUTHENTIK_MAIL_GROUP || 'Mail',
    signInUrl: env.AUTHENTIK_SIGN_IN_URL || 'https://my.telno.services/',
  },
  sso: {
    enabled: bool(env.SSO_ENABLED, false),
    provider: env.SSO_PROVIDER || 'Cerulean',
    // oauth2-proxy's internal check: a 202 names the person behind a cookie.
    authUrl: env.SSO_AUTH_URL || 'http://192.168.1.55:14018/oauth2/auth',
    trustedProxies: list(env.SSO_TRUSTED_PROXIES, ''),
    adminHosts: list(env.SSO_ADMIN_HOSTS, 'one.telno.services,estate.telno.services'),
    customerHosts: list(env.SSO_CUSTOMER_HOSTS, 'my.telno.services'),
    // Every host the same edge gates, including the ones this container does
    // not serve. oauth2-proxy holds one session per host, so signing out of one
    // console has to clear all of them or the next visit walks back in.
    signOutHosts: list(
      env.SSO_SIGN_OUT_HOSTS,
      'one.telno.services,my.telno.services,estate.telno.services,agent.telno.services'
    ),
    // The client oauth2-proxy is registered as. Its end-session endpoint is what
    // ends the Authentik identity every console shares.
    edgeClientId: env.SSO_EDGE_CLIENT_ID || 'telno-portal',
    // Where a sign-out ends: the public front door, not a sign-in form.
    frontDoor: env.SSO_FRONT_DOOR || 'https://telno.services/',
    adminGroups: list(env.SSO_ADMIN_GROUPS, 'admins'),
    customerGroups: list(env.SSO_CUSTOMER_GROUPS, 'customers'),
    // Sign-in from inside the iOS app. A browser reaches Authentik through
    // oauth2-proxy at the edge; the app's WebView loads from capacitor://localhost
    // and cannot follow that redirect, so the app runs the authorization-code
    // flow itself (ASWebAuthenticationSession + PKCE) and posts the code here,
    // where the session can be minted for the app origin. The client is public:
    // it holds no secret, only the proof that the code came back to the scheme
    // Authentik has on file for it.
    native: {
      clientId: env.SSO_NATIVE_CLIENT_ID || 'telno-ios',
      redirectUri: env.SSO_NATIVE_REDIRECT_URI || 'us.innotel.scif://auth',
      scope: env.SSO_NATIVE_SCOPE || 'openid email profile',
    },
  },
  trustProxy: bool(env.TRUST_PROXY, false),
  // An escape hatch for a deliberate plain-HTTP deployment, e.g. behind a
  // tunnel that terminates TLS and forwards. Off unless someone asks.
  allowInsecurePublicUrl: bool(env.ALLOW_INSECURE_PUBLIC_URL, false),

  // Set automatically by the container entrypoint on first boot.
  adminEmail: env.ADMIN_EMAIL || 'admin@telno.local',
  adminPassword: env.ADMIN_PASSWORD || '',
  sessionSecret: env.SESSION_SECRET || '',
  sessionDays: int(env.SESSION_DAYS, 7),
  // Call history is evidence, not a mailbox. Customers, staff and API keys may
  // read it but never remove it. The only exception is the primary administrator
  // named here, then the two secondary admin identities. The order is the
  // escalation order: the first address is the one named in the policy.
  callHistory: {
    admins: list(
      env.CALL_HISTORY_ADMINS,
      'darnelhunter@gmail.com,dhunter@innotel.us,admin@innotel.us'
    ).map((email) => email.toLowerCase()),
    primary: String(env.CALL_HISTORY_PRIMARY || 'darnelhunter@gmail.com').trim().toLowerCase(),
  },
  apiKeyPepper: env.API_KEY_PEPPER || '',
  // The Cantus gateway reads the routing document with this, on both sides.
  routingToken: env.ROUTING_TOKEN || '',
  // An external grader has no account here; this is its credential for
  // POST /api/public/interviews/reports. Unset means the endpoint refuses.
  // Grading itself runs in the platform, so this is only for other systems.
  interviewIngestKey: env.INTERVIEW_INGEST_KEY || '',
  // The scheduled audio probe (tools/voice-probe.py) calls the interview line
  // from this number to measure the media. Its run is a health check, not an
  // interview, so grading skips it instead of putting a manufactured no_hire
  // on the page every day the probe runs.
  voiceProbe: {
    number: String(env.VOICE_PROBE_NUMBER || '15125550199').replace(/\D/g, ''),
  },

  // Call recordings, voicemail audio and fax attachments live on the data
  // volume, next to the database, so a container restart keeps them.
  recordingsDir: resolve(env.RECORDINGS_DIR || resolve(env.DATA_DIR || './data', 'recordings')),
  mediaMaxBytes: int(env.MEDIA_MAX_BYTES, 10 * 1024 * 1024),

  devices: {
    // How often a device is asked to check in, and how long it may stay quiet
    // before the platform treats a live device as silent.
    checkInSec: Math.max(15, int(env.DEVICE_CHECKIN_SEC, 300)),
    staleAfterSec: Math.max(60, int(env.DEVICE_STALE_AFTER_SEC, 900)),
  },

  // Analog adaptors — the Telno HT8022026 — sit on the customer's own LAN, not
  // on a public hostname, so the platform has to reach them at an address the
  // deployment supplies. The admin password lives here, in the environment, and
  // never in a database row or a page: it is only ever used to read state and to
  // ask for a reboot.
  ata: {
    host: env.ATA_HOST || '',
    port: int(env.ATA_PORT, 80),
    username: env.ATA_USER || 'admin',
    password: env.ATA_PASSWORD || '',
    // This firmware answers its JSON endpoints in well under a second but is
    // single-threaded enough that a page load can queue behind a reboot.
    timeoutMs: Math.max(1000, int(env.ATA_TIMEOUT_MS, 6000)),
    // How long a probe result is reused before the console asks the box again:
    // every request is a socket to a device with a 15-minute lockout counter.
    cacheSeconds: Math.max(0, int(env.ATA_CACHE_SECONDS, 10)),
  },

  // Desk phones fetch their configuration from this platform, so a handset with
  // nothing on it can be brought up by MAC alone: Option 66 (or the phone's
  // provisioning URL field) points here, and the phone asks for its own file.
  // `telno.tel` is the address printed in the console, and the SIP domain a
  // handset registers against.
  provisioning: {
    enabled: bool(env.PROVISIONING_ENABLED, true),
    baseUrl: String(env.PROVISIONING_URL || 'http://telno.tel').replace(/\/+$/, ''),
    sipDomain: (env.PROVISIONING_SIP_DOMAIN || env.SIP_DOMAIN || 'telno.tel').toLowerCase(),
    sipPort: int(env.PROVISIONING_SIP_PORT, 5060),
    // A device that has never checked in still gets a config once its MAC is in
    // the inventory; this token gates the public endpoint so a stranger cannot
    // enumerate extensions by guessing MAC addresses.
    requireToken: bool(env.PROVISIONING_REQUIRE_TOKEN, false),
  },

  // Voice protocol: Cantus 1.0 — one UDP socket on 7443, no SIP, no SDP, no RTP.
  //
  // An analog adaptor cannot speak it. The HT802 is a SIP endpoint and nothing
  // else, so an adaptor reaches Cantus through a SIP edge that terminates SIP
  // from the box and speaks Cantus onwards; that edge is the SIP server written
  // into the adaptor's provisioning file. With no edge configured the adaptor
  // keeps pointing at the platform's own SIP domain, which is the honest answer:
  // it is a SIP device and the platform has to meet it where it is.
  cantus: {
    enabled: bool(env.CANTUS_ENABLED, false),
    host: env.CANTUS_HOST || '',
    port: int(env.CANTUS_PORT, 7443),
    realm: env.CANTUS_REALM || 'telno.tel',
    // host:port of the SIP↔Cantus edge an adaptor registers against.
    sipEdge: env.CANTUS_SIP_EDGE || '',
    // The password that edge signs its INVITEs with: being on loopback is not
    // a credential, so the switch challenges it like any other trunk.
    edgeSecret: env.CANTUS_EDGE_SECRET || '',
  },

  // Texts. A carrier delivers an SMS as a SIP MESSAGE; the switch writes it into
  // this inbox and the sweep turns it into a row, so a text costs exactly what
  // the carrier charges for it and the platform adds nothing.
  sms: {
    enabled: bool(env.SMS_ENABLED, true),
    dir: env.SMS_DIR || '',
    sweepSeconds: Math.max(5, int(env.SMS_SWEEP_SECONDS, 10)),
  },

  // Fax: the switch is the fax machine. res_fax negotiates T.38 with the carrier
  // and falls back to G.711 passthrough (spandsp) when T.38 is refused, so a fax
  // rides the same SIP trunk as voice and costs nothing per page — no carrier
  // fax API, no per-page fee.
  fax: {
    enabled: bool(env.FAX_ENABLED, true),
    // Where received documents wait to be ingested, and where an outbound
    // document is staged before the switch sends it.
    dir: env.FAX_DIR || '',
    t38: bool(env.FAX_T38, true),
    maxRate: int(env.FAX_MAX_RATE, 14400),
    minRate: int(env.FAX_MIN_RATE, 2400),
    // The station ID the receiving machine prints, and the header on a send.
    stationId: env.FAX_STATION_ID || 'Telno',
    maxPages: Math.max(1, int(env.FAX_MAX_PAGES, 50)),
    // How often the platform looks for documents the switch has finished with.
    sweepSeconds: Math.max(5, int(env.FAX_SWEEP_SECONDS, 15)),
  },

  telephony: {
    enabled: bool(env.TELEPHONY_ENABLED, true),
    // Asterisk Manager Interface — the control plane's only path into the switch.
    amiHost: env.AMI_HOST || '127.0.0.1',
    amiPort: int(env.AMI_PORT, 5038),
    amiUser: env.AMI_USER || 'telno',
    amiSecret: env.AMI_SECRET || '',
    // Asterisk REST Interface (audio, channel control, live recordings).
    ariUrl: env.ARI_URL || 'http://127.0.0.1:8088',
    ariUser: env.ARI_USER || 'telno',
    ariSecret: env.ARI_SECRET || '',
    configDir: env.ASTERISK_CONFIG_DIR || '',
    reloadOnApply: bool(env.ASTERISK_RELOAD, true),
    // NAT: the address a client outside the container can actually reach. On
    // Docker's bridge network Asterisk would otherwise advertise its container
    // IP in ICE candidates and media would never arrive.
    externalAddress: env.ASTERISK_EXTERNAL_ADDRESS || '',
    localNets: list(env.ASTERISK_LOCAL_NETS, '172.16.0.0/12,10.0.0.0/8,192.168.0.0/16'),
    // The SIP domain the switch puts in From/To headers. It has to be a name
    // and not the container's hostname: Docker names containers with a hex id,
    // and a SIP parser reads a digit-leading host as a malformed IPv4 address
    // (sip.js rejects the whole message), so a call would ring the browser and
    // never be offered to the operator.
    // SIP_DOMAIN/SIP_URI_DOMAIN wins, then the provisioning domain (telno.tel),
    // then the public host. A deployment that hands out `sip:100@telno.tel` has
    // to put the same name in every URI, or a handset shows the raw host.
    sipDomain:
      env.SIP_DOMAIN ||
      env.SIP_URI_DOMAIN ||
      env.PROVISIONING_SIP_DOMAIN ||
      (() => {
        try {
          return new URL(env.PUBLIC_URL || 'http://localhost').hostname;
        } catch {
          return 'localhost';
        }
      })(),
    /** Simulated switch for `npm run dev` on machines without Asterisk. */
    simulate: bool(env.TELEPHONY_SIMULATE, false),
  },

  // The switch's container. The platform reports and powers Asterisk through
  // the Docker Engine API instead of running it in this process: the engine is
  // a separate container, so restarting the console never drops a call. The
  // socket is mounted read/write by the deployment; without it the Switch card
  // still reports AMI and says it cannot control the engine.
  engine: {
    container: env.ENGINE_CONTAINER || 'telno-engine',
    dockerSocket: (env.DOCKER_SOCKET || '/var/run/docker.sock').replace(/^unix:\/\//, ''),
    // A remote engine or a socket proxy names tcp://host:port here.
    dockerHost: env.ENGINE_DOCKER_HOST || '',
    // Asterisk gets this long to hang up channels and flush its spool.
    stopGraceSeconds: Math.max(1, int(env.ENGINE_STOP_GRACE_SECONDS, 30)),
  },

  // The required first login: terms, details, a proved address and phone, and a
  // line. On by default — an install that skips it is one that cannot prove who
  // agreed to what — and switchable off for a deployment that runs its own
  // onboarding in front of this one.
  onboarding: {
    required: bool(env.ONBOARDING_REQUIRED, true),
  },

  // Browser softphone: the platform mints the session, Asterisk carries the
  // media. SIP travels over WSS to chan_pjsip; audio and video are DTLS-SRTP.
  softphone: {
    enabled: bool(env.SOFTPHONE_ENABLED, true),
    // Public WSS address of the switch's HTTP transport. Empty means "derive
    // from the request host", which is right for a same-host deployment.
    wssUrl: env.SOFTPHONE_WSS_URL || '',
    wssPort: int(env.SOFTPHONE_WSS_PORT, 8089),
    // Serve that listener same-origin through the app. The browser then reaches
    // the switch over the certificate it already trusts, instead of the
    // switch's own, which on a first boot is self-signed and refused outright.
    relay: bool(env.SOFTPHONE_WSS_RELAY, true),
    // Where the switch's WSS listener is from inside this container. Only a
    // split deployment (switch on another host) needs to set it.
    wssInternal: env.SOFTPHONE_WSS_INTERNAL || '',
    // The path the browser opens on this app. `/ws` is still served, but a stale
    // edge location on that path can shadow the relay; a fresh one cannot.
    wssPath: env.SOFTPHONE_WSS_PATH || '/sip-ws',
    // TLS material for that listener; generated under ASTERISK_CONFIG_DIR/keys
    // on first apply when these are left empty.
    tlsCert: env.SOFTPHONE_TLS_CERT || '',
    tlsKey: env.SOFTPHONE_TLS_KEY || '',
    stunUrls: list(env.SOFTPHONE_STUN_URLS, 'stun:stun.l.google.com:19302'),
    turnUrls: list(env.TURN_URLS, ''),
    turnSecret: env.TURN_SECRET || '',
    turnTtlSec: Math.max(300, int(env.TURN_TTL_SEC, 3600)),
    video: bool(env.SOFTPHONE_VIDEO, true),
    // A ticket is single-use and short-lived: it bootstraps one WebSocket.
    ticketTtlSec: Math.max(15, int(env.SOFTPHONE_TICKET_TTL, 120)),
    // Where the switch writes call recordings (inside the container).
    recordingDir: env.ASTERISK_RECORDING_DIR || '/data/recordings',
  },

  // Voice on the line, not in a vendor. Recognition runs in the browser (Web
  // Speech API) or in the native app (SFSpeechRecognizer), so it costs nothing
  // per minute; the voiceprint that can be required before a session is computed
  // here from the audio the browser sends.
  voice: {
    recognition: bool(env.VOICE_RECOGNITION_ENABLED, true),
    authEnabled: bool(env.VOICE_AUTH_ENABLED, true),
    // Cosine similarity, 0..1. Higher rejects more impostors and more of the
    // owner; the enrollment screen reports the spread it saw so it can be tuned.
    threshold: (() => {
      const value = Number(env.VOICEPRINT_THRESHOLD || 0.82);
      return Number.isFinite(value) && value > 0.5 && value < 0.999 ? value : 0.82;
    })(),
    // How long a passed check is good for, and therefore how long a session is
    // trusted without asking again.
    ticketTtlSec: Math.max(30, int(env.VOICEPRINT_TICKET_TTL, 300)),
    minSeconds: Math.max(1, int(env.VOICEPRINT_MIN_SECONDS, 1)),
    maxSeconds: Math.max(2, int(env.VOICEPRINT_MAX_SECONDS, 20)),
    // Per line, per hour: a voiceprint is a check, not a guessing game.
    attemptsPerHour: Math.max(3, int(env.VOICEPRINT_ATTEMPTS_PER_HOUR, 20)),
  },

  // Apple push for the native SCIF app. A VoIP push is the only thing that can
  // make a locked iPhone ring in CallKit, and it is free: APNs charges nothing,
  // the .p8 comes from the developer account this deployment already has.
  apns: {
    enabled: bool(env.APNS_ENABLED, false),
    keyId: env.APNS_KEY_ID || '',
    teamId: env.APNS_TEAM_ID || '',
    // The .p8 lives on the data volume; the env form is for hosts without one.
    keyPath: env.APNS_KEY_PATH || '',
    key: (env.APNS_KEY || '').replace(/\\n/g, String.fromCharCode(10)),
    bundleId: env.APNS_BUNDLE_ID || 'us.innotel.scif',
    // A VoIP push goes to <bundle>.voip, not to the app's own topic.
    topicSuffix: env.APNS_TOPIC_SUFFIX || '.voip',
    environment: env.APNS_ENVIRONMENT === 'production' ? 'production' : 'development',
    // Overridable so a test can point the sender at a local stub.
    host: env.APNS_HOST || '',
    // Ring a locked phone when the switch says its line is ringing.
    ringOnDial: bool(env.APNS_RING_ON_DIAL, true),
  },

  // Parking: the half of "answer on a locked iPhone" that the switch owns.
  //
  // A call that rings a phone in somebody's pocket cannot be joined by that
  // phone while the switch is still dialing the desk: Asterisk cannot add a
  // party to a call it has not answered yet. Parking gives the call somewhere to
  // wait — a slot with a name — so the app can dial that slot and be bridged.
  parking: {
    enabled: bool(env.PARKING_ENABLED, true),
    // Slots live in 7000-7999 because the dialplan retrieves one by dialing
    // _7XXX; a lot outside that range could not be reached from a phone.
    lot: (env.PARKING_LOT || 'telno').replace(/[^A-Za-z0-9_]/g, '') || 'telno',
    start: Math.min(7999, Math.max(7000, int(env.PARKING_START, 7001))),
    end: Math.min(7999, Math.max(7000, int(env.PARKING_END, 7099))),
    // How long the desk phone and an open browser ring before the call is parked
    // for the pocket phone: answer locally and parking never happens.
    ringSeconds: Math.min(45, Math.max(5, int(env.PARKING_RING_SECONDS, 12))),
    // How long a parked caller waits for a phone to pick it up before the line's
    // voicemail answers instead.
    timeoutSeconds: Math.min(300, Math.max(10, int(env.PARKING_TIMEOUT, 35))),
    mohClass: (env.PARKING_MOH || 'default').replace(/[^A-Za-z0-9_.-]/g, '') || 'default',
  },

  directory: {
    // The worldwide registry is served from every one of these hosts.
    domains: (env.DIRECTORY_DOMAINS ||
      'telno.directory,num.directory,number.directory,directory.telno.services,directory.pbx.services,directory.pbx.technology')
      .split(',')
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean),
    canonical: env.DIRECTORY_CANONICAL || 'telno.directory',
    maxResults: int(env.DIRECTORY_MAX_RESULTS, 50),
    submissionLimitPerHour: int(env.SUBMISSION_LIMIT_PER_HOUR, 5),
    otpTtlSeconds: int(env.OTP_TTL_SECONDS, 600),
    otpMaxAttempts: int(env.OTP_MAX_ATTEMPTS, 5),
    // Without a live SMS/email provider, verification codes are returned in the
    // API response only outside production so the flow stays testable.
    devExposeCodes: bool(env.DEV_EXPOSE_VERIFICATION_CODES, env.NODE_ENV !== 'production'),
    // ...and the console channel is the one case where that holds in production
    // too: the message is written to the log and nothing is sent, so a fresh
    // install whose only delivery channel is the console would have no way to
    // finish its own first login. A code that was never transmitted is not a
    // secret from the account that asked for it. Set
    // DEV_EXPOSE_VERIFICATION_CODES=false to switch this off as well.
    exposeSimulatedCodes: bool(env.DEV_EXPOSE_VERIFICATION_CODES, true),
  },

  // Billing automation. Reminders go out through the same delivery channel as
  // every other notice, and the ladder is measured in days *after* the due
  // date — an invoice is reminded, not nagged before it is owed.
  billing: {
    reminders: bool(env.REMINDER_ENABLED, true),
    reminderDays: (() => {
      // A rung is a day *after* the due date, so 0 is not a rung: reminding on
      // the day an invoice is owed would be nagging before it is late.
      const days = list(env.REMINDER_DAYS, '1,3,7,14,30')
        .map(Number)
        .filter((n) => Number.isFinite(n) && n >= 1);
      const unique = [...new Set(days)].sort((a, b) => a - b);
      return unique.length ? unique : [1, 3, 7, 14, 30];
    })(),
    reminderSweepMinutes: Math.max(5, int(env.REMINDER_SWEEP_MINUTES, 30)),
    // Two reminders for the same invoice inside this window would read as spam,
    // however many sweeps happen in between.
    reminderGapHours: Math.max(1, int(env.REMINDER_GAP_HOURS, 20)),

    // An AI Number's text allowance is warned about before it runs out, once at
    // the low rung and once when it is used up. The rung is a percentage of the
    // month's included texts; the sweep is minutes between passes.
    usageAlerts: bool(env.USAGE_ALERTS, true),
    usageAlertPercent: Math.min(Math.max(int(env.USAGE_ALERT_PERCENT, 80), 50), 99),
    usageAlertSweepMinutes: Math.max(10, int(env.USAGE_ALERT_SWEEP_MINUTES, 60)),

    // Escalation: a final notice states a date, and the suspension happens on
    // that date. Turning this off leaves the reminder ladder running but never
    // switches a customer off.
    escalation: bool(env.ESCALATION_ENABLED, true),
    // Days past due at which the final notice replaces the ladder.
    finalNoticeDays: Math.max(1, int(env.FINAL_NOTICE_DAYS, 30)),
    // Days after the final notice before service is suspended. The exact date is
    // printed in the notice, so 0 means "today" and is not offered.
    suspendGraceDays: Math.max(0, int(env.SUSPEND_GRACE_DAYS, 14)),
    // What a caller hears when a suspended line answers. Spoken once by the
    // platform's own voice and played from the switch's sounds directory, so a
    // suspended number costs no AI call and no per-minute charge to apologise.
    suspendMessage: String(
      env.SUSPEND_MESSAGE ||
        'The service on this number is suspended because the account has an unpaid balance. Please contact billing to restore service.'
    ).slice(0, 600),

    // Rent on the bill. A number's monthly cost is recorded in the ledger by the
    // rental sweep; this switch decides whether it also becomes a line on the
    // account's invoice. Turning it off leaves the ledger intact.
    rentInvoicing: bool(env.RENT_INVOICING_ENABLED, true),
  },

  // Online payment for invoices. The button in a final notice or a suspension
  // email points at this platform, which creates a Stripe Checkout Session and
  // redirects; Stripe's key lives in the vault (Settings → Vault) or here.
  payments: {
    enabled: bool(env.PAYMENTS_ENABLED, true),
    // Overridable so a test can point the API at a local stub instead of
    // charging a real card.
    apiUrl: String(env.STRIPE_API_URL || 'https://api.stripe.com').replace(/\/+$/, ''),
  },

  // The number provider. DIDs are searched, bought and released through VoIP.ms.
  // Its API password is separate from the portal password and belongs in the
  // vault (Settings → Vault) on a deployment that has one; the values here are
  // the .env-only fallback and the defaults an order is placed with.
  voipms: {
    // Overridable so a test can point the client at a local stub.
    apiUrl: String(env.VOIPMS_API_URL || 'https://voip.ms/api/v1/rest.php'),
    apiUsername: env.VOIPMS_API_USERNAME || '',
    apiPassword: env.VOIPMS_API_PASSWORD || '',
    // Where a newly bought DID rings: a routing string such as
    // `account:100001_telno`. Empty means every order has to name one.
    routing: env.VOIPMS_ROUTING || '',
    // The DID verification codes are texted from. Empty means the first DID
    // bought through the console is used; the vault value wins over this one.
    smsDid: env.VOIPMS_SMS_DID || '',
    pop: int(env.VOIPMS_POP, 1),
    // 1 = per minute, 2 = flat monthly. Flat is what an unlimited plan sells.
    billingType: int(env.VOIPMS_BILLING_TYPE, 2),
    dialTime: int(env.VOIPMS_DIAL_TIME, 60),
    cnam: bool(env.VOIPMS_CNAM, false),
    // What the DID costs us a month, in minor units. Stored on the number so the
    // bill can answer for it; 0 means "not priced yet", not "free".
    monthlyCostCents: int(env.VOIPMS_DID_MONTHLY_CENTS, 0),
    // What a vanity-number request holds as a deposit, in minor units. It is
    // billed on the account's month and refunded (or applied) when the number is
    // found; asking for a specific word costs the carrier time to search.
    vanityDepositCents: int(env.VOIPMS_VANITY_DEPOSIT_CENTS, 3000),
    // How many candidates a customer is shown. Five is enough to choose from and
    // few enough to read on a phone.
    numberChoices: int(env.VOIPMS_NUMBER_CHOICES, 5),
    currency: (env.VOIPMS_CURRENCY || 'USD').toUpperCase(),
    timeoutMs: int(env.VOIPMS_TIMEOUT_MS, 15000),
  },

  // Backups of everything the data volume holds. The database is dumped with
  // `VACUUM INTO` rather than copied, so a running instance produces a
  // consistent snapshot without stopping the platform.
  backup: {
    enabled: bool(env.BACKUP_ENABLED, true),
    // 0 turns the schedule off; the API and the CLI still work.
    intervalHours: Math.max(0, int(env.BACKUP_INTERVAL_HOURS, 24)),
    // How many archives to keep. One is a mistake waiting to happen: the good
    // copy and the bad state can be the same file.
    keep: Math.max(1, int(env.BACKUP_KEEP, 7)),
    dir: env.BACKUP_DIR || '',
  },

  // Dograh, the voice-agent runtime the interview agents are built on.
  //
  // The URL and API key are normally stored in the vault from the Interview
  // agents page, so a deployment can be pointed at a Dograh install without a
  // redeploy; these values are the .env-only fallback. `stasisApp` is the name
  // Dograh generates for its Asterisk ARI configuration, and it is what the
  // switch's dialplan hands an interview DID to. Empty means the DID is not
  // routed to Dograh yet — an unfinished setup, not a broken one.
  dograh: {
    url: String(env.DOGRAH_URL || '').replace(/\/+$/, ''),
    apiKey: env.DOGRAH_API_KEY || '',
    stasisApp: env.DOGRAH_STASIS_APP || '',
    telephonyConfigId: int(env.DOGRAH_TELEPHONY_CONFIG_ID, 0) || null,
    timeoutMs: Math.max(3000, int(env.DOGRAH_TIMEOUT_MS, 20000)),
    // The ARI user the switch exposes to Dograh. Dograh asks for it as the
    // "ARI Username" and "App Password" on its telephony configuration.
    ariUser: env.DOGRAH_ARI_USER || 'dograh',
    ariSecret: env.DOGRAH_ARI_SECRET || '',
  },

  // The language model behind grading, campaign suggestions and the operations
  // autopilot. Any OpenAI-compatible gateway works; the key belongs in the
  // vault (Settings → Vault → LLM_API_KEY), the environment is the fallback.
  ai: {
    enabled: bool(env.AI_ENABLED, true),
    baseUrl: (env.LLM_BASE_URL || 'https://gateway.innotel.us/v1').replace(/\/+$/, ''),
    model: env.LLM_MODEL || 'gpt-4o-mini',
    timeoutMs: Math.max(3000, int(env.LLM_TIMEOUT_MS, 30000)),
    // Voicemail transcription goes to the same gateway's `/audio/transcriptions`,
    // unless TRANSCRIBE_URL names a speech server of its own (the speaches
    // instance that already serves TTS does both). A server on the LAN needs no
    // gateway key, so a keyless gateway scope cannot strand voicemail.
    transcribeUrl: String(env.TRANSCRIBE_URL || '').trim().replace(/\/+$/, ''),
    // The model is configurable because a gateway may expose Whisper under a
    // provider-qualified name (`openrouter/openai/whisper-1`).
    transcribeModel: env.TRANSCRIBE_MODEL || 'whisper-1',
    transcribeTimeoutMs: Math.max(10000, int(env.TRANSCRIBE_TIMEOUT_MS, 120000)),
  },

  // The voice agent's write surface. The key is required: with none set, the
  // endpoints answer 503 rather than becoming an anonymous mail relay.
  agent: {
    key: env.AGENT_TOOL_KEY || '',
    notifyEmail: env.AGENT_NOTIFY_EMAIL || env.ADMIN_EMAIL || '',
    mailFrom: env.AGENT_MAIL_FROM || '',
  },

  // Text to speech for voicemail greetings. An OpenAI-compatible endpoint
  // (speaches, OpenAI, a local server) is used when set; espeak-ng inside the
  // image is the offline fallback, so a new line always has a greeting.
  tts: {
    url: String(env.TTS_URL || '').trim(),
    model: env.TTS_MODEL || 'speaches-ai/Kokoro-82M-v1.0-ONNX',
    voice: env.TTS_VOICE || 'af_heart',
    timeoutMs: Math.max(2000, int(env.TTS_TIMEOUT_MS, 20000)),
  },
  // The switch and the app share this volume, so a greeting written here is the
  // one Asterisk plays without a reload.
  voicemailSpool: env.ASTERISK_SPOOL_DIR || '/var/spool/asterisk',
  // Stalwart: the mail server behind the customer mailboxes. The admin API is
  // what creates them; credentials live in the vault once an operator saves
  // them in Settings.
  mail: {
    url: String(env.STALWART_URL || 'https://mail.innotel.us').replace(/\/+$/, ''),
    adminUser: env.STALWART_ADMIN_USER || '',
    adminPassword: env.STALWART_ADMIN_PASSWORD || '',
    domain: String(env.MAILBOX_DOMAIN || 'telno.tel').toLowerCase(),
    host: env.MAILBOX_HOST || 'mail.innotel.us',
    webmailUrl: env.MAILBOX_WEBMAIL_URL || '',
  },
  // OnTrak is the family's operations console at ontrak.technology. This
  // platform reads it and, for the three administrators named in the call-history
  // policy, makes the same account change the portal's people page makes. The
  // service token is the portal's own (ONTRAK_SYNC_API_TOKEN) and never leaves
  // this process; the Continuum ledger is where a write is evidenced.
  ontrak: {
    portalUrl: String(env.ONTRAK_PORTAL_URL || 'https://ontrak.technology').replace(/\/+$/, ''),
    syncUrl: String(env.ONTRAK_SYNC_API_URL || 'https://sync.ontrak.technology').replace(/\/+$/, ''),
    syncToken: env.ONTRAK_SYNC_API_TOKEN || '',
    // Empty until the Continuum prototype is staged somewhere this box reaches.
    continuumUrl: String(env.ONTRAK_CONTINUUM_URL || '').replace(/\/+$/, ''),
    continuumKey: env.ONTRAK_CONTINUUM_KEY || '',
    timeoutMs: Math.max(1500, int(env.ONTRAK_TIMEOUT_MS, 8000)),
  },
  notify: {
    channel: env.NOTIFY_CHANNEL || 'console', // console | twilio | resend
    from: env.NOTIFY_FROM || 'directory@telno.directory',
    // Overridable so a test can point the mail adapter at a local stub instead
    // of the real provider. The path appended is `/emails`.
    resendUrl: env.RESEND_API_URL || 'https://api.resend.com',
    // Mailjet is the second email provider; the path appended is `/v3.1/send`.
    mailjetUrl: env.MAILJET_API_URL || 'https://api.mailjet.com',
    // An operator's choice, normally stored in the vault instead.
    emailProvider: String(env.EMAIL_PROVIDER || '').toLowerCase(),
    // Which provider texts: voipms, twilio, or empty for "whoever is ready".
    smsProvider: String(env.SMS_PROVIDER || '').toLowerCase(),
    smtpUrl: env.SMTP_URL || '',
    twilioSid: env.TWILIO_ACCOUNT_SID || '',
    twilioToken: env.TWILIO_AUTH_TOKEN || '',
    twilioFrom: env.TWILIO_FROM || '',
  },
};

if (!config.telephony.simulate && !config.telephony.amiSecret) {
  config.telephony.simulate = !env.AMI_SECRET;
}

/**
 * A production boot refuses to start on the settings that quietly become
 * incidents: a password every reader of this repository knows, or an insecure
 * public URL on a hostname that is actually reachable.
 *
 * Local development is left alone deliberately — `PUBLIC_URL=http://localhost`
 * is not a mistake, it is a laptop — which is why the URL check looks at the
 * host and not just the scheme.
 */
const DEMO_PASSWORDS = new Set([
  'telno-demo-owner',
  'telno-demo',
  'password',
  'password123',
  'administrator',
  'changeme',
  'letmein',
  'admin',
  'telno',
  'test1234',
]);

/** Loopback, and the RFC1918 ranges plus their IPv6 equivalents. */
function isPrivateHost(host) {
  const name = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!name) return true;
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local')) return true;
  if (name === '::1' || name.startsWith('fe80:') || name.startsWith('fc') || name.startsWith('fd')) return true;
  const v4 = name.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const [a, b] = v4.slice(1).map(Number);
  return a === 127 || a === 10 || a === 0 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31);
}

/** Problems that must stop a production boot, as a list of human sentences. */
export function productionProblems() {
  const problems = [];
  if (!config.isProd) return problems;

  const supplied = (process.env.ADMIN_PASSWORD || '').trim();
  if (supplied) {
    if (DEMO_PASSWORDS.has(supplied.toLowerCase())) {
      problems.push('ADMIN_PASSWORD is a known default — choose one that is not in this repository');
    } else if (supplied.length < 12) {
      problems.push(`ADMIN_PASSWORD is ${supplied.length} characters — production requires at least 12`);
    }
  }

  if (!config.allowInsecurePublicUrl) {
    try {
      const url = new URL(config.publicUrl);
      if (url.protocol === 'http:' && !isPrivateHost(url.hostname)) {
        problems.push(
          `PUBLIC_URL is http:// on ${url.hostname} — sessions are marked secure in production, so sign-in over plain HTTP would fail; use https:// or set ALLOW_INSECURE_PUBLIC_URL=true`
        );
      }
    } catch {
      problems.push(`PUBLIC_URL is not a valid URL: ${config.publicUrl}`);
    }
  }

  return problems;
}

export function assertConfig() {
  if (config.isProd && !config.sessionSecret) {
    throw new Error('SESSION_SECRET must be set in production');
  }
  const problems = productionProblems();
  if (problems.length) {
    throw new Error(`Refusing to start in production:\n  - ${problems.join('\n  - ')}`);
  }
  if (!config.sessionSecret) {
    // Deterministic per-process fallback so local dev works without a .env.
    config.sessionSecret = `dev-only-${config.port}-not-for-production`;
  }
  if (!config.apiKeyPepper) config.apiKeyPepper = config.sessionSecret;
}
