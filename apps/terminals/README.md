# Telno T54W2026

A console and zero-touch provisioning service for the **Yealink T54W** desk phone, sold as
**Telno T54W2026**. It is a product of the Telno estate, not a skin over the phone's own
admin UI: the console talks to the handset's JSON API directly, and it generates the
configuration file the handset fetches.

One Node process, no dependencies, no build step, no database.

```bash
npm start           # this console: http://127.0.0.1:8787
npm run start:all   # the landing page and all three consoles, one terminal
npm run hub         # just the landing page: http://127.0.0.1:8900
npm test            # every test file in the repo, every service
npm run verify      # syntax + tests, the same command CI runs
```

The T54W console is this directory. The family also has the HT802 adapter console in
[ht802/](ht802) and the DP750 DECT base console in [dp750/](dp750). `npm run start:all`
runs the landing page and all three consoles in one terminal — each keeps its own
`.env` and port, their output is tagged by product, and one Ctrl+C stops them all
rather than leaving a console holding a port. Typing `q` and pressing Enter does the
same, which is also how the stop is tested: a Windows script cannot deliver a real
Ctrl+C, so [scripts/supervisor.mjs](scripts/supervisor.mjs) keeps the shutdown path
callable and [test/supervisor.test.mjs](test/supervisor.test.mjs) drives it against
four real service processes.

## One URL: the landing page

[hub/](hub) is a fourth, tiny service: a status board at **http://127.0.0.1:8900**
(`HUB_PORT`) that lists every console in the family and opens it. Each card answers two
separate questions — is that console running, and can that console see its device — so
a console that is up with a dead device reads as exactly that, not as one red dot. It
holds no session and no device password, and it reads each console's address from that
console's own config, so the page cannot disagree with where the consoles listen. The
three state shapes differ (`{ device, lines }` for the T54W, `{ state: { device,
ports | accounts } }` for the DP750 family); the translation lives in
[hub/server/config.mjs](hub/server/config.mjs) and the decision table in
[hub/server/status.mjs](hub/server/status.mjs), both tested without a socket.

## What it replaces

The stock web UI is a 130-endpoint configuration tree built for every model Yealink has
ever shipped: TR-069, VPN, 802.1X, certificate stores, DSS-key editors, ringtone upload,
softkey layouts, seven kinds of auto-provision dial. A receptionist needs none of it.

This product keeps the six things a desk-phone operator actually does and says nothing
about the rest:

| Screen | What it answers |
| --- | --- |
| **Overview** | Is the phone alive, which lines are up, how do calls leave it, is the estate tracking it |
| **Dial** | Call someone from the desk phone without walking to it |
| **Calls** | 270-row call log, filterable, with one-press redial |
| **Lines** | 16 account slots, each with its real registration state; add and remove lines |
| **Provisioning** | The `.cfg` this phone fetches, and the URL to give it |
| **Branding** | What the product calls itself, and what the handset currently presents |

## How it works

```
browser ──HTTP──▶ console (Node)  ──HTTPS──▶  T54W   /api/*  (self-signed cert, JSESSIONID)
                       │
                       ├──▶ Telno estate  /api/estate/devices, /api/devices/heartbeat
                       └──▶ handset       /provision/<mac>.cfg   (zero-touch)
```

The browser never talks to the phone. The phone serves a self-signed certificate and its
API has no CORS, so every call is proxied, and the handset password never leaves the
server process.

## The reverse-engineering behind it

Everything below was recovered from a live T54W on firmware **96.86.0.70** — its
unauthenticated login page, its own web bundle (`app.js` plus 83 lazy-loaded page
chunks), and the API's responses — not from a datasheet.

- **Session model.** `POST /api/auth/login` with form-encoded `username` + `pwd`; the
  phone answers `{"ret":"ok","data":true}` and sets `JSESSIONID`. There is no client-side
  hashing, and every other endpoint rides that cookie. The client here re-logs in once on
  `noauth`, so an idle console does not start failing at the session timeout.
