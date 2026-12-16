# API reference

Base URL `/api`. All responses are JSON. Errors use one shape:

```json
{ "error": { "code": "bad_request", "message": "…", "details": {} } }
```

| Status | Meaning |
|---|---|
| 400 | validation failure (`reason` in `details` for numbers) |
| 401 | no valid session / key |
| 403 | role or key scope insufficient |
| 404 | not found (or hidden by privacy rules) |
| 409 | state conflict (already verified, wrong status) |
| 429 | rate limited |

## Authentication

Three ways in, all accepted by the same guard:

```http
Cookie: telno_session=<token>          # browser
Authorization: Bearer <token>          # scripts
x-api-key: tl_…                        # partners, scope-limited
```

API keys are limited to registry scopes: reads need `registry:read`, mutations need
`registry:write`.

---

## Public — no authentication

### `GET /public/domains`
The directory hostnames, their branding and canonical host.

```json
{ "canonical": "telno.directory",
  "domains": [{ "slug": "num.directory", "host": "num.directory", "label": "Num Directory",
                "tagline": "…", "accent": "#22d3ee", "scope": "world" }] }
```

### `GET /public/stats`
Registry counters plus the active verification channel.

### `GET /public/countries`
245 countries with ISO code, dial code and English name. Cached for a day.

### `GET /public/search?q=&country=&kind=&limit=&offset=`
`mode` is `number` when the query was digits, `text` when it went through FTS5.

```json
{ "results": [{ "id": "lst_…", "name": "Blue Harbor Coffee", "kind": "business",
                "category": "Cafe", "city": "San Francisco", "country": "US",
                "display": "+1 415 555 0117", "e164": "+14155550117",
                "verified": true, "trust": 78, "masked": false }],
  "total": 1, "mode": "text" }
```

`e164` is `null` and `masked` is `true` for unlisted numbers. Opted-out numbers never appear.

### `GET /public/lookup?number=`
Accepts any human format. Returns the normalized parse even when nothing is found.

```json
{ "found": true,
  "parsed": { "ok": true, "e164": "+442079460958", "country": "GB", "lineType": "fixed",
              "international": "+44 20 7946 0958", "valid": true },
  "entry": { "display": "+44 20 7946 0958", "e164": "+442079460958", "listings": [ … ] } }
```

### `GET /public/number/:e164`
Same entry shape, 404 when absent, private, or opted out.

### `POST /public/submissions`
Rate limited to 5 per hour per IP. Creates a pending listing and sends a code.

```json
{ "number": "+44 20 7946 0958", "name": "Southwark Cycle Works",
  "kind": "business", "category": "Repairs", "city": "London", "country": "GB",
  "website": "example.com", "email": "owner@example.com", "channel": "email",
  "domain": "telno.directory", "notes": "optional" }
```

```json
{ "id": "sub_…", "status": "awaiting_verification", "channel": "email",
  "target": "o•••@example.com", "expiresAt": "2026-10-25T21:40:00.000Z",
  "delivered": true, "message": "We sent a 6-digit code…" }
```

A matching existing listing returns `200` with `{ "status": "duplicate", "duplicate": true }`
instead of creating a second copy. `devCode` is included only when
`DEV_EXPOSE_VERIFICATION_CODES` is enabled (default outside production).

### `POST /public/submissions/:id/verify`
```json
{ "code": "123456" }
```
`200` with `status: verified`; `400` on a wrong code (attempt counter in the message); `409` when
expired, exhausted, or already verified.

### `GET /public/submissions/:id`
Status of a submission. Verification targets are masked.

### `POST /public/optout`
```json
{ "number": "+14155550123", "reason": "optional" }
```
Always `{ "ok": true }`, whether or not the number was listed.

---

## Auth

| Method | Path | Body | Notes |
|---|---|---|---|
| POST | `/auth/login` | `{ email, password }` | 10/min per IP, sets cookie, returns token + user |
| POST | `/auth/logout` | — | bumps the token version (all sessions invalid) |
| GET | `/auth/signout` | — | browser sign-out: drops the session and redirects through the edge's gates, ending at `https://telno.services/`. `?from=<console host>` starts the walk at a console that has no API of its own (the Voice Agent GUI) |
| GET | `/auth/me` | — | current user; an owner also gets `firstRun` (`pending`, `file`) — whether the password first boot generated is still on the volume |
| POST | `/auth/password` | `{ currentPassword, newPassword }` | invalidates old sessions, returns a new token, and removes the generated first-run password file |

---

## Registry (session or `x-api-key`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/numbers?q=&country=&status=&page=&limit=` | list with dedupe metadata |
| POST | `/numbers` | normalize + upsert; `deduplicated: true` when it existed |
| GET | `/numbers/:id` | number, listings, assigned extension, recent calls |
| PATCH | `/numbers/:id` | status, visibility, line type, carrier, region, trust |
| DELETE | `/numbers/:id` | remove the row and its listings (owner/operator) |
| GET | `/numbers/lookup/:value` | dry-run normalization for the UI |
| POST | `/numbers/:id/listings` | attach an entity (idempotent on name) |
| PATCH | `/listings/:id` | edit a listing |
| DELETE | `/listings/:id` | remove a listing |
| POST | `/numbers/:id/verify` | mark verified, +15 trust, publish listings |
| POST | `/numbers/merge` | `{ into, from, reason }` — collapse two rows |

