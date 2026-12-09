# Telno HT8022026

A console and provisioning service for the **HT802 analogue terminal adapter**, sold as
**Telno HT8022026**. It is a product of the Telno estate, not a skin over the handset's own
admin UI: the console talks to the device's API directly and generates the configuration the
device fetches.

One Node process, no dependencies, no build step, no database.

```bash
cd ht802
npm start           # http://127.0.0.1:8899
```

## What it is not

The stock interface is a GWT application covering every Grandstream product line: DECT
bases, TR-069, OpenVPN, 802.1X, certificate stores, ringtone and firmware upload, pages for
profiles three and four that do not exist on a two-port ATA. None of it is here, and no
vendor string is shown anywhere in this product.

| Screen | What it answers |
| --- | --- |
| **Overview** | Is the adapter alive, what is it, how is voice wired, is the estate tracking it |
| **Ports** | The two analogue ports and the SIP account behind each, read from the device |
| **Provisioning** | The line plan, what each row writes, how strong the evidence is, and where a line is added or removed |
| **Product** | Identity of this build, and what it explicitly does not claim |

## How it works

```
browser ──HTTP──▶ console (Node) ──HTTPS──▶  HT802  /cgi-bin/*  (factory cert, session cookie)
                       │
                       ├──▶ Telno estate   /api/estate/devices, /api/devices/heartbeat
                       └──▶ handset        /provision/<mac>.xml  (zero-touch)
```

The browser never talks to the adapter. The device serves a self-signed certificate and its
API has no CORS, so every call is proxied here and the credential never leaves this process.
The console records the certificate it actually saw rather than implying a verified channel.

## The reverse engineering behind it

Recovered from a live unit at `192.168.1.5`, firmware **1.0.21.33** — its GWT bundle
(`webapp.nocache.js` → one 852 KB permutation), its page schemas (`/json/contents/*.js`),
and its API responses.

- **Transport.** `POST /cgi-bin/dologin` with `username`/`password` answers
  `{"response":"success","body":{"sid":…,"role":"admin"}}` and sets `session-identity` and
  `session-role` cookies. Every later call carries `sid=<session>` *as well as* the cookie —
  the cookie alone is not enough.
- **Reads are sparse.** `POST /cgi-bin/api.values.get` with `request=P1:P2:…` returns only
  parameters that are explicitly set. An absent key is "this device is on its default", not
  "the call failed". Reading `P1…P1200` in one go returns the whole live configuration.
- **One session per administrator.** A second login evicts the first, and the evicted
  request comes back `success` with empty values rather than an error. The transport
  serialises every request so the console cannot evict itself, and re-authenticates once on
  `session-expired`.
- **Writes are `P`-numbered.** `POST /cgi-bin/api.values.post` with `P47=…` answers
  `{"status":"right"}`. The web UI posts the same shape. Symbolic names such as
  `profile.1.sip.server.1.address` are display-only and do not persist.
- **The key space is unvalidated.** The device happily stores `nonsense.field.here`. So
  "it took the write" proves nothing on its own — every claim below was confirmed by writing
  a marker and reading it back through the device's own field.
- **Page schemas are readable.** `/json/nav/site.navigation.js` and
  `/json/contents/<page>.js` describe every field the UI shows; 77 pages yield 621 named
  fields. This is how the field names here were obtained.
- **No call history.** `cgi-bin/callhistories` answers `404` on this firmware, so there is
  no Calls screen. The console does not fabricate one.

### How the account parameters were found

Not by vendor lore. The device answers `api.values.get` with only *explicitly set* values, so the
account block was located by scanning the whole parameter space for the identity the handset was
already registering with:

```
scan P1..P26000 for "12000" and "IP Phone"   ->  P4060, P4090 = 12000 ; P4180 = "IP Phone"
```

Then proved functionally, by pointing the port at a UDP listener on this machine:

```
P4060 = TESTUSER1  ->  REGISTER sip:192.168.1.17
                       From: "IP Phone" <sip:TESTUSER1@192.168.1.17>
```

After applying the plan the same probe shows the real thing:

```
From: "Denovo Credit Corp" <sip:7745057135@192.168.1.17>
Authorization: Digest username="7745057135", …
```

The 401 challenge was answered with a digest response, which also proves the auth ID and password are
the ones being used — something no amount of reading parameters back could show.

### What is verified, and what is not

These are the numbers this ATA's own two FXS pages print beside their fields. Each port
holds its own account and its own server; **there is no profile pointer on this firmware**,
so the DP750's `P4060` / `P4090` / `P4150` family does not apply here at all.