- **Line status is not a boolean.** `account.info[].status` is `0` disabled, `1`
  registering, `2` registered, `3` register failed, `6` inexistence (with `-1/4/7/8/9/10`
  coerced to *registering* and `5/11` to *registered*). The mapping comes from the
  vendor's own `transAccountStatus`. Reading it as truthy labels a failed registration as
  a success — this console does not.
- **Call log** rows carry `type` `1` dialed, `2` received, `3` missed, `4` forwarded.
  Outgoing rows put our own caller ID in `remote_display` (`CID:…`), while inbound rows
  put the contact's name there, so names are joined only from inbound rows.
- **Dialling** is `POST /api/contacts/dial?type=<list>&acc=<account>&num=<number>` — the
  contract the vendor's call-log screen uses. `type` says which list the number came
  from, `acc` selects the account.
- **Status data** is `POST /api/common/info` with `{"idlist":["wui","system","network","account"]}`.
  Memory and CPU come from `/api/common/getmemoryinfo` as `top`-style text, which is
  parsed rather than displayed raw.

## Provisioning (ours, not the vendor's)

`server/provisioning.mjs` generates the file; the platform's Yealink template is not used.

```
GET /provision/<mac>.cfg          # the handset fetches this (token-gated if PROVISION_TOKEN is set)
GET /api/provisioning             # preview, passwords masked, URL masked
POST /api/provision/reveal        # the URL with its token, on `{"confirm": true}`; no-store, 30 s
GET /api/provisioning/raw         # the real file, for an operator
```

No page is given the token. `/api/state` (served through the published hub) and
`/api/provisioning` both mask the URL (`?t=<token>`, with `tokenRedacted: true`); the
Provisioning screen's **Reveal** button asks this console for the real string over a
confirmed POST, shows it for thirty seconds so it can be copied into a reset handset,
and then repaints the masked URL. Every console's own state is audited against the
secrets its process holds — see `shared/provisioning/audit.mjs`, which each product's
test suite runs.

Lines come from `provisioning.json` (`provisioning.example.json` documents the shape).
The generator emits only documented Yealink `key = value` keys — account, codecs, SIP
server/transport, NTP/time, language, and the auto-provision polling settings — and
validates what it is about to write: account numbers outside 1..16, duplicate slots,
a missing registrar, an empty password, or UDP on 5061 are reported instead of silently
produced.

The Lines screen adds and removes entries in that file. Adding picks a slot that is
free both in the plan and on the handset; it refuses to overwrite a live account the
plan has never seen. Removing deletes the entry and its stored password, and records
the slot in `disabledAccounts` so the file carries `account.N.enable = 0` — omitting
the keys would clear nothing, because the handset keeps the account it already has.
Both are delivered by the next fetch, not applied through the handset's API.

Two things it deliberately does **not** do:

- It does not claim a config key for the LCD logo or the web login title. There is no such
  documented key; those are device resources an operator uploads once.
- It does not pretend the handset can reach Cantus (see below).

## Settings, and how a change reaches the handset

The **Settings** screen edits the autoprovision keys this console serves. It is not a
second editor over the handset's own API: this firmware accepts `writeconfig` and
`applycacheconfig`, answers `"change"` and `true`, and then keeps the old value — verified
by readback on three call shapes and on its own language setting. The console therefore
writes the file the handset fetches.

- **Save & fetch now** merges the values into `provisioning.json` under `settings`,
  regenerates `/provision/<mac>.cfg`, and then calls the handset's `/api/autop/now`.
  Values are ordinary autoprovision keys (`account.1.*`, `local_time.*`, `lang.gui`, the
  documented `static.auto_provision.*` family), plus anything added with **Add key**.
- Keys and values are validated for the file format. A key that could write a second
  setting (`bad key`, `bad=key`, an embedded newline) is refused with `400`; a value is
  flattened to one line. The file is emitted with operator settings last, so an edit can
  override a default above it.
- The handset's own reported values (111 on firmware 96.86.0.70) stay listed read-only
  underneath, so the screen still answers *what does the phone currently think?*.