```bash
curl -X POST http://localhost:8080/api/numbers \
  -H "x-api-key: tl_…" -H 'content-type: application/json' \
  -d '{"number":"+1 (415) 555-0177","name":"Harbor Coffee","kind":"business","city":"San Francisco"}'
```

The second identical call answers:

```json
{ "number": { "id": "num_…", "e164": "+14155550177", "display": "+1 415 555 0177" },
  "created": false, "deduplicated": true }
```

---

## Numbers from the carrier (session or key for reads; operator/owner for writes)

DIDs are bought at VoIP.ms and then recorded on the `numbers` row with the
account that holds the line, the rent it costs and the day it renews. The
provider is optional: with no credentials these routes answer
`409 not_configured` and the registry keeps working on operator-entered numbers.

| Method | Path | Purpose |
|---|---|---|
| GET | `/provider/voipms` | connection state, balance, held numbers, this month's rent |
| GET | `/provider/voipms/search?country=&region=&q=&type=&limit=` | available DIDs by area code (US state / CA province) |
| POST | `/provider/voipms/numbers` | `{ dids: [...], account?, monthlyCostCents?, routing?, pop?, billingType? }` — buy at the carrier, record here |
| DELETE | `/provider/voipms/numbers/:value` | cancel the DID at the carrier and retire the row |
| GET | `/provider/voipms/inventory` | carrier inventory vs. local rows (`unknownLocally`, `missingAtProvider`) |
| GET | `/provider/voipms/costs?period=&account=` | rent per account for a month |
| GET | `/provider/voipms/numbers/:value/charges` | that line's rent history |

```bash
curl -X POST http://localhost:8080/api/provider/voipms/numbers \
  -H "x-api-key: tl_…" -H 'content-type: application/json' \
  -d '{"dids":["+14155550123"],"account":"customer@example.com","monthlyCostCents":85}'
```

The reply names what was bought and what failed, per DID, so a batch never
half-applies silently:

```json
{ "ordered": [{ "e164": "+14155550123", "provider": "voipms", "monthlyCostCents": 85,
               "nextBillingAt": "2026-11-01T00:00:00.000Z" }],
  "failed": [], "period": "2026-10" }
```

Rent is recorded once per number per month in `number_charges`, at boot and on a
timer, so a restart cannot charge the same month twice. Releasing a DID voids
nothing already incurred and stops the months after it.

---

## Telephony (session or key for reads; operator/owner for writes)

| Method | Path | Purpose |
|---|---|---|
| GET | `/extensions` | endpoints with DID and state |
| POST | `/extensions` | create; returns the SIP secret once |
| PATCH | `/extensions/:id` | rename, voicemail, DND, forward, assign DID, rotate secret |
| DELETE | `/extensions/:id` | remove |
| POST | `/extensions/:id/rotate-secret` | new SIP password |
| GET/POST/PATCH/DELETE | `/trunks[/:id]` | carrier registrations (secrets never returned) |
| GET/POST/PATCH/DELETE | `/ivr[/:id]` | menus: `options: [{digit, target, label}]` |
| GET | `/calls?limit=&direction=&q=` | call history, formatted |
| GET | `/calls/stats` | 24h totals, dispositions, 7-day series |

---

## First run (session; operator/owner for writes)

A fresh container has an owner account and no line, so nothing can ring. These
the three routes the *Get started* screen uses; they create the same rows the
Extensions and Numbers screens do, by the same helper, and each write
regenerates the switch configuration.

| Method | Path | Purpose |
|---|---|---|
| GET | `/setup` | `needed` (no enabled line), `suggested` extension and name, the three `steps`, switch state, whether the softphone can register, whether VoIP.ms is configured |
| POST | `/setup/line` | `{ displayName?, extension?, number? }`; creates the line, records and attaches an optional DID, returns the SIP `secret` once |
| POST | `/setup/number` | `{ extension, number }`; records the DID in the registry and routes it to that line |

An install that was never given `ADMIN_PASSWORD` has its generated owner
password on the data volume in `first-run-password.txt`, mode 0600, with the
path printed at boot instead of the secret. `POST /auth/password` deletes that
file, because setting your own password retires the generated one — which is
what the console's **Account** screen does, and it reports
`firstRunCredentialRemoved: true` when the file went away.

`needed: false` on a populated switch is normal — the routes are not restricted
to a first line, so the same screen works for a second one. A customer account
never reaches them: `/api/setup` is staff-only.

---

## Workspace (session or key for reads; operator/owner for writes)

Every write is audited, every number reference is the canonical `numbers` row, and
nothing is claimed as delivered that a provider has not confirmed.

A device row carries its own credential. Provisioning returns the `dv_…` token
once (only its hash is stored); the device posts it to `/devices/heartbeat` every
`DEVICE_CHECKIN_SEC` (default 300). A live device that stays quiet for longer than
`DEVICE_STALE_AFTER_SEC` (default 900) is reported as `silent`, and the estate
counts it as needing attention. Neither status nor last-seen can be set by hand
for a live device — only a real check-in moves them.