| Field | Port 1 | Port 2 | Status |
| --- | --- | --- | --- |
| Name | `P3` | `P703` | both **proven** — read from each port page, holding the line's own name (`OFFICE FAX` on port 1) |
| SIP user ID | `P35` | `P735` | both **proven** — read from each port page, holding the extension the port registers as |
| Auth ID | `P36` | `P736` | both **proven** — read from each port page |
| Password | `P34` | `P734` | named by the port pages, **not proven** — this firmware masks the value on read, and the console never writes it |
| SIP server | `P47` | `P747` | both **proven** — read from each port page, holding that port's live server |
| Outbound proxy | `P48` | `P748` | both **proven** — read from each port page |
| Account active | `P271` | `P401` | the port pages' Account Active control, **not proven** — read but never written |

`P237` (Config Server Path) is **proven** by the fetch itself: the ATA asked for the file at exactly the host, port and path it holds. `P212` (Upgrade Via) is **proven** the same way: that request arrived over HTTP. `P145` and `P1414` are written and read back, and are reported as not proven for that reason.

### How this map was read

Both FXS pages were fetched from the unit itself (`/cgi-bin/config_a1` and
`/cgi-bin/config_a2`, after logging in with the administrator password) and each field's
`name=` attribute was read next to its label. That is the observation behind every
**proven** row above: the unit prints the label in front of the parameter and the
parameter holds that line's live value (`P3 = OFFICE FAX`, `P35 = 15000`,
`P47 = 192.168.1.113:5062`). Nothing in that table was written on this unit: port 1 is a
live fax line whose password cannot be read back, so the console leaves the account
fields alone and only maintains the delivery settings (`P237`/`P212`/`P145`/`P1414`).

This is also why the older DP750 mapping was removed from the table rather than kept
“just in case”: on this firmware `P4060` is not the caller ID, and a console that wrote
it would report success while changing nothing.

### Why account 2 is refused: the registrar rejects that credential pair

The base station cannot tell us this — it exposes a status code and nothing else. So the registrar
was asked directly, with a REGISTER sent from this machine (`EXPIRE=0`, so no phone's binding is
touched) and the challenge answered using the password the lines were given:

```
7745057135 + <the configured secret>   ->  401, then 200 OK     credentials valid
8579901777 + <the same secret>         ->  401, 401, 401       credentials refused
```

The difference is the account, not the password and not the phone: the same secret authenticates
one extension and fails the other against the same registrar at `192.168.1.30:5060`. The registrar
is **Asterisk 22.11.0** (`realm="asterisk"`, ARI on `:8088`) with a FastAPI/dograh service on
`:8000`, and it runs with `alwaysauthreject`, so an unknown user and a wrong password are both
answered with a bare 401 — the two cannot be told apart from outside.

Formatting variants of the extension were tried and all refused:

```
18579901777   401
+18579901777  401
```

So the remaining causes are on the registrar: the extension is absent, or its `authid`/`secret`
differ from what the line plan carries. Both are fixed there, not on the handset — the phone is
sending exactly the user ID, auth ID, password and display name the plan specifies, and it registers
happily when profile 2 points at a listener that accepts it.

The DP750 base's account family (`P4060`, `P4090`, `P4120`, `P4180`, `P4150`) belongs to that
product, not this ATA, and has been removed from this console's table. On this firmware the FXS
pages name `P35`/`P36`/`P34`/`P3` for port 1 and `P735`/`P736`/`P734`/`P703` for port 2.

Applying the plan writes `P47 P48 P747 P748 P35 P36 P34 P3 P735 P736 P734 P703 P271 P401`
and reads every one back. **Both ports are fully addressed now**, and each port's server is
read from that port's own parameter, so the Ports screen cannot show port 2 the server of port 1.

The console reports this per row in the Provisioning table and refuses to hand the handset a
file built from an unmapped plan, because a half-mapped file half-configures the device.

### Adding and removing a line

Provisioning → **Add line** writes an entry to `lines.json` and nothing to the ATA. The
server picks the first port that is free in both places: not in the plan, and either empty
on the handset or previously removed here. A port the handset holds but the plan has never
seen is refused, so a live account is not overwritten unseen. **Apply to handset** is the
write, and its read-back is what the port cards show.

**Remove from plan** deletes the entry and records the port in `disabledPorts`. Apply then
writes that port's `enable` parameter as `0` and nothing else: the authenticate password is
never written by a removal. On this estate port 1 is the live fax, so removing it and
applying will switch the fax line off until a line is put back and applied. Re-adding the
port clears the marker in the same write.

## Provisioning (ours, not the vendor's)

`server/provisioning.mjs` builds the file; nothing from the platform's Asterisk-era
templates is used.

```
GET /provision/<mac>.xml        # the adapter fetches this (token-gated if PROVISION_TOKEN is set)
GET /api/plan                   # preview, secrets masked, per-row evidence
POST /api/ports                 # add a line to the plan, never to the handset
POST /api/ports/<n>/remove      # mark a port removed; apply writes enable = 0
POST /api/apply                 # write the plan, then read every value back
```