**Delivery is not application.** `POST /api/autop/now` answering `ret: ok` only means the
handset accepted the command; it does not prove it fetched anything. The console keeps the
last real fetch — `[provision] <mac> fetched by <ip>` in the journal, `lastFetch` in
`/api/provisioning`, and the **Last fetch** row plus the *never* banner on the Provisioning
page. That row reads **never** until a handset actually requests the file.

The console's own health check asks for both files every minute, so the last request is
usually the probe's, not the handset's. A request that carries `X-Telno-Probe` — or that
names a generic HTTP client (`curl`, `wget`, `Go-http-client`, `python-requests`, `node`) —
is logged as `probe by <ip>` and never updates `lastFetch`; every other request is recorded
as the handset, because losing a real fetch is worse than recording an extra one. The
header is the contract `deploy/telno-health.sh` sends, and the classifier lives in
`shared/provisioning/fetch.mjs`.

That record is written to `TELNO_STATE_DIR` (`t54w-last-fetch.json`, a temp directory when
the variable is unset) as well as kept in memory, so a supervisor restart of the console
still shows the fetch it recorded instead of **never**. A redeploy replaces the container's
filesystem, so across a deploy the journal line remains the record.

One-time setup per handset — this firmware does not accept it over the API:

1. On the handset (or its web UI): **Settings → Auto Provision**, and enable it.
2. Set the server URL to the value shown on the Provisioning page, e.g.
   `http://192.168.1.53:8787/provision/805e0c9d6c8d.cfg`, or use DHCP option 66 pointing
   at the console host.
3. Press **Send to handset**, or wait for the next poll. The Last fetch row then shows a
   real time and source address instead of **never**.

Once a handset fetches, one command proves a change end to end — the file was requested
*and* the value the handset reports moved:

```bash
npm run verify:provision                                   # has it ever fetched?
npm run verify:provision -- --key local_time.time_format --value 1 \
  --reported system.localtime.timefmt                      # did a change land?
```

It exits `0` when both steps happened, `2` when the handset never fetched (so nothing can
be claimed about the change), and `3` when the file was fetched but the reported value did
not move. The old value is restored afterwards unless `--keep` is passed.

`PROVISION_PUBLIC_URL` must be an address the handset can resolve and reach. Without it the
console falls back to `console.local`, which is only a local name: this unit answered
`autop/now` with `ret: ok` while requesting nothing, and `readconfigalllevel` answered
`AutoProvision is closed!`. The systemd unit carries the LAN value through a drop-in
(`telno-terminals.service.d/provision-url.conf`) so a console restart cannot lose it.

## Cantus, and the one hard limit

Cantus is not a SIP dialect. It is its own realtime voice standard: **one UDP socket, typed
capability negotiation, no SDP, no RTP, no port range**. The T54W is a SIP phone — its
signalling is SIP and its media is RTP, and there is no Cantus stack in Yealink firmware.

So the honest architecture is:

```
T54W ──SIP/UDP──▶ registrar ──▶ SIP ⇄ Cantus gateway ──▶ Cantus node
        (the phone)              (required for Cantus-terminated numbers)
```

The console states this instead of drawing a green badge over silence:

- `VOICE_BACKENDS=cantus` with no `SIP_REGISTRAR` produces a hard warning — a phone
  pointed at a Cantus node cannot register at all.
- `VOICE_BACKENDS=sip,cantus` with a registrar but no `CANTUS_SIP_GATEWAY` warns that
  Cantus-terminated numbers are unreachable from this handset.
- The generated `.cfg` carries the Cantus relay/node as comments and names the gateway, so
  the file documents the path it is only half of.

If the platform later ships a SIP↔Cantus gateway, set `CANTUS_SIP_GATEWAY` and the
warning becomes a line in the provisioning file.

## Telno estate integration

Optional. Without `TELNO_URL` + `TELNO_API_KEY` the console works against the handset
alone and the Estate panel says it is unlinked.

