# Telno terminals — the landing page

One URL for the whole family: **http://127.0.0.1:8900** (`HUB_PORT`).

It lists the T54W, HT802 and DP750 consoles, says whether each one is running and
whether that console can see its device, and opens it. `npm run hub` runs it alone;
`npm run start:all` runs it first, then the three consoles, so the launcher prints
this address before anything else.

## What it is, and is not

- **A status board.** No proxy, no session, no device password, no state of its own.
- **Two separate answers per product.** Console running, and device reachable. A
  console that is up with a dead device is the interesting failure, so the two never
  collapse into one dot.
- **How long, not just now.** Each card shows when its current answer started and how
  long it has held (`up since 5:09:42 PM · 6m 39s`, in 12-hour time), because a single
  sample cannot tell a console that just dropped from one that has been down for an
  hour. A console whose answer changes twice inside five minutes is marked
  **changing · N in 5 min** — that is the flapping device, made visible.
- **No provisioning token.** A card shows the URL a reset unit needs with its token
  replaced by `<token>` and a **token withheld** pill. This page is published, and a
  provisioning file carries SIP passwords, so the real string stays in the console's
  start-up banner and in `PROVISION_TOKEN`; the console's own Provisioning screen
  masks it the same way.
- **In-memory history.** A restart forgets when a state began; that is deliberate.
- **No address table.** Each console's own config module is asked where it listens, in
  a child process — in-process would let the T54W's `.env` (which Node loads into
  `process.env`) leak its brand and phone password into the other products' readers.

## How a card is filled

| Call | Budget | Answers |
| --- | --- | --- |
| `GET /api/health` on the console | 3 s, fixed | is the console process answering — no device I/O |
| `GET /api/state` on the console | `HUB_TIMEOUT_MS`, 8 s | what the device behind it reports |

Liveness is deliberately cheap: the page asks every console every 10 s, and the DP750
base allows **one web session per administrator**, so a status board that read the
device on every tick would evict the consoles' own sessions.

A console built before `/api/health` existed answers 404 there; the page falls through
to the device report instead of calling it broken.

## Looking at the hardware

The three state shapes differ, and the translation lives in
[server/config.mjs](server/config.mjs):

| Console | Shape | Card detail |
| --- | --- | --- |
| T54W | `{ ok, device, lines }` | *N of M lines registered* |
| HT802 | `{ ok, state: { device, ports } }` | *N of M ports registered* |
| DP750 | `{ ok, state: { device, accounts } }` | *N of M accounts configured* |

If the DP750 console has lost its base session to another administrator, the card says
**session contested by another administrator** rather than showing zero configured
accounts — the console reports that condition instead of an empty read.

The clock on each card follows the pair: it restarts when the console stops answering
*and* when its device becomes unreachable, and its label names which of the two it is
(`down`, `up`, `console up, device down`).

## What the public payload carries

`/api/status` is unauthenticated on the published name, so its field set is treated as
a public surface and reviewed rather than inherited from whatever a console happens to
report.

| Field | Why it is there | What it discloses |
| --- | --- | --- |
| `mac` | the estate inventory is keyed by it; the card names the terminal | a device identifier, not a credential |
| `provision.url`, `provision.path` | the string to type into a reset unit | device MAC; the token is masked to `<token>` |
| `provision.lastFetch.remote`, product `url` | where the fetch came from, and which console to open | LAN addresses (`192.168.1.x`), not routable from the internet |
| `error` | the console's own sentence about a failed read | may repeat the device's LAN address |
| `detail`, `model`, `since`, `changes`, `flapping`, `ms` | the operational answer the board exists to give | none |
| `estate.*` | whether the platform knows these devices | none beyond the identifiers above |

No device password, SIP credential or provisioning token is published. Two controls
keep it that way: the card is assembled field by field in
[server/config.mjs](server/config.mjs)`summarise`, and the provisioning object is
restricted to the fields the card draws by `publicProvision` in
[server/status.mjs](server/status.mjs) before it is serialised. A console that starts
reporting a new secret cannot put it on the page without a reviewed change to that
list. `test/status.test.mjs` feeds a state containing a device password, a SIP
password and a token, and fails if any of them reach the card.

The consoles' own `/api/state` is audited as well, because a page opened directly
never passes through this one. `shared/provisioning/audit.mjs` checks each console's
answer for the secrets its process holds and for any provisioning URL that still
carries a token; the T54W, DP750 and HT802 suites each run it. The HT802 masks the URL
where it is built, and the T54W's state object now does the same (`tokenRedacted`).
The T54W's `/api/provisioning` still returns the real URL: that is the deliberate
copy surface, reachable only through this page — published on the estate's single
name behind Authentik, with no password of its own.

## The estate link

The page also answers the fourth question an operator has: does the platform know
the devices in front of them?

- **`TELNO_URL`** defaults to `http://telno.service`, the estate service's own name,
  so a LAN that publishes that name needs no URL at all. Set it only when the
  platform lives somewhere else.
- **`TELNO_API_KEY`** is what makes the link real. Without it the page says
  **estate not linked**, names the missing variable, and sends no request to that
  host.
- **One read serves the whole page.** `GET /api/estate/devices` is cached for
  `TELNO_REFRESH_SEC` (60 s), so a page that reloads every 10 s is not a poll of the
  platform.
- **Pairing is by MAC**, compared as hex digits — the phone, the base and the
  platform all punctuate it differently. Each card then names its site and
  extension, or says **not in the estate inventory**.
- **A platform that blinks does not blank the page.** The last good inventory is
  kept and the error is shown with it; a 401 is reported as a refusal, in the
  platform's own words, not as "unreachable".

Four answers stay separate on purpose: no link, an unreachable platform, a device
that is not in the inventory, and a device that is. Only the last one means the
estate is tracking this equipment.

## Terminal-first layout

The page is laid out per terminal, not per product family: a hero strip with the
consoles-up, devices-reachable and estate counts, then one card per terminal
carrying its model badge, its MAC, the console address, the device detail (lines
or accounts) and the estate row. The two states that matter at a glance — console
running, device reachable — are a coloured orb plus a word (`Online`,
`Console only`, `Offline`), so a console that is up in front of a dead device
reads as exactly that.

`HUB_PRODUCTS` names the consoles this installation actually has
(`HUB_PRODUCTS=t54w,dp750` for a site with the desk phone and the DECT base).
Unset lists the whole family. It is read from the environment rather than `.env`
so a checkout-local filter cannot change what the test suite is testing; the
launcher and a systemd unit both pass it explicitly.

## Configuration

Copy [.env.example](.env.example) to `.env` for `HUB_HOST`, `HUB_PORT`,
`HUB_TIMEOUT_MS`, `ALLOWED_HOSTS`, the header brand, and the estate link above.
Console addresses are not configurable here on purpose.

## Licence

AGPL-3.0-only, matching the platform.