### Reaching a handset that has been factory-reset

The console binds loopback — it proxies a device with one administrator session and no
authentication of its own — so an ATA cannot fetch from `127.0.0.1`. A second listener exists
for that one job, and only that job:

```
PROVISION_HOST=0.0.0.0              # open the LAN listener (empty = off, the default)
PROVISION_PORT=8898               # its own port; the console keeps 8899
PROVISION_TOKEN=<random>          # required: the file carries the SIP credentials
PROVISION_DEVICE_MAC=c074ad3ed820 # optional: answers the generic cfg.xml fetch
```

Every one of these also has an `HT802_`-prefixed form (`HT802_PROVISION_HOST`, …),
and that is the one to use when the family runs all four consoles from one process:
`PROVISION_PUBLIC_URL` is the T54W console's key too, and the unprefixed name would
hand the ATA the phone's port. The prefixed key wins; the bare name stays the
fallback for a single-console install. The same applies to `DEVICE_HOST`,
`DEVICE_PORT`, `DEVICE_SCHEME`, `DEVICE_PASS` and `DEVICE_EXPECT_MAC`, which the
DP750 console also reads — hence `HT802_DEVICE_HOST=192.168.1.45`,
`HT802_DEVICE_SCHEME=http` and `HT802_DEVICE_PORT=80` for the mini_httpd build
that serves its pages over plain HTTP.

It answers `GET /provision/...` and nothing else — no API, no static assets, no device proxy —
and without a token it does not open at all, because what it serves is the line plan's passwords.
Three path shapes reach the same file, which is what makes a stock unit work unmodified:

```
/provision/c074ad3ed820.xml          ours
/provision/cfgc074ad3ed820.xml       what a stock HT802 asks for
/provision/cfg.xml                   its fallback when the server path has no MAC
```

The token is accepted as `?t=…`, as the `X-Provision-Token` header, and as a path
segment: `/provision/t/<token>/cfg<mac>.xml`. The path form is the one an ATA can
use, because its **Config Server Path** (`P237`) is a directory it appends
`cfg<mac>.xml` to — there is no query string in the URL it builds. Point the unit at
`http://<this machine>:8898/provision/t/<token>`, with **Upgrade Via** set to HTTP and
"Allow DHCP Option 66 or 160 to override server" turned off, so the value written on
the unit is the one it uses.

So the recovery for a unit whose web UI has stopped answering is: factory-reset it, then point
its provisioning server at `http://<this machine on the handset's subnet>:8898/provision/` with
the token as `?t=…` (the console prints the whole URL in its start-up banner), or set the same
URL as DHCP option 66 and let the unit collect it on boot. The file is built from `lines.json`,
so the unit comes back with its own two lines rather than defaults.

The console's own **Provisioning** screen prints that URL with `<token>` in place of the
secret and a **token withheld** pill. The page is served through the family hub, which is
published, so it never renders the string that unlocks the file; the real token is in
`PROVISION_TOKEN` and in the start-up banner this process writes to its log. `/api/state`
reports the same masked URL, so the hub's own masking is defence in depth rather than the
only place the secret is removed.

**Reveal** is the one deliberate exception. It POSTs `{"confirm": true}` to
`/api/provision/reveal`, which answers with the full URL and `Cache-Control: no-store`;
the page shows it for thirty seconds and then repaints the masked string. That route
exists only on the loopback console server — the LAN listener answers `/provision/` and
nothing else — so it is reachable only from a page the hub has already asked for a
password. The URL is never logged.

**Apply to handset** also maintains delivery: `P237` (Config Server Path), `P212`
(upgrade via HTTP/HTTPS), `P145` (DHCP option 66/160 off) and `P1414` (3CX auto
provision off). On a unit with no values API those four are written through the
firmware's own `/cgi-bin/config` form and read back from the same page; a plan with no
lines still applies them, so rotating `PROVISION_TOKEN` and pressing Apply is enough to
point the ATA at the new URL.

Both shapes are token-gated the same way, and the token is accepted as `?t=` or the
`X-Provision-Token` header. Note that provisioning files carry SIP credentials in clear text:
the token keeps them off the open LAN, and the ATA's own transport is HTTP unless it is pointed
at an HTTPS path.

Lines come from `lines.json` (`lines.example.json` documents the shape). The generator
validates what it is about to write and separates two kinds of problem:

- **block** — ports outside 1–2, duplicate ports, a missing server, an empty password.
  Nothing is written and no file is served while one of these stands.
- **skip** — a field this firmware gives the console no way to address. It is left out of the
  file and out of the write, and named in the UI, so the rest of the plan still applies instead
  of being held hostage by one unmapped field.