- Reads the device row by MAC (`GET /api/estate/devices`) and shows its site, extension,
  inventory status and last contact.
- With `TELNO_DEVICE_TOKEN`, posts the handset's own check-in
  (`POST /api/devices/heartbeat`, `x-device-token`) every `TELNO_HEARTBEAT_SEC`, so the
  estate sees the phone online because *this console* says so from live device data —
  IP and firmware straight off the handset, not typed by an operator.
- **Check in now** on the Overview panel forces one immediately.

`telno.service` is the estate service's own name, and the name to use in `TELNO_URL`
(`http://telno.service`) when the LAN publishes it — a URL is only needed when the
platform lives elsewhere. The landing page in [hub/](hub) carries the estate link for
the whole family: one authenticated read of the inventory, paired to each console's
device MAC, so the page says which site and extension each unit belongs to and which
ones the platform has never seen. Without an API key it says *estate not linked* and
sends nothing.

## Resetting the platform owner's password

A lost owner password is a lockout: there is no email in the loop, so there is nobody
who can send a reset link. [scripts/reset-owner-password.mjs](scripts/reset-owner-password.mjs)
walks to the box and does it there.

```sh
node scripts/reset-owner-password.mjs --generate                    # print a fresh one once
node scripts/reset-owner-password.mjs --ask                         # type your own, hidden
node scripts/reset-owner-password.mjs --password-file ./new-pw.txt  # read it from a file
```

It hashes with the app's own `hashPassword` inside the running container, so there is no
second implementation of the scheme to drift, and it bumps the account's token version —
a password changed because it was lost or shared must not leave the old sessions working.
Then it signs in for real: against `http://127.0.0.1:8080` inside the box and against
`https://telno.services` outside it, and makes the dashboard's first call with each token.
Success means a working login, not a written row. An open dashboard will be signed out
by the reset; reload it and sign in with the new password.

Defaults are the live platform (`TELNO_PLATFORM_HOST=192.168.1.54`, the Incus host `i4`, container `telno`,
owner `admin@innotel.us`); override them with the `TELNO_*` variables in the tool's header.

The password travels on stdin and never as an argument, so it stays out of the process
list and out of shell history.

## Running it as a service

[deploy/telno.service](deploy/telno.service) runs the whole estate as one unit — the
landing page and the three consoles — so `systemctl restart telno` restarts all of
it and `journalctl -u telno` is one log:

```sh
sudo install -d -o telno -g telno /opt/telno-terminals /etc/telno
sudo cp -a . /opt/telno-terminals          # the checkout the unit runs from
sudo install -m 640 -o root -g telno .env /etc/telno/estate.env
sudo install -m 644 deploy/telno.service /etc/systemd/system/telno.service
sudo systemctl daemon-reload && sudo systemctl enable --now telno
```

Credentials live in `/etc/telno/estate.env`, not in the unit file. The unit starts
without it (hence `EnvironmentFile=-`), and every console then reports itself as
unlinked rather than failing to boot.

The Coolify deployment bind-mounts each line plan from `/opt/telno-terminals`. Run
`sudo deploy/seed-plan-files.sh` on a new host before the first deploy: Docker
creates a *directory* at a bind-mount path that does not exist, so an empty plan has
to exist first. Existing plans are never touched.

## Security model

- Binds `127.0.0.1` by default. `HOST=0.0.0.0` only when handsets must fetch
  provisioning, and then set `PROVISION_TOKEN`.
- Host allowlist (`ALLOWED_HOSTS`) so a DNS-rebinding page cannot reach the API.
- No CORS headers; `/api` is `no-store`; mutations are same-origin POSTs.
- The handset password stays server-side; `/api/provisioning` masks SIP secrets and only
  the explicit `.cfg` download carries them.
- The phone's self-signed certificate is accepted by design; `PHONE_FINGERPRINT` pins it
  when you want a changed certificate to be refused rather than trusted.

## Configuration

See [.env.example](.env.example). The essentials:

```ini
PHONE_HOST=192.168.1.10
PHONE_USER=admin
PHONE_PASS=…

SIP_REGISTRAR=192.168.1.30
SIP_PORT=5060
SIP_TRANSPORT=udp
```

## Verified against hardware

Checked against the live T54W (`80:5E:0C:9D:6C:8D`, firmware 96.86.0.70):

| Check | Result |
| --- | --- |
| Login, session reuse, re-login | pass |
| Overview: identity, uptime, network, memory, Wi-Fi | pass — firmware, MAC, serial, 8d 5h uptime, DHCP lease, 57 MB used |
| Lines: 16 slots, real registration state | pass — 5 configured, **0 registered, 3 register failed, 2 disabled** |
| Call log: paging, filters, search, name join | pass — 270 calls, 27 pages, 100 missed, contact names resolved |
| Contacts | pass — number→name map from the handset |
| Provisioning: preview, masking, download | pass — 5 lines, masked preview, `(not set)` for absent secrets |
| Static assets, cache validators | pass |
| Dial on a selected line | **attempted twice, refused by the handset itself** — lines now register, the call still does not start (see below) |
| Reboot / check-in to Telno | **not executed** — reboot restarts real equipment, check-in needs platform credentials |

### The dial test

Two rounds, both with `*97` (the handset's own voicemail code) so no other extension rings.

**Round one — the registrar was down.** `192.168.1.30` had no ARP entry and every port
timed out, so accounts 1, 3 and 5 cycled `registering` → `register failed` every ~45s and
every dial came back `{"ret":"failed","data":false}`. The console now names the line and
the unreachable server instead of passing on that empty answer.

**Round two — the registrar came back, and a real bug surfaced.** Accounts 1, 3 and 5
registered (status `2`), and dialling still failed. The cause was in the transport: the
vendor's request interceptor appends **`token=<wui.common.token>` to every POST**, and
without it the handset returns `ret: failed` with no explanation. `server/phone.mjs` now
fetches that token at login and stamps it on every state-changing request — the same fix
any console driving this API needs.

**Round three — is it us? No.** The handset's own web UI was loaded through a local
reverse proxy (the browser will not take the phone's self-signed certificate) and its Dial
button pressed. It sent the identical request and got the identical answer:

```
POST /api/contacts/dial?type=1&acc=1&num=*97&p=ContactsCalllog&token=…&t=…
-> 200 {"ret":"failed","data":false}
```

**Round four — what the phone itself says.** The handler refuses before it validates
anything: a bogus account, a missing number, a missing account and a nonsense `type` all
return the same empty failure. So the parameters were never the question. The handset's own
log, at the exact moment of a dial, shows what happens to the request:

```
WEB  Send msg : [DONOW:NULL] [app_vpPhone], 0x60d12, 0, 1, *97, 5000
KMSG mk:no target(0xc4a719c8) call msg from autoServer
```

The web layer accepts the dial and dispatches it to the phone's call app, which does not
take it (`DONOW:NULL`, `mk:no target`). Nothing starts. The Action URI dial path agrees:
`/cgi-bin/ConfigManApp.com?number=*97&outgoing_line=1` answers `200` and still nothing
happens — same dispatch, same dead end.

Ruled out along the way: registration (three lines at status `2`), the dial-plan blockout
list (all ten rules empty), `wui.common.bNotCallOnWeb` and `bActionUriOff` (both `false`),
DND and forwarding (`ForwardForbidden`/`DndForbidden` = `0`), Phone Lock (**off**),
interactive `levelMap` restrictions (none on call actions), the concurrent-session theory
(refused with a single session too), and the request shape itself (`type` 0/1/3/16/17,
`acc` 0–5/`Auto`/`Account1`/`-1`, four body and header variants, `dialedk`). No call was
ever created: `talking` stayed `false` and the 270-entry call log never grew.

**Verdict:** the handset's web and Action URI layers both accept a dial and then fail to
hand it to `app_vpPhone`. That is a device-side fault on this unit, not a request the
console can fix — the vendor's own UI fails identically. A reboot is the usual remedy.

The console reports exactly that (`dial_refused`) instead of a fake success, and still refuses
to dial on an unregistered line, which it now checks first.

**Two other device behaviours worth knowing**, both confirmed on this unit:

- The handset **timed-locks its web interface** after a burst of attempts. Login then
  answers `{"webStatus":"lock","lockTime":"3"}` and reads keep working while actions are
  refused. It cleared by itself after about three minutes with no traffic. The console now
  reports that as `423 locked` with the wait time instead of "login failed".
- **Action URI requires Basic auth** on this firmware (`401` without, `200` with) and is
  gated by `Features → Remote Control → Action URI Allow IP List`. That list was empty,
  which logs `Warn : URI limit all ip!` for every attempt. It was set temporarily during
  testing and reverted to empty; add the console host there if you want Action URI dialling.

**Next step to close this out:** reboot the handset, then press Dial on its own screen. If
the on-screen dial works but the web dial does not, the fault is in the web→call-app
hand-off; if neither works, the call app itself needs a factory reset or firmware reload.

## Certificates (Cerulean PKI)

The handset ships with Yealink's factory self-signed certificate — subject
`CN=805e0c9d6c8d, O=Yealink Network Technology Co.,Ltd.`, valid to 2034. Browsers reject it,
so the console has to talk to the phone with verification off and every operator meets a
warning page. Replacing it means the console can verify the handset and the web UI is
usable at `https://192.168.1.10/` without a click-through.

Nothing is installed yet: the phone currently has **five empty server-certificate slots**
(`GET /api/certs/info?type=server` returns `index` 1–5 with no subject), and the trusted-CA
list holds only the factory defaults (`certsCustom` empty).

### Intended flow

The private key must never leave the handset, so the handset makes the CSR and only the
signed certificate comes back:

1. `POST /api/certs/generatecsr` on the phone — it generates the key and a CSR.
2. Sign that CSR with the Cerulean internal root CA (`POST /api/pki/enroll/csr`).
3. Upload the issued certificate to a server-certificate slot (`POST /api/certs/file`).
4. Install the Cerulean root CA (`GET /api/pki/ca`) into the phone's trusted list and into
   the console host's trust store, so both directions verify.

Identity to request: `CN=telno-t54w`, SAN `IP:192.168.1.10` plus `DNS:t54w.local`, 825-day
life, `serverAuth` EKU. The IP SAN is the one that matters — the handset is addressed by
address, and a DNS-only certificate will not satisfy the browser.

### Cerulean API (as served at `cerulean.innotel.us`, fronted by Nginx Proxy Manager on `192.168.1.71`)

All calls are JSON with `Authorization: Bearer <token>`; the SPA stores that token as
`cerulean_token` in `localStorage`.

| Endpoint | Purpose |
| --- | --- |
| `POST /api/auth/login` | `{password}` → token (local login is enabled; OIDC also available at `auth.cerulean.innotel.us`) |
| `GET /api/auth/me` | verify a token |
| `GET /api/pki/status` | whether the internal CA is initialised, plus issued count |
| `GET /api/pki/ca` | root CA certificate (`ca.pem`) |
| `GET /api/pki/certificates` | issued device certificates |
| `POST /api/pki/certificates` | `{name, email}` → a server-generated client certificate |
| `POST /api/pki/enroll/csr` | `{csr}` → signs a device-generated CSR; **the path to use here** |
| `GET /api/pki/certificates/{id}/material` | certificate and key material |
| `GET /api/service/keys` | long-lived service keys for automation |

There is no unauthenticated route: the box only exposes 80/443 behind the proxy, and
`/api/pki/*` answers `401` without a bearer token. Issuing therefore needs either
`CERULEAN_PASSWORD` (local login) or `CERULEAN_TOKEN` (a service key) in `.env`.

## Layout

```
server/config.mjs        environment, one reader, secrets never leave the process
server/phone.mjs         handset transport: session, retry, TLS pin, error taxonomy
server/view.mjs          the phone's enums and flattened keys -> a shape a UI can use
server/telno.mjs         estate inventory + device check-in
server/index.mjs         HTTP server, JSON API, static assets, heartbeat loop
web/                     the console's shell and views (no framework, no build step)
shared/ui/console.css    the design system every console serves at /ui/console.css
shared/dp750/device.mjs  DP750-family transport, shared by the HT802 and DP750 consoles
provisioning.json        the lines to provision (gitignored; holds SIP secrets)
server/provisioning.mjs  our .cfg generator, validation and masking
scripts/reset-owner-password.mjs  reset the platform owner, then prove the login works
dp750/                    the DP750 base console: server, plan, UI, tests
hub/                     the family landing page: every console, live status, one URL
deploy/telno.service     systemd unit: the hub and all three consoles as one service
deploy/seed-plan-files.sh  create the bind-mounted plan files on a fresh host
```

## One design language

The T54W console, the HT802 console in [ht802/](ht802) and the DP750 console in
[dp750/](dp750) are separate products with separate servers, but they render from one
stylesheet: [shared/ui/console.css](shared/ui/console.css), served at `/ui/console.css`
by all three. Tokens, shell, cards, tables, banners and controls are defined once; each
product's own `styles.css` holds only what is true of it alone. A test in each suite
asserts the served bytes match the shared file, so they cannot quietly drift back into
looking like different products.

## Licence

AGPL-3.0-only, matching the platform.

## Is that device the one this console fronts?

A device link is an address and a password; nothing in it says *which* unit answered.
Every console now reads the model the device reports (`P89` on DP750-family firmware,
the model name on a T54W) and compares it with the product it fronts, and pins the MAC
too when `DEVICE_EXPECT_MAC` / `PHONE_EXPECT_MAC` is set. A mismatch is not a green
card: the hub shows the console's own explanation, and every write route refuses with
`409 identity` rather than putting an extension and its secret on the wrong hardware.

## The estate link

The platform authenticates a reader with a machine key, and a device with its own token:

```
GET  /api/estate/devices   x-api-key: <registry:read key>  -> { items: [...] }
POST /api/auth/login       {email, password}               -> session cookie (legacy)
POST /prov/v1/report       Authorization: Bearer            -> device check-in (status, last_seen_at)
```

A console therefore needs `TELNO_URL` and `TELNO_API_KEY` (a key with the
`registry:read` scope, minted in the platform's System → Keys). `TELNO_USERNAME` and
`TELNO_PASSWORD` are only a fallback: the platform refuses the password door once
Cerulean Authentik signs people in (`403 Sign-in is handled by Cerulean`), and the login
route allows ten attempts a minute, so a console that keeps signing in is answered
`429 rate_limited`. This client waits out a 429 instead of retrying it, but a key is
what keeps the estate link working at all. A device's own check-in token is issued once by
`POST /api/devices/:id/rotate-token`, and `scripts/telno-device-token.mjs` signs in,
lists the inventory, and can write that token into a console's `.env` without printing it.

## Recovering a Grandstream unit

```
node scripts/grandstream-recover.mjs probe 192.168.1.45 --password '…'
node scripts/grandstream-recover.mjs tftp --dir ./firmware
```

`probe` classifies what a unit's web application is doing — administrable, a static page
with a dead CGI, or silent — and prints the evidence and the next step, because "wrong
password" and "the web application is not running" look identical from a browser. `tftp`
serves a directory and logs the exact filename the unit asks for on boot, which is the
only trustworthy statement of which image it expects.

## Fax parameters

Fax settings (T.38, echo cancellation, jitter) have no proven parameter numbers on this
firmware, so they are discovered rather than assumed:

```
node scripts/grandstream-fax-discover.mjs 192.168.1.45 --password '…'
```

It reads the device's own page schemas when they exist and otherwise scans the live
parameter space, then writes `ht802/fax-fields.json`. A line marked `"uses": "fax"` in
`lines.json` picks those values up on apply and in the provisioning file, reported as
copied from the unit rather than proven — a fax that connects is what promotes them.