| Method | Path | Purpose |
|---|---|---|
| GET/POST | `/voice/agents` | personas: voice, language, greeting, script, optional DID |
| GET | `/voice/workflows` | the workflows the Voice Agent GUI holds right now: id, name, status, run count |
| PATCH/DELETE | `/voice/agents/:id` | edit the script or voice, `draft → active → paused`, `recordInbound`/`recordOutbound`; delete |
| GET/POST | `/workflows` | triggered automations; steps validated against the known set |
| PATCH/DELETE | `/workflows/:id` | activate, pause, rename, replace steps |
| POST | `/workflows/:id/run` | record a run; a draft or unknown step returns `ok: false` |
| GET | `/voicemails` | recordings with transcript and `audioUrl`; `?unread=1` |
| PATCH/DELETE | `/voicemails/:id` | mark heard/unheard, urgent; delete |
| GET/PUT | `/voicemails/:id/audio` | stream (Range-aware) or upload the recording as a raw body |
| GET/POST | `/faxes` | inbound and outbound faxes; `body` is a plain-text page; `?direction=` |
| PATCH | `/faxes/:id` | `queued → sending → sent|failed` (`received` for inbound) |
| POST | `/faxes/:id/send` | **transmit it**: the switch dials the trunk and runs `SendFax` (res_fax; T.38 when the carrier negotiates it, G.711 passthrough when it does not). No carrier fax API and no per-page fee. A PDF or image is rasterised to TIFF with ghostscript (a typed body is typeset first); a refusal is written to the row's `error` |
| GET | `/fax/engine` | what this install can actually do: `modules.resFax`, `modules.spandsp`, `ghostscript`, `transport`, `stationId`, and a sentence saying what is missing |
| GET/PUT/DELETE | `/faxes/:id/attachment` | download, upload (PDF/PNG/JPEG/TIFF) or clear the document |
| POST | `/faxline/outbound` | the Faxline workspace's outbox, authenticated with `x-faxline-token` instead of a session: creates the row here, saves an optional base64 document, and transmits it with res_fax — so a fax composed in the workspace takes the same path as one composed in the console and appears in both histories. A refusal leaves the row `queued` with the reason in `error`, exactly as **Send now** does. `ref` is the workspace's own id for the fax: posting it again answers `200` with the row the first attempt made (`existing: true`) instead of dialling a second time |
| GET | `/faxline/outbound/:id` | the same token: the workspace follows the switch's own result (`queued`/`sending`/`delivered`/`failed`) instead of settling the transmission itself |
| — | inbound fax | a number set to `faxMode: "fax"` answers as a machine; `"auto"` rings the line first and treats an unanswered call as a fax. `ReceiveFax` writes to the data volume, the switch's fax status event names the file and the page count, and a sweep claims any document an event could not report — including one that arrived while the API was down |
| GET | `/messages?channel=` | SMS/MMS/web threads — carrier messages, which are metered |
| GET/POST | `/secure-messages` | **internal** messages between people on this platform: no carrier, no per-message cost, body sealed with AES-256-GCM before it is stored. `GET /secure-messages/recipients` lists who is addressable; `POST /secure-messages/:id/read` marks one read. Each end sees only its own copy |
| GET | `/presets` | the recipes the console offers: `stepTypes`, `triggers`, `workflows` (complete step lists), `agents` (working personas), `voices`, `languages` |
| POST/PATCH | `/messages[/:id]` | queue outbound (stays `queued` without a provider); requeue a failure |
| GET/POST/PATCH | `/billing/invoices[/:id]` | amounts in integer minor units; totals per currency, never summed across; an invoice carries `payUrl` while it is open and Stripe is configured, plus `lastProvider` and `lastSendError` for its last email attempt |
| GET | `/billing/invoices/:id` | one invoice with its `items` — the lines its amount is the sum of — plus `coveredCents`, the part a card subscription already collected. A line's `settledBy` is `invoice` (payable here) or `subscription` (shown, not charged) |
| POST | `/billing/invoices` | accepts `items: [{ description, kind?, quantity?, unitAmountCents?, amountCents? }]` (the total becomes their sum), `account` (email, links the bill to a customer) and `rentPeriod: "YYYY-MM"` / `includeRent: true` to pull that month's number rent onto a new invoice — and with it the account's plan fee, so one month is one bill |
| POST | `/billing/invoices/:id/items` | add a line; the invoice total is recalculated |
| PATCH/DELETE | `/billing/invoice-items/:id` | edit or remove a line; removing a rent line returns that month to the ledger as unbilled |
| POST | `/billing/invoices/:id/rent` | pull the account's unbilled number rent for `{ period }` onto this invoice; idempotent, so a second press bills nothing |
| GET | `/billing/rent?period=` | the month's `label`, whether invoicing is `enabled`, the `uninvoiced` charges and the invoices that already carry that month |
| POST | `/billing/rent/run` | bill the month for `{ period?, account? }`: one invoice per subscriber carrying the plan fee and every number's rent. Returns `planLines`, `billedLines`, `billedCents` and the invoices it touched (`created` marks a new one). A plan a card subscription already collected is a `settledBy: "subscription"` line, so only the rent is due |
| — | invoice lifecycle | voiding an invoice releases its rent lines back to `pending`, keeping the void bill as the record of what it said |
| POST | `/billing/invoices/:id/resend` | send the invoice (HTML + text) to its billing email; records `lastSentAt` and the provider that carried it, or `lastSendError` when the attempt failed |
| PATCH | `/billing/invoices/:id` | any field, plus `remindersPaused: true\|false` to stop or resume automatic reminders |
| GET | `/billing/invoices/:id/reminders` | the reminder ledger: each rung, its status (`sent`, `failed`, `skipped`, `sending`), recipient, time, `provider` and `error` |
| POST | `/billing/invoices/:id/reminder` | send one now, past the sweep gap; `action` is `sent`, `failed` or `skipped` with a `reason` (`paused`, `paid`, …) |
| POST | `/billing/reminders/run` | run the sweep immediately; returns `checked`, `sent`, `failed`, `markedOverdue`, per-invoice `items` and the `escalation` pass (`suspended`, `reinstated`) |
| POST | `/softphone/scif` | `{ extension, scif?, callerIdMode?, callerIdNumber?, voiceMask?, maskText? }`; ownership is the same check a session uses. `callerIdMode` is `own`, `anonymous` or `custom` (which needs a number), `voiceMask` is `off`, `low`, `high` or `robot`. Saves the line, regenerates and reloads the switch config, and returns the resulting policy |
| POST | `/billing/payments/test` | prove the Stripe credentials against Stripe: `ok`, `mode`, `summary` and `checks[]` (`enabled`, `key`, `api`, `checkout`, `webhook-secret`, `webhook-rejections`, `webhook-endpoint`, `webhook-subscriptions`, `webhook-ledger`, `public-url`), each `pass`, `warn` or `fail` with the fix in `detail`. A probe that cannot reach Stripe says so instead of blaming the key |
| GET | `/billing/payments/webhook` | the endpoint's event list on its own, so the Billing screen can show a gap before anyone presses a button. One Stripe read, no Checkout probe. `webhook.state` is `ok`, `all_events`, `missing`, `not_registered`, `disabled`, `unreadable`, `unreachable` or `unconfigured`, with `missing[]`, `missingPayments[]`, `missingLedger[]`, `missingSubscriptions[]`, `events`, `repairable` and a `detail` naming the fix. `secretState` is `ok`, `missing`, `malformed`, `unusable` or `rejected` with `secretDetail`; `rejected` means calls from Stripe failed verification after the stored secret was written, which is the only evidence a secret rotated in the dashboard leaves. `rejections` carries `count`, `lastAt`, `lastError` and the `since` the count is measured from |
| POST | `/billing/payments/webhook/repair` | operator | add the events this platform needs to the endpoint Stripe has for it, keeping every event already registered; `changed`, `added[]`, `before`, `after`, `reason` (`nothing_missing`, `all_events`). 400 when no endpoint points at this host |
| GET | `/billing/accounts?state=` | dunning state per billing email: `state` (`current`, `final-notice`, `suspended`), `finalNoticeAt`, `suspendOn`, `suspendedAt`, balance, extensions off and logins blocked |
| GET | `/billing/accounts/:id` | one account and the invoices billed to its email |
| POST | `/billing/accounts/:id/reinstate` | restore service: re-enables the extensions billing switched off and unblocks logins; `{force:true}` overrides a remaining balance |
| — | `402 payment_required` | a suspended customer's correct sign-in, and every authenticated call with its session |
| GET | `/public/pay/invoice/:id?t=` | signed link from a notice: creates a Stripe Checkout Session and 303s to it; a forged token is 403, an unconfigured Stripe is an HTML page, not a crash |
| GET | `/public/pay/account/:id?t=` | the same for a billing account, with one line per unpaid invoice and one charge for the whole balance |
| GET | `/public/pay/return?status=paid\|canceled` | the page Stripe sends the customer back to; no console, no scripts |
| POST | `/public/stripe/webhook` | Stripe's callback, signature-verified: marks the named invoices paid (receipt in `paymentRef`), records `invoice.paid` for a plan against the customer's ledger (reference is Stripe's own `in_…` id, so a retry or the other flavour of the same event adds nothing), reinstates a suspended account, and is idempotent on replay |
| GET/POST/PATCH/DELETE | `/estate/sites[/:id]` | sites with counts derived from their devices, status and last contact |
| GET/POST | `/estate/devices` | real inventory rows: handset, gateway, ata, conference, door; `?site=&kind=&status=` |
| PATCH/DELETE | `/estate/devices/:id` | re-site, re-extension, change status or firmware, remove; MACs are unique |
| POST | `/estate/devices/:id/token` | issue a new check-in token; the previous one stops working |
| GET | `/estate/devices/:id/provisioning` | `?format=yealink|grandstream|polycom`: config with the SIP account, the check-in token and the switch's real transport |
| GET | `/provision` | **public**, at the root: how to point Option 66 at this platform |
| GET | `/provision/:vendor/:file` | **public**, by MAC: `yealink/<mac>.cfg`, `grandstream/<mac>.xml`, `polycom/<mac>.cfg`. Registers as `sip:<extension>@telno.tel` on UDP 5060. A MAC that is not in the inventory is 404, so this cannot enumerate extensions |
| GET/PUT | `/calls/:id/audio` | stream or attach the recording for a call leg |
| POST | `/devices/heartbeat` | **device token only** (`x-device-token`): stamp `last_seen_at`, report status, ip, firmware |
| DELETE | `/devices/heartbeat` | the device retires its own token and goes offline |
| GET | `/health/summary` | runtime, switch, delivery channels and current probe per target |
| GET | `/health/checks` | append-only probe history |
| POST | `/health/checks/run` | probe database, API, switch, delivery, directory hosts now |
| GET/POST/PATCH/DELETE | `/operations/tasks[/:id]` | `open → in_progress → done`, plus `blocked` |

---

## Softphone

SIP and media never pass through this API: the browser registers over secure WebSocket to
chan_pjsip and negotiates DTLS-SRTP directly with the switch. These endpoints hand out the session,
the ICE servers and the operator presence channel.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/softphone/status` | session | WSS URL, TLS fingerprint, ICE, video flag, operators online, and where an unanswered call parks (`push.parking`) |
| POST | `/softphone/session` | session | mint a single-use ticket + SIP credentials + ICE servers; a line with a voice gate also needs `voiceTicket` |
| GET | `/softphone/push?extension=` | session | push provider state (`enabled`, `configured`, `problem`, `environment`) and this account's registered devices |
| POST | `/softphone/push/register` | session | `{ extension, token, platform?, bundleId?, environment?, deviceName?, appVersion? }`; a token already owned elsewhere moves to this line, and the switch config is regenerated because the line now parks |
| POST | `/softphone/push/remove` | session | forget a phone by `{ token }` |
| POST | `/softphone/push/ring` | session | send a VoIP push now (the app's *Test ring*); `400` with the reason when `APNS_ENABLED` is off |
| GET | `/voice/status?extension=` | session | voiceprint state, the gate, the recording limits and recent attempts — never the vector |
| POST | `/voice/enroll` | session | `{ extension, phrase?, samples: [base64 WAV, …] }`; two to five takes, refused if they do not sound like each other |
| POST | `/voice/verify` | session | `{ extension, audio, heard? }` → `{ ok, score, threshold, phraseMatch, margin, ticket? }`; a pass issues a single-use ticket for `voiceTicket` |
| POST | `/voice/require` | session | `{ extension, enabled }`; turning it on needs an enrolled print, or the line would lock its owner out |
| DELETE | `/voice?extension=` | session | forget the print and stop requiring it |
| POST | `/voice/call-consent` | session | `{ extension, callId, audio }`; records the caller's spoken consent on an active call, transcribes and checks it; returns a consent id |
| POST | `/voice/call-consent/:id/sample` | session | `{ audio }`; stores a 3–30 s caller voice sample after that call's consent is confirmed |
| POST | `/voice/call-consent/:id/convert` | session | `{ audio }`; converts a clip into the consented caller voice (8 kHz WAV) |
| POST | `/voice/call-consent/:id/stream-ticket` | session | returns a single-use, 30-second ticket for the live voice stream; requires an active connected call, saved sample, local Chatterbox, and no SCIF |
| GET (WS) | `/voice/call-consent/stream?ticket=` | stream ticket | browser 16 kHz PCM frames in, converted 16 kHz PCM frames out; closes on withdraw, hold or call end |
| POST | `/voice/call-consent/:id/withdraw` | session | stop any live stream and delete the consent audio and sample immediately |
| DELETE | `/voice/call-consent/:id` | session | stop any live stream and delete the consent audio and sample immediately |
| GET | `/softphone/ws?ticket=` | session + ticket | presence and call intents over WebSocket |
| GET | `/voice-clones` | session | `{ configured, provider, items }`; each clone carries its consent summary |
| POST | `/voice-clones` | session | `{ name, base64, mime?, consent: { confirmed: true, speaker: "self"\|"other", statement }, consentAudio? }`; `consentAudio` (base64 audio) is required when the speaker is `other`. With an Echo export (`export`), the embedded `consent` recording is used when `consentAudio` is absent |
| DELETE | `/voice-clones/:id` | session | remove the clone and its stored local sample |
| GET | `/voice-clones/echo` | session | `{ configured, items }`; voices in the connected Echo library (`ECHO_URL`, with `Authorization: Bearer $ECHO_API_KEY` when set), each marked with `importedCloneId` when already imported and `hasConsentAudio` when Echo has a saved consent recording |
| POST | `/voice-clones/echo/import` | session | `{ voiceId, name?, consentAudio? }`; copy one Echo voice and its reference clip into a Telno clone. `consentAudio` (base64 audio) is required when the Echo voice is marked `permission` (someone else's voice) unless `consentAudio` was supplied or Echo has a saved consent recording, which Telno fetches and stores |

`POST /softphone/session` takes `{ "extension": "101" }` and returns:

```json
{
  "ticket": "sf_…",
  "expiresIn": 120,
  "wssUrl": "wss://pbx.example.com:8089/ws",
  "sip": {
    "uri": "sip:webrtc-101@pbx.example.com",
    "authUser": "webrtc-101",
    "extensionUser": "101",
    "password": "…"
  },
  "iceServers": [{ "urls": "stun:stun.l.google.com:19302" }],
  "media": { "audio": true, "video": true, "encryption": "dtls-srtp" },
  "recording": { "inbound": true, "outbound": false, "agent": "Reception", "source": "voice-agent" }
}
```

`sip.uri` and `sip.authUser` are the **WebRTC endpoint** identity, `webrtc-<ext>`, not the bare
extension: chan_pjsip resolves a registration by the user part of the request, so registering as
`101` would match the desk-phone endpoint and the call would lose DTLS-SRTP. `extensionUser` is the
extension as operators know it (dialing, voicemail, presence).

A line whose `voice_auth` is on **and** which has an enrolled print answers `403 voice_required`
until the body carries a `voiceTicket` from `POST /voice/verify`. It is single use and tied to that
account and line, so a captured response cannot mint a second session.

The ticket is single-use, expires after `SOFTPHONE_TICKET_TTL` seconds and is only accepted from a
same-origin upgrade. When `TURN_URLS` and `TURN_SECRET` are set, `iceServers` also carries a TURN
entry whose username is `<expiry>:<account>:<extension>` and whose credential is an HMAC of it — no
static relay password ever reaches the browser.

### WebSocket protocol

Server → client:

| Type | Meaning |
|---|---|
| `ready` | session accepted, includes the extension and its recording policy |
| `presence` | every operator online with their extension, state and peer |
| `line` | an extension is ringing / answered / ended, from Asterisk `Dial` events |
| `dial` | another operator dialed a number |
| `pong` | heartbeat reply |

Client → server: `state` (`idle`, `ringing`, `dialing`, `incall`, `away` + `peer`), `dial`, `dtmf`,
`bye`, `ping`. Close codes are `4401` (bad or replayed ticket) and `4403` (cross-origin).

## Connected systems

The external consoles this platform fronts — the Voice Agent GUI (`https://agent.telno.services`,
the workflow builder behind the voice agents and interview agents) and Telno terminals
(`https://estate.telno.services`, the desk-phone and adapter board).
Each row is a host plus a landing path and a module catalog, with a live probe. A console earns
a row only if it is a separate product with its own admin surface; a module this platform
serves itself (SCIF, interviews, operations, voice agents, workflows, fax, health) is a page,
not a link, and FreePBX/AvantFAX are not listed because this platform is their replacement.
System Control's row was retired with its host; SCIF's row was retired because the secure line
is `/softphone?scif=1` on this platform, signed in with the same Telno account. A probe that
answers with a sign-in redirect reports `auth` rather than `up`; that is health, not failure,
and the screen shows it green as **Behind SSO**.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/systems?probe=1&refresh=1` | session or key | systems, module catalog and probe state; probes cached 60 s |
| POST | `/systems` | operator | register a system (`name`, `url`, `description`, `group`, `sortOrder`) |
| PATCH | `/systems/:id` | operator | rename, re-point, regroup or disable |
| DELETE | `/systems/:id` | operator | remove from the front door (nothing is deleted at the far end) |

Boot inserts any default that is missing and deletes nothing; `npm run systems:retire` is the
one-time step that removes the untouched retired defaults, and `DELETE /systems/:id` from the screen
does the same for one row. A row with an edit is never removed by either.

Probes are `GET`, do not follow redirects, time out after 4 s and refuse private or loopback hosts.
A console that answers with a sign-in redirect — `302` to Authentik, `307` to `/login` — is reported
as `auth`, not as down; only a transport failure or a `5xx` counts as `down`. The summary object
always carries `total`, `up`, `auth` and `down`.

## Interviews

Graded mock interviews, absorbed from the Capstone dashboard. One row per graded call: track,
prospect, phone, score, verdict, per-dimension evidence, strengths, improvements and transcript.

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/interviews?track=&verdict=&q=` | session or key | reports plus `summary` (total, deleted, hireReady, median, tracks, lastGradedAt) and `ingestConfigured` |
| DELETE | `/interviews/:id` | operator | soft delete — the row is kept and restorable |
| POST | `/interviews/:id/restore` | operator | clear the soft delete |
| POST | `/public/interviews/reports` | `x-interview-key` or staff session | the Interview Grader's ingest: one report, `201` for a new row and `200` when `runId` replaces its own |

