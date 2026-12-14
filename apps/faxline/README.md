# Telno Faxline

[![CI](https://github.com/innotelinc/telno-faxline/actions/workflows/ci.yml/badge.svg)](https://github.com/innotelinc/telno-faxline/actions/workflows/ci.yml)

An all-in-one fax platform: compose, transmit, receive, and audit faxes from one
interface — with a server-rendered document engine, live status streaming, an
API, and pluggable provider adapters.

Telno Faxline runs on **Node.js 22.5+ with zero npm dependencies**. Persistence
uses the built-in `node:sqlite` module, so `npm start` is the whole install step.

```bash
npm start          # http://127.0.0.1:4321
npm run dev        # same, with --watch
npm run check      # syntax-check the server modules
```

The first boot seeds a 30-day demo workspace (numbers, contacts, 49 faxes,
activity log) so every screen is populated immediately.

## Tests

```bash
npm test
```

The suite boots a real server on an ephemeral port with its working directory
pointed at a throwaway folder, so it exercises a fresh SQLite database without
touching `data/`. It then drives the HTTP API end to end: bootstrap and stats,
fax creation, validation, page rendering and PDF export, document upload and
attachment, contacts, number provisioning, API keys and scopes, settings
validation, signed provider webhooks, and the development-only simulator
(forced failures, inbound simulation, demo reset; enabled by FAXLINE_DEV_TOOLS). No fixtures, credentials, or network access are
needed; CI runs it on every push and pull request alongside the syntax checks.

## Screenshots

![Overview dashboard with delivery KPIs, volume chart and recent faxes](docs/screenshots/overview.png)

![Compose screen with cover-page preview, attachments and cost estimate](docs/screenshots/send.png)

## What it does

| Area | Capabilities |
| --- | --- |
| Compose | Cover page + attachments, drag-free uploads (PDF/JPG/PNG), reorder, live page preview, page count and cost estimate, quality tiers (standard/fine/ultra), scheduling, retry budget, tags, priority |
| Outbox | Status state machine (`queued → sending → delivered/failed/cancelled`), live updates over SSE, timeline, retry, cancel, download PDF, star, delete |
| Inbox | Received faxes with unread tracking, page previews, PDF download, forwarding notes |
| Directory | Contacts with groups/favourites and fax autocomplete; DID management with capabilities, regions, inbound volume, default-number selection |
| Analytics | Volume series, success rate, pages, spend, top destinations, busiest hours, 7/30/90-day windows |
| Developer | API keys (hashed at rest), REST reference with copyable cURL, signed outgoing webhooks with a delivery log, inbound provider callback endpoint, development-only simulator controls |
| Settings | Workspace identity, cover-page designer with live preview, retention, notification preferences, theme and density |

Cross-cutting: command palette (`⌘K` / `Ctrl K`), keyboard shortcuts (`g` then
`o`/`i`/`s`/`c`, `/` to search, `?` for help), toasts, accessible focus states,
`prefers-reduced-motion` support, and a responsive shell down to mobile.

## Architecture

```
server.js              HTTP server: static SPA, security headers, API delegation
server/api.js          Route table, validation, public API v1, provider callbacks
server/engine.js       Fax state machine, scheduling, retries, inbound simulation
server/store.js        SQLite schema, repositories, analytics, demo seed
server/render.js       One page model → SVG preview + dependency-free PDF writer
server/providers.js    Adapter registry (Telno switch / Telnyx / custom HTTP; simulator only under FAXLINE_DEV_TOOLS)
server/webhooks.js     HMAC-signed outgoing webhook delivery + delivery log
server/hub.js          Server-sent-events broadcast hub
web/                   Dependency-free ES-module SPA (tokens, views, components)
data/faxline.db        SQLite database (created on first run)
data/files/            Uploaded document bytes
```

Every fax stores an immutable `render` snapshot at send time, so previews and
PDF downloads never change when workspace settings change later.

### Data model

`settings` (key/value), `numbers`, `contacts`, `faxes`, `files`, `api_keys`,
`events`, `deliveries`. Fax rows carry JSON columns for `documents`, `timeline`,
and `render`.

## Plug and play: providers

Telno is the provider. `server/providers.js` exposes one
interface — `send({ fax, files, callbackUrl })` — and hands every fax to the console's
switch; an external carrier can be named instead:

| `FAX_PROVIDER` | Mode | Required env | Notes |
| --- | --- | --- | --- |
| `simulator` | simulated | `FAXLINE_DEV_TOOLS=1` | Test transport only: renders locally and advances status on timers. Not registered in a deployment |
| `telno` (default) | live | `TELNO_URL`, `FAXLINE_TOKEN` | Hands the document to the Telno console, which transmits it with `res_fax` over the SIP trunk and reports the result; the workspace polls that row. No carrier, no per-page fee |
| `telnyx` | live | `TELNYX_API_KEY`, `TELNYX_CONNECTION_ID` | POSTs the rendered PDF to Telnyx Programmable Fax v2; status arrives by webhook |
| `webhook` | live | `FAX_SEND_URL` (+ optional `FAX_SEND_TOKEN`, `FAX_CANCEL_URL`) | POSTs a JSON envelope with the base64 document to your own gateway |

Also used when live: `FAX_FROM_NUMBER` (override sender), `PUBLIC_BASE_URL`
(callback URL handed to providers), `FAX_WEBHOOK_SECRET` (verifies inbound
provider callbacks; falls back to the workspace webhook secret).

The `telno` adapter is the one this workspace is meant to run with beside the
console: it `POST`s to `${TELNO_URL}/api/faxline/outbound` with
`x-faxline-token: $FAXLINE_TOKEN`, and follows `${TELNO_URL}/api/faxline/
outbound/:id` until the switch says `delivered` or `failed` (or ten minutes pass
with no answer, which is settled as a failure rather than left `sending`).
Because the console is the system of record for the call, there is no provider
webhook for it and its numbers come from the same console — the workspace only
reads them, and a fax that names a line the console no longer lists is refused
rather than quietly sent from a different one.

The internal switch is the platform's own wire, not an optional carrier. When
`TELNO_URL` and `FAXLINE_TOKEN` are set, it is the provider unless an external
adapter is named. With no bridge configured there is no carrier at all, so a
send says why instead of pretending to deliver. The Developer page and the sidebar
say which state the workspace is in.

Provider callbacks: `POST /api/webhooks/provider` with
`X-Faxline-Signature: sha256=<hmac>` over the raw body. Accepted statuses map to
`delivered`, `failed`, `cancelled`, or `sending`.

## API

The UI uses `/api/*` directly. Machine clients use `/api/v1/*` with a key from
the Developer page:

```bash
curl -H "Authorization: Bearer fx_live_…" http://127.0.0.1:4321/api/v1/faxes

curl -X POST http://127.0.0.1:4321/api/v1/faxes \
  -H "Authorization: Bearer fx_live_…" -H "Content-Type: application/json" \
  -d '{"to":"+1 212 555 0110","subject":"Signed NDA","note":"Attached.","documentIds":[]}'
```

Keys are stored as SHA-256 hashes; the secret is shown exactly once at creation.
Live updates stream from `GET /api/stream` (`fax.created`, `fax.updated`,
`fax.delivered`, `fax.failed`, `fax.received`, `stats.stale`).

## Honest limitations

- The development-only simulator (`FAXLINE_DEV_TOOLS=1`) does not touch the PSTN;
  it is never registered in a deployment.
- The built-in PDF writer renders text and shape layers. Uploaded PDFs are stored
  byte-for-byte and sent to live providers, but the preview draws an attachment
  page rather than rasterising the original PDF (no PDF rasteriser is bundled).
  Image attachments are previewed from their stored bytes.
- There is no multi-user login: this is a single-workspace local deployment.
  Deploy behind your own access control before exposing it beyond localhost.
- Webhook delivery is a single attempt; the delivery log records the outcome.
- Retention settings are stored and surfaced in the UI, but no automatic purge
  job runs yet.
- The SQLite file and the outbound signature header keep their original
  `faxline` names so existing databases and provider integrations keep working.