Every field in the plan is mapped today, so a plan with two complete lines produces no skips.
The mechanism stays because the next firmware may not be so well documented.

One field is deliberately not written: the voicemail number. The unit holds
`profile.1.voicemail.number = *97`, but that name is not in the firmware's configuration
export and no pvalue in the account or profile blocks carries it, so the console displays what
the device holds and never claims to have set it.

`POST /api/apply` writes the parameters and then re-reads them, so the result screen shows
what the handset actually holds, not what was sent. Masked values are reported as stored
rather than compared.

## Cantus, and the one hard limit

Cantus is not a SIP dialect. It is its own realtime voice standard: **one UDP socket, typed
capability negotiation, no SDP, no RTP**. The HT802 is a SIP ATA — its signalling is SIP and
its media is RTP, and there is no Cantus stack in Grandstream firmware.

```
handset ──SIP/UDP──▶ registrar ──▶ SIP ⇄ Cantus gateway ──▶ Cantus node
          (the ATA)               (required for Cantus-terminated numbers)
```

Set `CANTUS_RELAY`, `CANTUS_NODE` and `CANTUS_SIP_GATEWAY` alongside
`VOICE_BACKENDS=sip,cantus` and the console states the gateway in the overview. It does not
claim the ATA is a Cantus endpoint.

What this estate actually has in front of it, measured rather than assumed: the SIP registrar at
`192.168.1.30:5060` is **Asterisk 22.11.0** — its digest realm is literally `realm="asterisk"` —
with a dograh/FastAPI service on `:8000` beside it. So the SIP leg is Asterisk today, and the
gateway in that diagram is what would sit between Asterisk and a Cantus node. Nothing in this
console depends on which product answers SIP; it writes SIP parameters and reads back what the
handset holds.

## Registration diagnostic

A handset can only tell you that an account is not registered. It cannot tell you why: an unknown
extension, a wrong password and a silent registrar all collapse into the same status code. So each
port card has a **Test registration** button that asks the registrar directly.

```
POST /api/diagnose/registration  {"port": 1}    # or 2
```

The probe is a real REGISTER, and two details make it safe to press:

- **`Expires: 0`.** It authenticates and hangs up. No binding is created or removed, so testing a
  live line cannot displace the phone that is using it.
- **The auth ID is the username.** This firmware keeps the dialled identity (`P35`) apart from
  the authentication identity (`P36`), and registrars match the digest against the latter —
  probing with the dialled number would report a false rejection.

The answer comes back as a verdict rather than a number, with the exchange that produced it:

```
port 1   401 -> 200   accepted    realm "asterisk"  server FPBX-17.0.33.2(22.11.0)   17 ms
port 2   401 -> 401   rejected    the digest was not accepted for this auth ID
```

That single pair of lines is the whole difference between the two lines on this unit, and it took
minutes to read instead of the hours of parameter hunting that preceded it. The probe never returns
the password and never puts a secret in the browser.

## Layout

```
server/config.mjs         environment, one reader, secrets never leave the process
server/device.mjs         HT802 transport: session, serialised requests, error taxonomy
server/provisioning.mjs   line plan -> parameters and the XML the handset fetches
server/registrar.mjs      registration diagnostic: a REGISTER with zero expiry, explained
server/index.mjs          HTTP server, JSON API, static assets, provisioning route
web/                      the console's shell and views (no framework, no build step)
lines.json                the lines to provision (gitignored; holds SIP secrets)
```

The console renders from the design system at `../shared/ui/console.css`, served at
`/ui/console.css`. That is deliberate: this product and the T54W console are separate
consoles that must look like one family, so they share one stylesheet rather than two
copies of one. Only what is specific to an adapter lives in [web/styles.css](web/styles.css).

## Licence

AGPL-3.0-only, matching the platform.

## The device has to be the right one

Before this console calls the handset healthy — and before it writes anything — it
compares the model the firmware reports (`P89`) with the product it fronts (`HT802`), and
the MAC too when `DEVICE_EXPECT_MAC` is set. A DP750 answering at `DEVICE_HOST` is
reported as a mismatch, not as an ATA with no ports: `/api/apply`, `/api/ports/:n` and
`/api/reboot` refuse with `409 identity`.

`server/evidence.mjs` is the single table of what is proven about the parameter numbers.
The plan preview, the header of the file served to the handset, and the table above all
derive from it, and `test/evidence.test.mjs` fails if the README and the ledger disagree.

## A fax on a port

Mark the line with `"uses": "fax"` in `lines.json`. The SIP account is configured as
usual; the fax-specific parameters are added only from `fax-fields.json`, which
`scripts/grandstream-fax-discover.mjs` writes from what the unit reports. With no
discovery file the console says so and leaves those fields untouched instead of guessing.