The ingest body is the grader's own shape — `track`, `prospect`, `phone`, `score`, `verdict`,
`summary`, `strengths[]`, `improvements[]` (or `concerns[]`), `dimensions[{name, score, evidence}]`,
`transcript`, `runId`, `gradedAt`. Verdicts are normalised to `strong_hire`, `hire`, `maybe`,
`no_hire` or `unknown`. The key comes from `INTERVIEW_INGEST_KEY`; with it unset the endpoint
answers `503` rather than accepting anonymous writes of a candidate's transcript. A report with
neither `prospect` nor `runId` is refused with `422 blank_report` — an empty body is not a graded
interview, and writing one would leave a row nobody can attribute or re-grade.

## System

| Method | Path | Auth | Purpose |
|---|---|---|---|
| GET | `/healthz` | none | liveness (also at `/healthz`) |
| GET | `/system/status` | session | telephony + registry + counts + channels + `payments` (enabled, configured, mode, `webhookUrl` — no key) |
| POST | `/system/apply` | operator | regenerate configs, reload Asterisk — for scripts; the console applies any change automatically instead |
| GET | `/system/config-preview?file=` | session | generated `.conf` content |
| GET | `/system/domains` | session | directory hostnames |
| PATCH | `/system/domains/:slug` | owner | label, tagline, accent, scope, enabled |
| GET | `/system/keys` | session | key metadata (never the secret) |
| POST | `/system/keys` | owner | create; returns the secret once |
| DELETE | `/system/keys/:id` | owner | revoke |
| GET | `/system/vault` | owner | stored credential names, hints and dates — never values |
| PUT | `/system/vault/:name` | owner | `{ value }`; encrypted at rest, returns the hint only |
| DELETE | `/system/vault/:name` | owner | forget a credential |
| POST | `/system/email/test` | owner | `{ to? }`; sends through the stored mail key |
| GET | `/system/events?limit=` | session | audit trail |

