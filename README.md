<div align="center">

[![License: AGPL-3.0-or-later](https://img.shields.io/badge/license-AGPL--3.0--or--later-brightgreen.svg)](LICENSE)

# ☎️ Telno — Telephony Platform & Worldwide Phonebook

**The phone system and the phonebook in a single container — extensions, trunks, IVR, voicemail, fax, SMS, AI voice agents, an encrypted WebRTC softphone, automatic billing and a device estate. One image, one database, no per-seat fees.**

Telno is a self-hosted telephony platform and a worldwide number registry that answer together: the
same image that answers a call also answers *who is this number?* — on six public directory hostnames,
with one login and one source of truth.

[![CI](https://github.com/innotelinc/telno/actions/workflows/ci.yml/badge.svg)](https://github.com/innotelinc/telno/actions/workflows/ci.yml)
[![theme: Unity](https://img.shields.io/badge/theme-Unity-6366f1)](https://github.com/innotelinc/innotel-platform-stack/tree/main/standards/unity)
[![Runtime](https://img.shields.io/badge/runtime-Node%2024%20·%20Fastify%205-1f6feb)](package.json)
[![Database](https://img.shields.io/badge/database-SQLite%20·%20node:sqlite-0b7285)](src/db/schema.sql)

**Landing page:** [web/landing](web/landing) — shipped inside the image and served by the platform at
`/landing` (so it rides the install's own domain and TLS). The theme assertion in
[pages.yml](.github/workflows/pages.yml) still runs on every change; GitHub Pages needs a plan that
includes it, so nothing is published to `innotelinc.github.io/telno` while the repository stays private ·
**Platform stack:** [innotelinc/innotel-platform-stack](https://github.com/innotelinc/innotel-platform-stack)

</div>

---

One telephony platform, one API, one number registry, six public directory hostnames — in a single
container.

```
   ┌─────────────────────────── docker container ───────────────────────────┐
   │                                                                        │
   │  Asterisk 20 ──AMI──►  Fastify control API  ◄──HTTP──  React UI (static)│
   │      │                        │                        + /d/<host>      │
   │      │                      SQLite                                      │
   │      └──── SIP / RTP          │                                         │
   │                               └──►  registry + directory               │
   └────────────────────────────────────────────────────────────────────────┘
        one image · two processes · one database · ~200 MB RSS
```

## What it replaces

A live audit of the running stack (see [docs/AUDIT.md](docs/AUDIT.md)) found four applications, four
logins, three design systems and no shared API: Zeus (Next.js), Capstone (Next.js), FreePBX (PHP) and
AvantFAX (PHP). This rebuild collapses them into one control plane with a single identity, a single
number table and one design system.

| Requirement | Where it lives |
|---|---|
| Modern interface | `web/` — dark shell, tokens derived from the audited app, container queries, real focus states |
| Robust UI | every screen has loading / empty / error states; forms validate server-side; keyboard + screen-reader paths |
| New features | worldwide registry, verification queue, DID routing, live channel view, config preview, audit trail |
| Plug and play | `docker compose up`, secrets self-generate, demo data optional, verification channel set by one env var |
| All in one | Asterisk + API + UI in one image, one database, one supervisor |
| Docker container | [Dockerfile](Dockerfile), [docker-compose.yml](docker-compose.yml) |
| Dedupe | E.164 is the primary key; listings dedupe on normalized name; submissions detect duplicates before review |
| Slimmer platform + API | Node 24 + SQLite (`node:sqlite`, no native modules) + static UI — no SSR runtime, no ORM, no Redis |
| Worldwide phonebook | `telno.directory`, `num.directory`, `number.directory`, `directory.telno.services`, `directory.pbx.services`, `directory.pbx.technology` |

## Install from the published build

A machine without this checkout installs the same platform in one command. It needs an
install key, because the release archive is the platform itself — source included — and this
repository is private: create one in the console under **Settings → API keys**, scope
`install`.

```bash
TELNO_KEY=<key> curl -fsSL https://telno.services/install.sh | sh
```

The installer picks the compose file for the host — host networking on Linux, published
ports on Docker Desktop — fetches [`deploy/env.example`](deploy/env.example) as `.env`, loads
the release archive from `https://telno.services/download/telno-<version>.tar.gz`, and starts
the container. That path is gated: a staff session or a key with the `install` scope, checked
before the file is looked up so an anonymous caller cannot probe which releases exist. It
pulls from a registry only when `TELNO_IMAGE` is set: a public registry can rate-limit a
push, and an install path should not depend on someone else's quota.

Producing that archive is one command against a built image:

```bash
docker save innotel/telno:1.0.0 innotel/telno:latest | gzip -1 > telno-1.0.0.tar.gz
```

It belongs in `$DATA_DIR/releases/` on the host that serves the installer; the app serves
that directory at `/download/` with range support, so a resumed download works and the
archive stays out of the image. [`deploy/`](deploy) holds both compose files and the
installer, and `npm run build` stages all of them into the build output.

## Quick start

```bash
docker compose up -d --build
docker compose logs -f telno
```

First boot generates the owner password and writes it to the data volume, mode
0600, at `data/first-run-password.txt`. It is deliberately not printed: a
container log ends up in scrollbacks, log drivers and tickets, and the only
person who needs the password is the one who can read the volume. Boot says
where it went:

```
================================================================
  First run — owner account created
  Email:    admin@telno.local
  Password: written to /data/first-run-password.txt
================================================================
```

```bash
docker compose exec telno cat /data/first-run-password.txt
```

Changing your password — **Account** in the console, or `POST /api/auth/password`
with `currentPassword` and `newPassword` — deletes the file, because the
generated password is dead from then on. The console says so for as long as the
file is there, and shows the exact command that reads it. Setting
`ADMIN_PASSWORD` before the first boot skips the file altogether, which is the
better option anywhere that is not a laptop — then no file is written at all.

Open <http://localhost:8080> and sign in. A switch with no line yet opens
**Get started**, which creates the first extension, attaches a number you own and
takes you to the softphone to register — three steps, and the platform can then
place and receive a call. The public directory is at
<http://localhost:8080/d/telno.directory>.

Optional demo data (27 listings across 19 countries, 5 extensions, 180 calls, a moderation queue):

```bash
docker compose exec telno node src/seed.js
```

### One image, three roles: `TELNO_ROLE`

The image contains both halves — the platform (API + UI) and the switch (Asterisk + AMI).
`TELNO_ROLE` decides which of them this container starts:

| `TELNO_ROLE` | Starts | Use it for |
|---|---|---|
| `all` (default) | API **and** Asterisk, in one container | a laptop, a single box, `docker compose up` |
| `app` | API only; no Asterisk, no AMI server | the platform half of a split deployment |
| `engine` | Asterisk only; waits up to 180 s for `/etc/asterisk/asterisk.conf`, then gives up loudly | the switch half, restarted on its own |

The split exists because the engine is the half that has to restart: reloading a module, a
new dialplan or a crashed channel driver should not restart the API and drop every signed-in
session. With the two roles in separate containers, `docker compose restart telno-engine`
leaves the platform serving (its health endpoint never misses a beat) and the API reconnects
to AMI by itself when the switch comes back — no restart, no manual retry.

`docker-compose.yml` ships that pairing: `telno` runs `TELNO_ROLE=app` and `telno-engine` runs
`TELNO_ROLE=engine`, with the engine's Asterisk listening on the app's network namespace
alias so AMI stays on `127.0.0.1:5038`. A single-box install can set `TELNO_ROLE=all` on the
only service and skip the second one entirely.

### Without Docker

Node 24 is required, and nothing will let you find that out the hard way: `npm install` refuses to
build the tree on an older runtime (`.npmrc` sets `engine-strict`), `npm run dev` and `npm start` run a
small guard first, and the image fails its build rather than shipping a container that cannot import
`node:sqlite`. `nvm use` reads the version from `.nvmrc`.

```bash
npm install
npm run build
npm run seed          # optional demo data
SESSION_SECRET=local-dev TELEPHONY_SIMULATE=true npm start
```

`TELEPHONY_SIMULATE=true` runs the platform without a switch — useful for UI work. Everything else
behaves identically.

## Verify it

```bash
npm run smoke       # 237 end-to-end checks, on an instance it starts itself
npm run smoke http://localhost:8080   # or against an instance you already have running
```

With no URL the suite provisions its own instance: a temporary data directory, a seeded database and
its own switch configuration directory, so it needs no prior state and cannot touch yours. It stubs
the payment and mail providers on loopback, so a run never reaches Stripe, Resend or Mailjet — and
never needs a key. The temporary directory is removed when the run ends.

The suite covers number normalization across 245 countries, dedupe, submission → OTP → approval,
opt-out and reversal, API-key scopes, config generation, the softphone's TLS and recording policy,
payments and escalation, and session invalidation. It cleans its own fixtures, so it can be run
repeatedly. OpenSSL on `PATH` is the one external tool it expects: the switch certificate is
generated the same way a first boot generates it.

## Directory hostnames

All six hosts serve the same registry and the same code; each has its own label, tagline and accent,
edited in **Settings → Directory hostnames**. Point DNS at the container and add the hosts to your
reverse proxy. The app matches the request host only for presentation — data is shared by design.

Branding also works per-request through the path (`/d/directory.pbx.services`), which is handy before
DNS is ready.

## Verification of listings

A listing is only published after two independent steps:

1. **Proof of control** — the submitter receives a 6-digit code on the number itself (SMS) or on an
   address they control (email). Codes are hashed, expire in 10 minutes, and allow 5 attempts.
2. **Operator review** — a verified submission sits in the moderation queue until an operator
   approves it.

Delivery is pluggable. Without configuration, codes are logged to the container output (and returned
in the API response outside production so the flow stays testable). Set one variable to go live:

```yaml
environment:
  NOTIFY_CHANNEL: twilio      # or resend for email
  # TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM
  # RESEND_API_KEY
```

## API

Full reference: [docs/API.md](docs/API.md). Public lookups need no key; everything else uses a session
cookie, bearer token, or `x-api-key`.

```bash
# Public: resolve and look up any number
curl "http://localhost:8080/api/public/lookup?number=+44%2020%207946%200958"

# Search the worldwide directory
curl "http://localhost:8080/api/public/search?q=coffee&country=US"

# Authenticated registry access with an API key (create one in Settings)
curl -H "x-api-key: tl_…" "http://localhost:8080/api/numbers?limit=5"
```

## Console

Twenty-three screens behind one login, grouped the way the work is done:

| Group | Screens |
|---|---|
| Telephony | Get started, Dashboard, Softphone, Call history, Extensions, Trunks, Call routing, Voicemail, Fax, Messages |
| Voice & automation | Voice agents, Workflows, Marketing |
| Registry | Numbers, Moderation |
| Business | Billing, Plans, Estate |
| Operations | Health, Operations, Connected systems, Settings, Account |

Every screen reads and writes the API in [docs/API.md](docs/API.md) — no screen keeps its own copy of
the data — and refreshes its counters after each write so the tiles and the list never disagree.

## Softphone and encrypted calling

**Softphone** is a real browser phone: audio and video, screen sharing, DTMF into IVRs, and a live
read-out of whether the call is encrypted. It registers as a second endpoint on the same extension,
so calling 101 rings the desk handset and the browser at the same time.

The two endpoints are `<ext>` for the handset and `webrtc-<ext>` for the browser, and each
authenticates as its own name — chan_pjsip identifies a registration by the user part of the
request, so a browser that registered as plain `101` would land on the handset endpoint and lose
DTLS-SRTP. The softphone session endpoint returns the right identity; nothing in the UI has to know.

```
browser ── SIP over WSS ──▶ chan_pjsip :8089        signaling, TLS only
browser ◀─ DTLS-SRTP ─────▶ Asterisk   RTP 10000–10100 (published by compose)
browser ── presence ──────▶ /api/softphone/ws      who is on the line, call intents
```

Nothing in the path is optional. The generated `webrtc-<ext>` endpoint is `media_encryption=dtls`,
`ice_support=yes`, `rtcp_mux=yes`, `use_avpf=yes`, and only offers `opus`, `ulaw`, `alaw` plus `vp8`
and `h264` when video is enabled — a plaintext RTP attempt cannot negotiate at all. The platform
never touches media: it mints a single-use ticket, hands the browser its own extension credentials
and time-limited TURN credentials, and keeps the presence channel. See [docs/API.md](docs/API.md).

| Need | Setting |
|---|---|
| Public address of the switch socket | `SOFTPHONE_WSS_URL` (default `wss://<host>:8089/ws`) |
| Certificate | generated under `ASTERISK_CONFIG_DIR/keys` on first apply, or `SOFTPHONE_TLS_CERT` / `SOFTPHONE_TLS_KEY` |
| Publish the port | `8089` in compose, plus `10000–10100/udp` for media |
| Hard NAT | `TURN_URLS` + `TURN_SECRET` (coturn `use-auth-secret`); STUN alone is otherwise fine |
| Docker NAT | `ASTERISK_EXTERNAL_ADDRESS` (defaults to the `PUBLIC_URL` host) — otherwise ICE advertises the container IP and media never arrives |
| Video | `SOFTPHONE_VIDEO=false` removes the video codecs and the stream limit |

### The phone in its own window

A page's registration dies with the page: navigate the console and the softphone unmounts, so a call
in progress goes with it. The softphone therefore has its own window
(`/softphone?window=1`) — its own document and its own user agent, with no sidebar or topbar, sized to
sit beside the console. The phone icon in the topbar opens it from any screen; **Open in a window** on
the softphone page does the same.

Reopening focuses the running window instead of making a second one. That is not cosmetic: a window is
opened by name, and passing a URL to an existing window reloads it — which would drop the call. The two
sides agree over a `BroadcastChannel`, so the console only calls `window.open` when nothing answers.
Closing the window releases the extension; leaving it open keeps the line registered while you read a
call log, edit a voice agent or publish to the directory.

**Encryption is per leg, and that is the honest limit.** Your leg is DTLS-SRTP the moment you use
the softphone; the far leg is encrypted only if the carrier or the other end encrypts it. Over a SIP
trunk ask for TLS signaling plus SRTP media from the provider — if they cannot offer it, the call is
protected inside your network and plaintext on their network. That is a property of the PSTN, not of
this container, and the UI reports what your leg actually negotiated rather than claiming the call is
end-to-end secure.

### Proving it end to end

A fresh container has no extensions, so the switch starts with no endpoints at all. The order that
works is: bring it up, add an extension, apply the config, then register in the browser.

```bash
docker compose up -d --build
docker compose exec telno sh -c 'ls /etc/asterisk/keys'   # telno.crt / telno.key exist

# 1. create the extension the browser will register as (secret comes back once)
curl -s -X POST http://localhost:8080/api/auth/login -H 'content-type: application/json' \
  -d '{"email":"owner@telno.local","password":"<first-boot password from docker compose logs>"}' -c /tmp/c.txt
curl -s -X POST http://localhost:8080/api/extensions -b /tmp/c.txt -H 'content-type: application/json' \
  -d '{"extension":"101","displayName":"Front Desk","voicemail":true}'

# 2. generate the endpoint and reload the switch
curl -s -X POST http://localhost:8080/api/system/apply -b /tmp/c.txt -H 'content-type: application/json' -d '{}'

# 3. the WSS listener is live
openssl s_client -connect localhost:8089 -brief </dev/null 2>&1 | head -5
```

Then open **Softphone**, pick 101, and press **Connect softphone**. The registration badge must read
*Registered* and the signaling tile must show `wss://<host>:8089/ws`.

A self-signed certificate is the one thing a browser will not work around: Chrome refuses a WSS
connection to an untrusted certificate and offers no "continue anyway". Either trust the generated
certificate on the client (`certutil -user -addstore Root /etc/asterisk/keys/telno.crt` on Windows, or
the equivalent for your platform for that one certificate only), or supply a real one with
`SOFTPHONE_TLS_CERT` / `SOFTPHONE_TLS_KEY`. The platform reports the listener's SHA-256 fingerprint in
`GET /api/softphone/status` so you can check what you are trusting.

For a call, media has to reach the switch: publish `10000–10100/udp` (compose does), and set
`ASTERISK_EXTERNAL_ADDRESS` to the host address the browser can see — otherwise ICE advertises the
container's internal IP and audio never connects.

### A From header a browser will accept

A browser is stricter than a desk phone: its SIP stack parses every header before the call exists, so
it rejects a message it cannot read. Two things in the generated endpoint follow from that.

- **`from_domain`** — the switch puts `SIP_DOMAIN` (default: the `PUBLIC_URL` host) in the From/To
  URI. Docker names containers with a hex id, and a digit-leading host parses as a malformed IPv4
  address; the browser then refuses the whole INVITE and the call rings silently. Set `SIP_DOMAIN`
  to your real domain (`SIP_DOMAIN=telno.services`) in production.
- **The switch is built from source.** The packaged switch cannot take a browser INVITE: its RTP
  engine is compiled with a small packet ceiling and its negotiate stage drops the SDP that WebRTC
  offers, so a DTLS-only endpoint gets `488` while a plain handset works fine. The image builds
  Asterisk with its bundled pjproject on Debian for this reason — see the comments in the
  [Dockerfile](Dockerfile). Alpine is not a substitute: musl's headers break the switch's own
  allocator macros during the build.

### What a passing call looks like

Verified against a running container: the browser registered over `wss://localhost:8089/ws`, the
softphone dialed `101`, and the call came up with media in both directions.

```
[101] MEDIA DTLS-SRTP — Browser leg encrypted
[102] MEDIA DTLS-SRTP — Browser leg encrypted

 30f6c5d6 webrtc-101-0000000 00:00:47 opus  326  0  0%  322  0  0%
 30f6c5d6 webrtc-102-0000000 00:00:47 opus  322  0  0%  323  0  0%
```

The badge is not a guess: it follows the WebRTC transport's `dtlsState` to `connected` before it
claims encryption, so a call that never completes the handshake reads *No DTLS on this leg*. On the
switch side the same endpoints are `media_encryption=dtls` with no plaintext path at all — media can
only flow once the handshake finishes, which is why packets are counted on both channels.

That is the leg the platform controls. The far leg of a PSTN call is encrypted only if the carrier
offers TLS and SRTP — the badge reports what was negotiated rather than promising more.

### Recording policy reaches the switch

Voice agents own a per-direction recording policy (`recordInbound`, `recordOutbound`). Because only
the dialplan can start a recording, the generator writes it into `extensions.conf`: an inbound DID
whose number has an active agent with `recordInbound` gets `Set(__TELNO_AGENT=…)` and `MixMonitor`
before the call is routed, and outbound calls set `__TELNO_RECORD_OUT` from the caller's extension
before dialing through the trunk. Turning the switch off in the console removes those lines on the
next save — every change that touches a generated file rewrites it and reloads the switch, so the
UI and the switch cannot disagree. `MixMonitor` events are then matched
to the call row, so the recording is playable from call history.

## Connected systems

A console earns a row on this screen only when it is a separate product with its own admin surface
and a host that answers. A module this platform serves is a page here, not a link out. Two qualify:

```
pbx.innotel.site    System Control — the switch console: extensions, trunks, call records, adapters
scif.innotel.tech   SCIF — encrypted conversations and contact lookup between people
```

**Connected systems** registers each one with its landing path and its module catalog, and probes it
server-side every minute. The landing page carries the same list as a status band, and every module
is one search away on the systems screen. A console that answers with a sign-in redirect is reported
as **SSO sign-in** — that is health, not failure — while only transport errors and `5xx` count as
down. Nothing is proxied or cached: the platform is the front door and the index, and the consoles
stay the system of record for their own data.

FreePBX administration, AvantFAX, Zeus and the two Capstone consoles are not listed: their hosts
stopped resolving, and what was unique in them — the Capstone interview reports — is a page here now
(`/interviews`). Fax is a page here as well, and the Faxline workspace runs as its own process,
proxied under this session at `/faxline/`.

Rows are defaults, not policy. Boot inserts a missing default and never deletes: a catalog change
must be visible, not something that depends on when the container restarted. A default that has left
the list is retired from the screen, or by one explicit run:

```bash
npm run systems:retire -- --dry-run   # list what would go
npm run systems:retire                # remove the untouched rows
```

That script skips any row somebody has edited — a renamed, re-pointed or disabled row is a decision,
not a stale default. Register or re-point a system from the screen, or with the API:

```bash
curl -X POST http://localhost:8080/api/systems -b cookie.txt -H 'content-type: application/json' \
  -d '{"name":"Lab PBX","url":"https://lab.example.com/admin"}'
```

## Email and the credential vault

Outbound mail goes through **Resend or Mailjet** — the operator picks, and the keys live in an encrypted
vault inside the container rather than in the image, the compose file or a chat message. **Settings →
Email delivery** takes either provider's credentials, a sender address and the choice of which one
sends, then **Send test** proves the container can actually reach it.

Both providers can hold a key at once, so switching is a dropdown rather than a paste: the choice is
stored as `EMAIL_PROVIDER` in the same vault and takes effect on the next message, with no restart. An
explicit choice beats a key being present — a stored Resend key does not win while Mailjet is selected
— and a provider chosen without credentials fails loudly (`mailjet_not_configured`) instead of
falling back to the log, because a customer waiting on a final notice must not be failed silently.
Mailjet authenticates with a key *and* a secret; one without the other is treated as not configured.

```
key  ──AES-256-GCM──▶ /data/telno.db (secrets table)
API  ──never returns the value──▶ hint only: ••••a1b2
mail ──▶ invoice resends, directory verification codes, reports, test message
```

The same provider serves every message, so resending an invoice from Billing, a listing owner
verifying their entry, and the test button cannot disagree about whether mail works. Values are
encrypted under a key derived from `SESSION_SECRET`, which means a copy of the database does not
disclose a provider key — and that rotating `SESSION_SECRET` requires re-entering the values.
`RESEND_API_KEY`, `MAILJET_API_KEY`/`MAILJET_API_SECRET` and `EMAIL_PROVIDER` in the environment still
work for a compose-driven deployment, but vault entries take precedence and need no restart.

```bash
# Store or rotate the key without touching the container
curl -X PUT http://localhost:8080/api/system/vault/RESEND_API_KEY -b cookie.txt \
  -H 'content-type: application/json' -d '{"value":"re_…"}'
curl -X POST http://localhost:8080/api/system/email/test -b cookie.txt -H 'content-type: application/json' -d '{}'
```

## Operations

| | |
|---|---|
| Data | `/data` volume — SQLite database plus generated session/API/AMI secrets |
| Switch config | `/etc/asterisk` volume — regenerated from the database on every boot, and automatically after any change that touches it |
| Health | `GET /healthz` and `GET /api/healthz`; compose health check included |
| Backup | `docker compose exec telno sh -c 'sqlite3 /data/telno.db ".backup /data/backup.db"'` (or copy the volume while stopped) |
| Memory | Node capped at 192 MB; whole container fits comfortably in 512 MB |
| Ports | 8080 and 8089 published; 5038 (AMI), 5060/UDP and 10000–10100/UDP only when this box terminates calls |

For a real switch behind NAT, use `network_mode: host` (commented in the compose file) so SDP and RTP
are not rewritten.

### Recordings, fax content and billing

Call and voicemail audio lives on the data volume under `/data/recordings` — the database stores only
the file name. Voicemail audio can be attached from the console, and calls recorded by the switch are
playable from the call log. A fax is either a typed plain-text page or an uploaded PDF/image.

Voice agents record per direction (`recordInbound`, `recordOutbound`); both off means never. Invoices
can be corrected after they are issued, resent to the billing email, or marked paid by hand — each of
those is an audited action, not a silent edit.

A resent invoice is an HTML email: the invoice number, the amount in the invoice's own currency, the
billing period and the due date (or *paid on* for a settled one), with the same content as a text part
for clients that refuse markup. Both parts come from one template in
[mail.js](src/lib/mail.js) reading one row, so the subject, the HTML and the text cannot disagree.
The subject says *paid* rather than *due* once an invoice is settled — chasing a paid bill is the
fastest way to look like a broken system.

Money and dates are US throughout: dollars first, **MM/DD/YYYY**, 12-hour times.

### Reminders chase a past-due invoice by itself

A sweep runs at boot and every `REMINDER_SWEEP_MINUTES` (30 by default). It marks open invoices whose
due date has passed as `overdue`, then sends a reminder for each rung of `REMINDER_DAYS`
(`1,3,7,14,30` days past due) to the invoice's billing email. Each reminder is the same card as the
invoice — amount, due date and how many days late it is in the subject, the HTML and the text part.

The rungs live in a ledger (`invoice_reminders`), not in a counter. A row is written *before* the
provider is called and the (invoice, rung) pair is unique, so a restart, a second sweep or two
operators clicking **Run reminders now** cannot produce the same reminder twice. An invoice that is
already 40 days late gets the rung it has reached and records the rungs it missed as `skipped` rather
than firing a burst of five emails. A failed send stays open for a retry but waits out
`REMINDER_GAP_HOURS` first.

What stops a reminder: the invoice becoming paid or void, `remindersPaused` on that invoice, or no
billing email. **Send reminder now** in the invoice dialog ignores the gap for one deliberate nudge;
**Run reminders now** on the Billing screen does a full pass without waiting for the timer. Every
attempt, including failures and skipped rungs, is visible in the invoice dialog and audited.

Each row also names the provider that carried it — `provider` on the ledger, `lastProvider` and
`lastSendError` on the invoice — so "it says sent" can be traced to Resend, Mailjet or the container
log per message. A failed attempt records who was asked and why it failed while keeping the last
successful send time, which is what makes a provider outage visible without reading the service log.

### Escalation: a final notice, then suspension, then automatic restoration

An invoice that passes `FINAL_NOTICE_DAYS` (30 by default) stops being a reminder problem. One final
notice replaces the last rung — never an extra email on top of it — and it names the exact day
service stops: the notice date plus `SUSPEND_GRACE_DAYS` (14 by default). The ledger records it as
`kind: final`, so a second sweep cannot warn the same customer twice and the rungs it replaced are
recorded as `skipped`.

That date is stored on the billing account and acted on, not recomputed. When it arrives and money is
still owed, the sweep suspends the account:

- every extension whose `email` matches the billing identity is switched **off** and flagged
  `suspended_by_billing`; the Asterisk config is rewritten and reloaded, so the lines stop registering;
- customer logins on that email are blocked with **HTTP 402 `payment_required`**, and their sessions end
  immediately. The **owner role is never suspended** — locking the last administrator out of the
  platform is not a billing remedy;
- the customer gets a suspension email saying what stopped, what is owed and that payment restores it;
- further reminders stop: a reminder would point at a phone that no longer rings.

The identity is the invoice's billing email, lower-cased — one customer, one state, however many
invoices they owe. Currencies are never added together: the largest balance is the headline and each
currency stays separate.

Payment is the only thing anyone has to do. On the next sweep a suspended account whose balance has
gone to zero is reinstated automatically: the extensions the platform switched off come back on,
flagged logins are unblocked, the config is reloaded and no fee or phone call is involved. An
operator can also reinstate by hand from the Billing screen, which asks for confirmation when money
is still owed. `ESCALATION_ENABLED=false` keeps the reminder ladder running but never switches a
customer off.

### Paying from the notice

The final notice and the suspension email carry a **Pay now** button. It points at this platform, not
at Stripe directly: `/api/public/pay/invoice/<id>?t=<token>` creates a fresh Checkout Session and
redirects, so an old email still works after the session it would have used has expired. The token is
an HMAC over the invoice id — derived, never stored, and it grants exactly one thing: paying that bill.

The suspension email points at the account instead, which puts **every** unpaid invoice on one page.
A customer with three late invoices should not have to make three card payments to get their phones
back. Currencies are never mixed in a charge; the largest balance is what the page shows.

When Stripe confirms the payment it calls `POST /api/public/stripe/webhook`. The body is verified
against the endpoint secret in constant time with the timestamp checked, the invoice is marked paid
with the payment reference kept as a receipt, and a suspended account is reinstated immediately
rather than at the next sweep. Marking paid is idempotent: a replayed event is a no-op.

A **plan** is billed by Stripe, not by an invoice here, so its money needs its own path: the same
webhook records `invoice.paid` as a payment against the customer — what the plan is, the period it
covered and Stripe's `in_…` id as the receipt. It is deliberately not attached to a local bill,
because a bill's plan line is already marked as covered by the subscription and attaching the charge
would claim rent had been paid with plan money. The reference column carries a partial unique index,
so a retried event and the `invoice.payment_succeeded` flavour of the same collection are the same
row. Anything Stripe collected before the endpoint was listening is pulled in with **Sync from
Stripe** on the customer's Billing tab (`POST /api/crm/customers/:id/payments/sync`), which is
idempotent and also repairs an endpoint subscribed to the wrong events.

To switch it on:

1. Stripe → Developers → API keys → copy the secret key, and paste it into **Settings → Vault** as
   `STRIPE_SECRET_KEY` (or set it in `.env`). A vault key wins over the environment, so it can be
   rotated without a rebuild.
2. Stripe → Developers → Webhooks → add `https://<your-host>/api/public/stripe/webhook` for
   `checkout.session.completed`, `checkout.session.async_payment_succeeded` and `invoice.paid`, then
   store its signing secret as `STRIPE_WEBHOOK_SECRET` the same way.
3. Make sure `PUBLIC_URL` is the address customers actually reach: the links in the email are built
   from it.

Until a key is present the notices simply have no button — a dead button that opens a "payments are
not configured" page is worse than none, because it looks like the invoice was lost. `PAYMENTS_ENABLED=false`
turns the whole path off. Card details are entered on Stripe's page and never touch this platform, so
there is nothing here to be PCI-scoped for.

**Test Stripe connection** on the Billing screen (Escalation card) asks Stripe rather than trusting a
stored string: the key is proven with a balance call, write access with a $0.50 session that is expired
immediately, the webhook secret by signing a throwaway body and putting it through the same verifier
the live endpoint uses, and the registered endpoint by matching the URL and the two payment events
from Stripe's own list. Each row says `pass`, `check` or `fail` with the specific fix — an endpoint
left pointing at last week's host, a revoked key, or a `PUBLIC_URL` of `localhost` that Stripe can
never call are the failures a green badge would otherwise hide. A probe that cannot reach Stripe
says that, and not that the key lacks permission: the two have different fixes.

**Add missing events** in the same dialog closes the gap the check reports. It asks Stripe for the
endpoint and appends whatever this deployment needs — `invoice.paid` for plan charges, the
subscription lifecycle events for the portal gate — keeping every event already there. Replacing the
list instead of adding to it is how an endpoint silently loses an event, so it never does that. It is
idempotent: pressing it on a complete endpoint reports that nothing was missing, and an endpoint
subscribed to `*` is left alone.

The gap is also on the page, not only behind that button. Loading Billing reads the endpoint's event
list once — no Checkout session, nothing charged — and puts a strip above the totals when Stripe is
not sending everything this install relies on. It names what the gap costs (an invoice paid through
Stripe never being marked paid, a plan payment never reaching the customer's history, the portal not
learning about a lapsed subscription) and carries **Add missing events** right there, so the fix is
one press and not a hunt through a dialog. A paused endpoint, a webhook still on an old host, a key
without webhook read access and a host that cannot reach Stripe each say so in their own words, since
their fixes are in different places. A healthy endpoint draws nothing at all.

It keeps reading, so a change made in the Stripe dashboard shows up without a reload: once a minute
while the screen is open and the tab is visible, and immediately when the tab comes back. A hidden tab
asks Stripe nothing. A single unanswered read is retried before it is allowed to warn — this host has
blackholed `api.stripe.com` for a second and then resolved it fine, and a strip that flashes on every
blip teaches people to ignore it.

The same read covers the signing secret, because a secret rotated in Stripe's dashboard fails nothing
locally: the stored value is well formed and verifies its own signature, since it is being compared
with itself. The one honest signal is a delivery that arrived and did not verify, which the endpoint
already records, so the strip reports calls rejected *since this secret was stored* — a stale secret
looks exactly like a rotated one, and it says so above the totals instead of waiting for someone to
press Test. Rejections older than the current secret are ignored on purpose: junk aimed at a public
URL, or a failure from before the secret was corrected, says nothing about the value in place now, and
counting it would warn a fixed deployment forever. A missing, malformed (an `sk_…` key pasted in) or
self-verifying-failed secret is caught too.

### Devices check themselves in

Every handset, gateway, ATA or door phone gets a `dv_…` token when it is added on the Estate screen
(shown once). Point the device — or a provisioning cron — at the heartbeat and its status and
last-seen stay current without an operator touching the row:

```bash
curl -X POST http://localhost:8080/api/devices/heartbeat \
  -H "x-device-token: dv_…" -H "content-type: application/json" \
  -d '{"status":"online","ip":"10.10.1.21","firmware":"96.86.0.15"}'
```

The reply says when to come back (`checkInSec`) and when the platform would treat it as silent
(`staleAfterSec`). A live device that stops checking in shows as **silent** and counts toward the
attention tile; rotate its token to cut off a lost or replaced handset.

## Marketing: campaigns over the voice agents

The Marketing screen is an outbound pipeline, not a call list. A campaign is a list, a script and a
**goal**; every call that comes back is graded against that goal, and the campaign closes with a report
that leaves as a PDF and, if you want, as an email.

```
import a list  ->  claim a batch  ->  record each outcome  ->  graded  ->  report
```

- **Templates with a goal.** Renewal, win-back, lead qualification, appointment booking, payment
  follow-up and a check-in survey. Choosing one copies its goal and script into the campaign, where
  both are editable — the grader reads the goal and the script, so a vague goal produces grades nobody
  can defend.
- **Import de-duplicates.** One person per line, any number format; a name, an email and a number are
  picked out of it. A number already on the campaign, or on the platform-wide opt-out list, is dropped
  and counted in the reply — pasting the same list twice dials nobody twice.
- **Claims are exclusive.** `run` moves the next contacts to `calling` in the same statement that
  selects them, so two people working one campaign cannot call the same person. A claim left behind by
  a crashed run is released after 30 minutes.
- **A disposition becomes a grade.** The endpoint takes the disposition, the call length and the
  transcript, asks the model for a score with reasons and a next step, and falls back to a visible rule
  grader (disposition, duration, positive and negative signals) when no key is set. `do-not-call` is
  never graded: it is honored, and the number is added to the platform-wide opt-out list so no future
  campaign can dial it either.
- **The report is a document.** Results, dispositions, the recurring reasons the grader gave, the top
  graded calls, and a summary written from the totals — never from individual transcripts. It is
  emailed with the PDF attached and kept on the data volume; the download rebuilds the same document
  from the stored numbers, so what is downloaded months later matches what was sent.
- **AI is optional and honest.** Without `LLM_API_KEY` the console says "Rule grader", grading still
  works, and "Rewrite with AI" explains that it needs a model. Add the key under **Settings -> AI and
  subscriptions**; the Test button proves it with a real round trip rather than by the key existing.

The dialing belongs to whatever answers the phone: the softphone on the campaign's dialer extension, or
another agent engine claiming the same queue. The platform never pretends a call happened — the batch
reply says whether the switch is live or simulated.

## Plans, subscriptions and the paid portal

Plans and features are **rows**, not code. The admin console edits them at **Plans**; the public page
at `/subscribe` (linked as `SUBSCRIBE_URL`, e.g. `subscribe.telno.services`) reads the same rows, so an
edit is live on both sides at once and there is no second copy to keep in step.

- **Features are a catalog.** A plan carries a set of them; ticking or unticking a box changes the
  plan, the public page and what a subscriber is entitled to in one save. Deleting a feature removes it
  from every plan.
- **Retiring a plan is not deleting it.** It stops being sold; the customers on it keep it, because a
  subscription stores a snapshot of what was sold (name, price, currency, interval, seats).
- **Buying is Stripe Checkout in `subscription` mode.** A plan without a Stripe price is priced from
  its own numbers at checkout, so a price edit needs no dashboard step. Signup creates the customer
  account and then redirects; the **webhook is the authority** — `checkout.session.completed`
  activates, `customer.subscription.updated` / `deleted` move the status and the period end, and
  `invoice.payment_failed` marks it past due. Register all five events on the same endpoint as the
  invoices (Settings -> Stripe prints the URL; a missing subscription event shows as a `warn` row in
  the connection test).
- **The gate is one function.** A customer account needs a live subscription (`active` or `trialing`,
  period not lapsed); anything else is a `402 payment_required` on every console route. A **staff**
  account is never gated — locking the owner out of their own platform is not a billing remedy. A
  locked-out customer still gets `/api/portal/status` (why, and what the plans are) and `/subscribe`, so
  they can pay rather than stare at a login form.
- **Operators can override.** An account can be put on a plan without a card, moved between plans, or
  set active/canceled from **Plans -> Subscriptions**; onboarding a customer by hand creates the
  account and its subscription in one step. Every override is in the audit log with who did it.
- **The catalog mirrors out.** With `MAGNATE_WEBHOOK_URL` set (vault or environment), every plan
  create or edit is posted to the subscriber system of record with its feature list, so the pricing
  page here and billing elsewhere cannot drift. No webhook configured is a normal state, not an error.

## The customer panel (CRM)

**Customers** in the console is the operator's view of one person: everything the platform already
knows, joined, so answering the phone takes one screen instead of six. It is staff only — a
subscriber's own surface is the portal, and `/api/crm` answers them `403`.

- **It is derived, not duplicated.** The plan is the subscription that was sold, the balance is the
  sum of unpaid invoices, the lines are the numbers and their rent, and the calls are the switch's
  records. Nothing here re-enters billing, so the panel cannot disagree with a customer's bill.
- **The only records it owns** are the three things the platform could not already know: a **ticket**
  (a complaint, a bill query, a service change, a port, an outage), an operator's **private note**, and
  a **payment** — money that actually moved, outside the card flow.
- **Money is a row, not a status.** Stripe's webhook writes a payment when it settles an invoice, and
  bills marked paid before the ledger existed are backfilled once at boot. A transfer or cheque is
  recorded against the invoice it settles, so the bill reconciles without anyone reconstructing what
  the money was for. A negative amount is a refund.
- **The queue is worked, not listed.** Tickets sort by what is waiting on us: open before resolved,
  urgent before normal, past due before both. Every state change writes a system note, so a ticket's
  history explains itself. The first reply stops the response clock; an internal note does not.
- **One timeline.** Signups, plan changes, numbers rented and released, invoices issued and paid,
  payments, tickets and notes merge into a single activity feed in date order — built by reading those
  rows, so it cannot drift from them.

## The public site, and white-label

A visitor who is not signed in lands on the marketing site at `/` (also `/welcome`), not on a login
form. It is one page from introduction to signup: the headline with a live registry lookup, the
product sections, the features, the pricing, the account form and the FAQ. Every plan button scrolls
to the signup panel with that plan already selected, and the panel posts to the same
`POST /api/public/subscribe` the standalone `/subscribe` page uses. There is no second deployment and
no second design — the console, the site and the signup page are the same build.

- **The signup is on the page.** Name, email and password create the customer account, then the
  browser is handed to Stripe's hosted checkout; `success_url` returns to `/subscribe?status=success`,
  which polls until the webhook lands. A deployment with no Stripe key reports
  `payments.configured: false` on `/api/public/plans`, and the panel says checkout is off and disables
  the button instead of refusing the submission at the last step.
- **The registry is searchable from the hero.** The lookup box calls `/api/public/lookup` and shows
  the listing or offers to claim the number, so the phonebook is demonstrated rather than described.
  Registry counters are shown only when they are non-zero — a brand-new deployment does not advertise
  "0 numbers indexed".

- **It is data-driven.** The features section is the union of the plans' features, the pricing table
  is the plan rows, and the counters come from the registry (`/api/public/stats`). Add a feature in
  Plans and it appears; change a price and the site shows it on the next request.
- **It is white-label.** The product name, vendor, tagline, description, accent color, logo URL,
  support and sales addresses, directory host and footer note are settings rows
  (`Settings → Branding`, owner only), served publicly at `/api/public/brand`. The site, the console
  header, the login screen, the signup page, the public directory and the document title all read
  them, and the accent is applied as CSS variables at runtime. A reseller renames the platform
  without a fork or an image build.
- **Two things are validated rather than trusted.** The accent has to be a six-digit hex value
  because it is written into a stylesheet, and the logo has to be an `http(s)` URL because every
  visitor's browser fetches it. Both are refused with a reason, not sanitized silently.
- **The directory is reachable from it.** The site lists the enabled directory hostnames and links
  each one, so the worldwide phonebook is part of the product story rather than a URL somebody has to
  be told.

```
GET /api/public/brand          the name, vendor, accent and links (no session)
PUT /api/system/brand          owner: change the brand; live on the next page load
```

## Repository

```
src/                 Fastify API
  db/                schema + node:sqlite access layer
  lib/               E.164, registry dedupe, security, channels, audit, ai, marketing,
                     subscriptions, payments, pdf, backup
  telephony/         AMI client, config generation, CDR ingest
  routes/            auth, registry, directory, telephony, system, workspace, systems,
                     marketing (campaigns) and portal (plans, subscriptions, signup)
web/                 React UI (Vite, static build) + design system
web/landing/         marketing page, staged into the build and served at /landing
docker/              entrypoint, supervisor, base Asterisk config
scripts/             CDP page profiler, end-to-end smoke test
docs/                audit, architecture, API reference
.github/workflows/   CI (smoke suite) and the conditional Pages publish
```

## Production readiness

What is already true of this code: passwords are stored with scrypt, sessions are HMAC-signed and
revocable per account (`token_version`), cookies are `httpOnly` + `sameSite=lax` and `secure` in
production, the API applies CSP, frame denial and a permissions policy, provider and payment keys live
in an encrypted vault that never returns a value, Stripe webhooks are signature-verified, migrations
run in place on boot, the container ships a `HEALTHCHECK`, and a reminder cannot be sent twice because
the (invoice, rung) pair is unique in the ledger.

Since that list was written, four of the five items are done and covered by the smoke suite:

| Item | What is true now |
|---|---|
| **Backups and restore** | Scheduled `VACUUM INTO` snapshots of the database plus the recordings, as a tar archive on the data volume. A restore is staged by the API and applied at boot, before the database is opened; the platform restarts itself to load it. Retention is configurable, and a restore cannot be pointed outside the backup directory. |
| **Non-root container** | Asterisk and the API run as an unprivileged `telno` user under the supervisor; the entrypoint fixes ownership of the volume on first boot and refuses to start if it cannot. |
| **A boot that asserts its inputs** | A production boot refuses a known default admin password and an `http://` public URL on a real host (loopback is exempt, for a tunnel that terminates TLS). |
| **The paid portal** | Enforced in one place (`entitlementFor`), with the override and the audit trail described above. |

Still outstanding, in the order it matters:

| # | Item | Why it matters |
|---|---|---|
| 1 | **Real TLS** | The console expects HTTPS in front (`secure` cookies are on in production) and the softphone's WSS listener serves a self-generated certificate unless `SOFTPHONE_TLS_CERT` and `SOFTPHONE_TLS_KEY` point at a real one. Browsers refuse an encrypted socket to a host with no certificate. |
| 2 | **Monitoring that outlives the process** | Health probes are read inside the console. A crash that takes the container down should page someone outside it. |
| 3 | **Multi-tenancy** | One container, one tenant. Selling plans to unrelated customers on one deployment needs a tenancy key on the registry, billing and campaign tables. |

## Notes and limits

- The demo seed uses ranges reserved for fiction (US `555-01xx`, UK `020 7946 0xxx`); it is not real
  subscriber data.
- The image has been built and run locally: `docker compose up -d --build` reaches a healthy
  container with the switch connected, and the served console bundle is checked against the source it
  was built from. It is not yet exercised on a hardened host — see [Production readiness](#production-readiness).
- Voicemail prompts and IVR audio are files on the switch (`custom/telno-<extension>`); recording
  management is out of scope for this version.
- One container, one tenant. Multi-tenant isolation would need a tenancy key on the registry tables.

## Fax, desk phones and internal messaging

**Fax is a call, not an API.** `res_fax` (with spandsp) runs on the switch and uses the SIP trunk voice
already uses. Nothing is billed per page, because no carrier fax service is involved.

The **Faxline workspace** (`innotelinc/telno-faxline`) runs as its own process beside the console —
cover page and attachments, scheduling, the outbox timeline, the inbox, send analytics and API keys.
The console proxies it at `/faxline/` behind its own session, so there is one sign-in and one product,
and the workspace reads its DIDs from this platform's registry instead of keeping a second inventory.
Its outbox is not a pipeline of its own either: a fax composed there is handed to this platform with
`POST /api/faxline/outbound`, transmitted by the switch with `res_fax` on the same trunk, and shown in
this console's history — the workspace follows the result of that row rather than simulating one, and
the `ref` it sends means a retry after a restart is answered with the row already made, not a second
dial.
Set `FAXLINE_URL` and `FAXLINE_TOKEN` in the deployment's `.env`: both sides compare the same token,
and the workspace refuses anything that did not arrive through the proxy.

The media is negotiated in one of two ways, and which one works is the carrier's decision:

- `FAX_T38=true` offers T.38, which is the cheapest on a clean link. A carrier that answers the mid-call
  renegotiation with `488 Not Acceptable Here` takes the whole call down with it — the switch does not get
  to fall back, because there is no call left to fall back on. VoIP.ms behaves exactly this way.
- `FAX_T38=false` sends the page as G.711 audio passed through spandsp. It uses more bandwidth and is
  slower, but it works on any trunk that carries voice, which is what a fax needs when a carrier will not
  negotiate T.38. Set this on a VoIP.ms deployment.

- The trunk is framed for the carrier, not for us: `from_domain` is the carrier's own host and `from_user`
  is left empty so the call's own number is the From user. A trunk that presents `subaccount@our.domain`
  is refused with `503` even though authentication succeeded.

- A number's `faxMode` decides how it answers: `voice`, `fax` (straight to the machine) or `auto`
  (ring the line, and treat an unanswered call as the fax it probably was).
- Inbound documents are written to the data volume by `ReceiveFax`, and the switch's own fax status event
  names the file and its page count once reception is complete. A sweep claims anything the events could
  not report, so a fax that arrived while the API was restarting is not lost.
- Outbound: a PDF, a scan or a typed page is rasterised to TIFF with ghostscript and transmitted with
  `SendFax`. The switch reports the result with `SendFAX` (one page went out) or a failing `FAXStatus`, and
  the row follows it; a transmission the switch abandons without any event is settled as failed by the
  sweep, so a page is never shown as "sending" after the call is gone.
- The end-to-end check is a page dialled through the carrier to the deployment's own DID and back:
  ![A page received over the VoIP.ms trunk](docs/proof/fax-received-from-voipms.png)

**Desk phones provision themselves at `telno.tel`.** Point DHCP Option 66 (or the phone's provisioning
URL) at `https://telno.tel` and a handset fetches `/<vendor>/<mac>.cfg` by MAC — Yealink, Grandstream and
Polycom are generated. The SIP account in the config registers as `sip:<extension>@telno.tel` on UDP 5060,
which is the listener the switch actually has. A MAC that is not in the inventory is 404, so the endpoint
cannot be used to enumerate extensions. Each fetch rotates the check-in token, so the file is the only
copy of it.

**Internal secure messaging** is the zero-cost channel: messages between people on this deployment are
sealed with AES-256-GCM before they are stored, delivered in the app, and carried by nobody else. There is
no carrier and no per-message fee — the alternative is a paid gateway that meters both ends of the same
message. Each participant sees only their own copy.

**Workflows and voice agents start from recipes.** Instead of typing a mini-language from memory, pick a
recipe (missed-call text-back, after-hours, escalation, appointment booking, support triage) and edit the
steps it gives you. Every field stays editable; what is created is an ordinary workflow or agent.