### Credential vault

The vault holds outbound provider keys, so a key can be added or rotated from the
console without a rebuild. `:name` is upper case (`RESEND_API_KEY`, `EMAIL_FROM`).
The value is AES-256-GCM ciphertext under a key derived from `SESSION_SECRET`;
no endpoint returns it, and the audit trail records the name and the last four
characters only. Rotating `SESSION_SECRET` makes stored values unreadable and they
must be entered again.

```bash
curl -X PUT http://localhost:8080/api/system/vault/RESEND_API_KEY -b cookie.txt \
  -H 'content-type: application/json' -d '{"value":"re_…"}'
# { "secret": { "name": "RESEND_API_KEY", "hint": "••••a1b2", … },
#   "channels": { "email": { "provider": "resend", "configured": true, "source": "vault" } } }

curl -X POST http://localhost:8080/api/system/email/test -b cookie.txt \
  -H 'content-type: application/json' -d '{}'
# { "sent": true, "provider": "resend", "to": "owner@example.com" }
```

A stored `RESEND_API_KEY` wins the email path immediately — invoice resends,
directory verification codes and the test message all use it, while `RESEND_API_KEY`
in the environment still works for a compose-driven deployment.
| GET | `/submissions?status=` | session | moderation queue with counts |
| POST | `/submissions/:id/approve` | operator | publish a verified submission |
| POST | `/submissions/:id/reject` | operator | reject with a note |
| GET | `/optouts` | session | suppression list |
| DELETE | `/optouts/:e164` | operator | reverse an opt-out |

## Marketing

Campaigns over the voice agents: a list, a script and a goal, with every answered
call graded against that goal and a report that can be emailed as a PDF.
Writes need `owner` or `operator`.

| Method | Path | Notes |
|---|---|---|
| GET | `/marketing/overview` | campaigns, templates, agents, dialer extensions, AI status |
| GET | `/marketing/campaigns` | campaigns with their contact counts |
| POST | `/marketing/campaigns` | `{ name, template?, goal?, script?, agentId?, dialerExtension? }` |
| GET | `/marketing/campaigns/:id` | campaign, contacts, reports and totals |
| PATCH | `/marketing/campaigns/:id` | name, goal, script, status, limits, threshold, agent, dialer |
| DELETE | `/marketing/campaigns/:id` | removes the campaign and its contacts |
| POST | `/marketing/campaigns/:id/contacts` | `{ text }`; returns `{ added, duplicates, optedOut, invalid }` |
| DELETE | `/marketing/contacts/:id` | remove one contact |
| POST | `/marketing/campaigns/:id/run` | `{ limit }`; claims the next batch exclusively |
| POST | `/marketing/contacts/:id/outcome` | `{ outcome, transcript?, durationSec? }`; records and grades |
| POST | `/marketing/campaigns/:id/grade` | re-grade every answered call |
| POST | `/marketing/campaigns/:id/report` | `{ email? }`; builds the PDF and emails it when an address is given |
| GET | `/marketing/reports/:id/download` | the PDF, rebuilt from the stored totals |
| POST | `/marketing/suggest` | `{ goal, script? }`; a rewrite plus coaching notes, or `ai_not_configured` |

Outcomes are a closed set: `interested`, `callback`, `not-interested`,
`wrong-number`, `do-not-call`, `voicemail`, `no-answer`, `busy`, `failed`.
`do-not-call` also writes the number to `/optouts`, so no campaign can dial it
again.

```bash
# Claim two contacts, then record one of them
curl -X POST http://localhost:8080/api/marketing/campaigns/cmp_…/run -b cookie.txt \
  -H 'content-type: application/json' -d '{"limit":2}'

curl -X POST http://localhost:8080/api/marketing/contacts/cc_…/outcome -b cookie.txt \
  -H 'content-type: application/json' \
  -d '{"outcome":"interested","durationSec":190,"transcript":"Customer: send the quote, book Thursday."}'
# { "contact": { "status": "completed", "grade": 91, "reasons": [...] }, "campaign": { … } }
```

## Plans, subscriptions and the portal

Plans and features are rows: the admin edits them and the public page at
`/subscribe` reads the same rows.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/public/plans` | none | sellable plans with their features |
| POST | `/public/subscribe` | none | `{ plan, name, email, password, origin? }`; creates the customer account and returns a Stripe checkout URL |
| GET | `/public/subscribe/status?email=` | none | whether the webhook has landed yet |
| GET | `/portal/status` | session | entitlement, subscription and plans for the signed-in account |
| GET | `/me/profile` | customer | their confirmed details, the directory answer and each number with its `visibility` and whether it is `listed` |
| POST | `/me/profile` | customer | `{ name, company?, address?, city?, country?, website?, kind?, directoryOptIn }`; `directoryOptIn` is required. Opting in publishes their numbers and writes the listing; opting out hides the numbers and removes only listings carrying their own email. `profile.confirmedAt` is what the portal uses to show the step once |
| GET | `/me/calls` | customer | calls that touched their own numbers and lines, with `audioUrl` when a recording was kept |
| GET | `/me/messages` | customer | texts to and from their numbers |
| GET | `/me/voicemail` | customer | voicemail on their extensions and numbers, with transcript and `audioUrl` |
| GET | `/me/fax` | customer | faxes sent to and from their numbers; `attachmentUrl` opens the pages |
| POST | `/me/fax` | customer | `{ to, subject?, body?, pages?, queue? }`; sends at once unless `queue` is set, in which case the fax waits for an attachment at `PUT /me/fax/:id/attachment` and is transmitted by `POST /me/fax/:id/send` |
| GET | `/me/agents` | customer | voice agents answering their numbers |
| PATCH | `/me/agents/:id` | customer | `{ greeting?, status? }`; `status` is `active` or `paused`. The prompt, model and number stay staff-only |
| GET | `/plans` | operator | plans, feature catalog, subscriptions, mirror status |
| POST | `/plans` | operator | create; `features` is a list of feature keys |
| PATCH | `/plans/:id` | operator | price, interval, seats, included minutes, features, on sale |
| DELETE | `/plans/:id` | operator | retire; live subscriptions keep it |
| POST | `/plans/:id/sync` | operator | push the plan to the subscriber system of record |
| GET | `/features` | operator | the catalog |
| POST | `/features` | operator | `{ key, label, description?, category?, addon? }` |
| PATCH | `/features/:key` | operator | label, description, category, add-on, active |
| DELETE | `/features/:key` | operator | remove it from every plan |
| GET | `/subscriptions` | operator | every subscription with its account |
| POST | `/subscriptions` | operator | put an existing customer account on a plan |
| PATCH | `/subscriptions/:id` | operator | `{ status?, planId? }`; an override, Stripe untouched |
| GET | `/customers` | operator | customer accounts and their subscription |
| POST | `/customers` | operator | `{ email, name, password, planId?, status? }`; onboard by hand |

A **customer** account needs a live subscription; without one every console route
answers `402 payment_required`. A **staff** account is never gated. The gate lives
in `entitlementFor`, so the login check, the console and the portal cannot
disagree.

Stripe drives the lifecycle through the same webhook as invoices:
`checkout.session.completed` with `mode=subscription` activates,
`customer.subscription.updated` / `deleted` move status and period end, and
`invoice.payment_failed` marks the subscription past due.

## Customers (staff only)

The operator's customer panel. A **customer** session is refused here with `403
forbidden`: their own surface is `/me`. Reads need the `registry:read` scope,
writes `registry:write`, and both need operator or owner.

Nothing in this section is a second copy of the billing data: the plan is the
subscription that was sold, the balance is the sum of unpaid invoices, the lines
are the numbers, and the calls are the switch's own records. The only rows the
CRM owns are tickets, ticket notes, customer notes and payments.

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/crm/overview` | staff | customers, MRR, outstanding and past due, collected this month, ticket pressure |
| GET | `/crm/meta` | staff | categories, priorities, states, payment methods, plans, assignees |
| GET | `/crm/customers?q=&state=&plan=&sort=&limit=&offset=` | staff | the directory; `state` is `active`, `past_due`, `suspended`, `tickets`, `unverified` or `no_plan`; `sort` is `attention`, `recent`, `balance`, `tickets` or `name` |
| GET | `/crm/customers/:id` | staff | the 360 view: profile, plan and entitlement, lines, invoices with their items, payments, calls, tickets, notes and one merged activity timeline |
| PATCH | `/crm/customers/:id` | operator | contact details only — `name`, `company`, `phone`, `address`, `city`, `country`, `website`. The email is the account identity, so it is not editable here |
| POST | `/crm/customers/:id/notes` | operator | `{ body }`; a private note about the customer |
| POST | `/crm/customers/:id/payments` | operator | `{ amountCents, invoiceId?, method, reference?, note?, receivedAt? }`; a negative amount is a refund, and a payment covering an open invoice settles it with the payment as the receipt |
| POST | `/crm/customers/:id/payments/sync` | operator | ask Stripe for the plan's paid invoices and record the ones missing from the ledger; returns `scanned`, `recorded`, `skipped[]` and the rows added. Idempotent, so pressing it twice adds nothing |
| GET | `/crm/tickets?state=&priority=&category=&assignee=&q=&account=&limit=&offset=` | staff | the queue plus its counts; `state=open` means open **or** pending |
| GET | `/crm/tickets/:id` | staff | the ticket with its conversation, oldest first |
| POST | `/crm/tickets` | operator | `{ subject, description?, accountId?, category?, priority?, assignee?, numberId?, dueAt? }` |
| PATCH | `/crm/tickets/:id` | operator | `state`, `priority`, `category`, `assignee`, `dueAt`, `numberId`, `subject`; every change writes a system note |
| POST | `/crm/tickets/:id/notes` | operator | `{ body, kind }`; `note` counts as the first response, `internal` does not |

**Money is a row.** `payments` records what was collected, how and when. Stripe's
webhook writes one when it settles an invoice, and bills already marked paid before
the table existed are backfilled once at boot. A partial unique index on
`(invoice_id)` for `stripe` rows makes both idempotent, so two webhook deliveries
cannot pay one bill twice.

## AI

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/system/ai/test` | operator | a real completion through the gateway; returns model, latency and reply |

The key is `LLM_API_KEY` in the vault (or the environment), the gateway is
`LLM_BASE_URL` and the model `LLM_MODEL`. Without a key every AI surface degrades
visibly: campaign grading uses the rule grader and suggestions say so.

## Brand (white-label)

| Method | Path | Auth | Notes |
|---|---|---|---|
| GET | `/public/brand` | none | product name, vendor, tagline, description, accent, logo, support/sales, directory host, footer |
| GET | `/system/brand` | operator | the stored brand plus the public shape |
| PUT | `/system/brand` | owner | any of the fields above; the accent must be a six-digit hex and the logo an http(s) URL |

The site at `/` and `/welcome`, the console header, the login screen, the signup page and the document
title all render from this record. An edit is live on the next page load — there is no build step and
no cache to clear.

```bash
curl -X PUT http://localhost:8080/api/system/brand -b cookie.txt \
  -H 'content-type: application/json' \
  -d '{"name":"Northwind Voice","vendor":"Northwind Ltd","accent":"#12a594"}'

curl -s http://localhost:8080/api/public/brand
# { "brand": { "name": "Northwind Voice", "vendor": "Northwind Ltd", "accent": "#12a594", … } }
```
