# Telno on 192.168.1.53

The deployment of `innotelinc/telno` branch **`archive/local-main-2026-10-29`**
(pinned at `368a013`) on the `i3` host — the version chosen for review and
integration, not `main`. Review notes and smoke results are in the Cantus
cutover plan (§8).

## What runs on .53 today (2026-11-29)

The cutover below is how the host got here; the live files have moved. Verified on
the host:

```
container  telno            image telno:2026-11-29-p0011b-loud-secret   healthy
compose    /opt/telno/docker-compose.yml    (project telno, host networking)
tree       /opt/telno-src at efb49a0        368a013 plus these patches, dialog included
health     /api/healthz 200                /data holds the legacy database and faxes
```

`/opt/telno` is the live deployment directory now, not the old app's: it holds
the compose file, its dated backups and `ops/`, and **no source**, so
`docker compose build` there has nothing to build. The image is built from the
patched checkout, then its tag is pinned in the compose file:

```sh
docker build -t telno:<date>-<change> /opt/telno-src
cd /opt/telno && docker compose up -d
```

The Asterisk layers are cached after the first build, so a source-only patch
builds in minutes rather than the 30–60 of a cold build — that is how
`p0008-0009b` and `p0011b` were made on 2026-11-29. `/opt/telno-deploy` still
exists with the cutover compose, whose `TELNO_IMAGE` defaults to
`telno:2026-11-28-voice-fix20`; it is not what runs.

Sections below that name `/opt/telno-deploy` describe cutover day — use
`/opt/telno` for the same commands today.

Three files, all in this directory:

| File | Purpose |
| --- | --- |
| `env.53` | the `.env` for this host — copy it, do not edit it in the repo |
| `docker-compose.53.yml` | cutover: host networking, canonical ports |
| `docker-compose.53-preview.yml` | optional dry run beside the old app, 8081 only |

The image compiles Asterisk 22 from source with its own pjproject, so a build is
the slow part (30–60 minutes, needs ~5 GB of disk). It is therefore built in CI
and pulled from GHCR — see §2a.

## 0. What is already on .53

Measured on the host before this deployment, because the cutover and rollback
commands depend on it:

| Thing | Value |
| --- | --- |
| Old app | image `telno:latest`, container **`telno`**, `network_mode: host`, healthy on 8080 |
| Old app's nature | **control plane only** — no Asterisk binary in the image (`TELNO_DB=/data/control-plane.db`) |
| Old app's files | `/opt/telno/` — `docker-compose.yml` + `.env`; **leave in place**, rollback recreates from here |
| Data volume | `telno_telno-data`, owned **1000:1000**, holds `control-plane.db` |
| Branch checkout | `/opt/telno-src` at `368a013` (kept apart from `/opt/telno`) |
| This deployment | `/opt/telno`, after the cutover ran from `/opt/telno-deploy` (see *What runs on .53 today*) |
| Host | Ubuntu 26.04, Docker 29.10, Compose v5.8, 39 GB free, `ufw` inactive |
| In front | openresty terminating TLS, **not on .53** — `.53`'s WAN address is 73.68.203.71, but 443 is forwarded by the router to another LAN host, which is what serves `telno.innotel.site` today |
| What .53 publishes | 8080 (the app) and 5060/udp + 5038/tcp + 10000-10100/udp (the switch); nothing on 443 |

Three consequences:

- The old container owns the name `telno`, so the cutover **renames** it before
  `up -d`. Compose still adopts the renamed container — it carries the project
  labels — and **recreates** it as the new image, so `telno-legacy` does not
  survive as a container. The old image and the volume did, and §6 reconstructs
  the old container from one `docker run` (that image tag is gone now — see §6).
- The new image runs as uid 999 and reuses that same volume, so the volume is
  chowned once at cutover, and chowned back to 1000:1000 before a rollback. A
  rollback that skips that step leaves the old app unable to write its database.
- Cutting over on .53 does **not** change what `telno.innotel.site` serves. The
  public site stays on the old hub until the proxy host's upstream is repointed
  from wherever it points now to `http://192.168.1.53:8080`.

## The port plan, and why 5060 decides it

The switch's ports are **generated configuration, not settings**:
`src/telephony/provision.js` writes `bind=0.0.0.0:5060` for the SIP transport,
`rtpstart=10000` / `rtpend=10100`, AMI on `5038`, ARI on `8088`, WSS on `8089`.
No environment variable moves any of them. With host networking those become the
host's own sockets, which is what lets the carrier's existing NAT forwards and
the reverse proxy keep working unchanged — and also means only **one** switch may
run on .53 at a time.

Cutover (`docker-compose.53.yml`, after the old container is stopped):

| Port | Proto | What | Notes |
| --- | --- | --- | --- |
| 8080 | tcp | console, API, public directory | reverse proxy only (TLS in front) |
| 8088 | tcp | Asterisk ARI | container-local by design; firewall it |
| 8089 | tcp | browser softphone SIP over WSS | LAN, relayed same-origin by default |
| 5038 | tcp | AMI | **firewall: 127.0.0.1 / the proxy only** |
| 5060 | udp | SIP for handsets and the trunk | LAN + the carrier |
| 10000–10100 | udp | RTP media | LAN + the carrier |

Preview (`docker-compose.53-preview.yml`, while the old app still runs):

| Port | Proto | What |
| --- | --- | --- |
| 8081 | tcp | the console only |

Everything else the switch binds stays inside that container's own network
namespace, so it cannot collide with the old `telno-terminals` container on 5060
or on the RTP range. That is the trade: the preview proves sign-in, database,
console, directory and API; handset registration, carrier calls, audio and fax
are only provable at cutover, because they need 5060 and 10000–10100.

## Router forwards

What the router forwards to **192.168.1.53**. Give the host a DHCP reservation,
otherwise the forwards follow the address into whatever leases it next.

| Port | Proto | What it carries | Needed |
| --- | --- | --- | --- |
| 5060 | udp | SIP signalling for handsets and the carrier trunk | **required** |
| 10000–10100 | udp | RTP media, matching `rtp.conf` | **required** |
| 8080 | tcp | console, API and device provisioning | only when fetched from outside; TLS terminates in the proxy |
| 8089 | tcp | browser softphone SIP over WSS | only for softphones outside the LAN |

Never forward **5038** (AMI — it can command the switch) or **8088** (ARI). Both
are container-local by design. **5062/udp** is the SIP↔Cantus edge: it is LAN
only, and a handset on the LAN registers against 5060 rather than through the
edge's loopback address.

Measured on .53 at the cutover, so the forwards match what is actually bound:

| Listener | Answers | Role |
| --- | --- | --- |
| udp/5060 | `401 Unauthorized` to an unauthenticated OPTIONS | PJSIP — where handsets register |
| udp/5062 | `200 OK` to OPTIONS | SIP↔Cantus edge, LAN only |
| tcp/8080 | console and API | proxy, or LAN |
| tcp/8089 | browser softphone WSS | LAN, relayed same-origin |
| tcp/5038 | AMI | host only — never forwarded |
| tcp/8088 | ARI | host only — never forwarded |

## 1. Preflight (on .53)

- Docker Engine + Compose v2.
- These host ports free: 8080, 8081 (preview), 8088, 8089, 5038/tcp,
  5060/udp, 10000–10100/udp. Check before touching anything:

  ```bash
  ss -lntup | grep -E ':(8080|8081|8088|8089|5038)\b|:(5060|1000[0-9]|10100)\b'
  docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}' | grep -i telno
  ```

- NAT forwards for 5060/udp and 10000–10100/udp already point at .53 from the old
  app; leave them alone.
- The reverse proxy has a host for `telno.innotel.site` (and, for a preview,
  `telno-new.innotel.site`).

## 2. Checkout and files

```bash
git clone --branch archive/local-main-2026-10-29 https://github.com/innotelinc/telno.git /opt/telno-src
cd /opt/telno-src && git checkout 368a013

mkdir -p /opt/telno-deploy && cd /opt/telno-deploy
cp <this repo>/deploy/telno/docker-compose.53.yml .
cp <this repo>/deploy/telno/docker-compose.53-preview.yml .
cp <this repo>/deploy/telno/env.53 .env
chmod 600 .env
# The compose build context. At cutover /opt/telno was the old app and stayed
# put; today it is the live deployment directory (see the top of this file).
echo 'TELNO_SRC=/opt/telno-src' >> .env
```

The compose files stay outside the checkout so a `git pull` never touches them.

`env.53` is already the .53 answer: `PUBLIC_URL=https://telno.innotel.site`,
`TELNO_PORT=8080`, `ASTERISK_EXTERNAL_ADDRESS=192.168.1.53`, **Cantus off**
(`CANTUS_ENABLED=false`, no host, no SIP edge — there is no gateway on this LAN
and Cantus puts fax out of scope), and **T.38 off** (`FAX_T38=false`) because
VoIP.ms answers a T.38 renegotiation with 488 and there is no mid-call fallback.
No secret is in it: session/AMI keys generate on the volume, and VoIP.ms, Stripe
and LLM keys belong in Settings → Vault.

## 2a. Images: branch builds from CI, patched builds from here

`.github/workflows/image.yml` in the telno repo builds on a runner and pushes to
GHCR; the host only pulls. The builder on .53 stalls (base-image metadata for the
full build, a two-file layered build and `docker commit` all hang), and the
Asterisk compile is 30–60 minutes even where it works, so a branch tag is pulled
rather than built. A patched checkout is the exception: the Asterisk layers are
cached, so `docker build` takes minutes, which is how the 2026-11-29 tags were
made (see the top of this file).

| Tag | Written by |
| --- | --- |
| `ghcr.io/innotelinc/telno:feature-onboarding-email-edit` | each push to that branch |
| `ghcr.io/innotelinc/telno:sha-<short>` | that exact commit |
| `ghcr.io/innotelinc/telno:latest` | `main` |

The package is private, so the host logs in once with a token that can read
packages (the host's `gh` login already has that scope):

```sh
gh auth token | docker login ghcr.io -u innotelinc --password-stdin
```

A deploy is then a pull and a recreate; `build:` in the compose file stays only
as a fallback for a host with a working builder:

```sh
docker compose -f docker-compose.53.yml pull
docker compose -f docker-compose.53.yml up -d
```

`/root/switch-to-ci-image.sh <image:tag>` does that with a health check and puts
the previous image back if the platform does not come up. The branch tag moves on
every push — set `TELNO_IMAGE` to a `sha-<short>` tag to pin one build.

## 3. Build (once, for both files)

```bash
cd /opt/telno-deploy
docker compose -f docker-compose.53.yml build
```

## 4. Optional: dry run beside the old app

```bash
docker compose -f docker-compose.53-preview.yml up -d
curl -fsS http://127.0.0.1:8081/api/healthz
docker compose -f docker-compose.53-preview.yml exec telno cat /data/first-run-password.txt
```

Point `telno-new.innotel.site` at `http://192.168.1.53:8081`, sign in, and walk
the console. When done:

```bash
docker compose -f docker-compose.53-preview.yml down -v
```

`-v` is safe **here only** — these are the preview volumes, not the cutover ones.

## 5. Cutover

Stop the old app without removing it, so rollback is a `docker start`:

```bash
# 1. free the name and the port. The rename does not preserve the container:
#    compose adopts it by its project labels and recreates it. The volume and
#    telno:latest are what make §6 possible.
docker stop telno
docker rename telno telno-legacy

# 2. hand the shared volume to the image's uid (it was written by uid 1000)
docker run --rm -v telno_telno-data:/d alpine:3.20 chown -R 999:999 /d

# 3. start the switch
cd /opt/telno-deploy
docker compose -f docker-compose.53.yml up -d
docker compose -f docker-compose.53.yml ps
curl -fsS http://127.0.0.1:8080/api/healthz
```

Then point `telno.innotel.site` at `http://192.168.1.53:8080` on the proxy host —
which is not .53, so this needs access to that machine — and take the generated
owner password:

```bash
docker compose -f docker-compose.53.yml exec telno cat /data/first-run-password.txt
```

Verify, in this order:

1. sign in, then set your own password (that deletes the generated file);
2. an extension registers as `sip:<extension>@192.168.1.53` (5060/udp);
3. a browser softphone call has audio both ways (8089 + RTP);
4. a desk phone fetches its config by MAC and registers;
5. a fax in and out with `FAX_T38=false`;
6. a call record appears in the console.

### Handset settings (2026-11 cutover)

The three stock handsets enrolled in this deployment. These are the settings they
were given by hand during the cutover, while the profiles still named the edge's
loopback address.

| Device | LAN address | MAC | Extension | Line |
| --- | --- | --- | --- | --- |
| Yealink T54W | 192.168.1.10 | 80:5E:0C:37:0B:51 | 101 | Account 1 → Register |
| Grandstream HT802 | 192.168.1.45 | C0:74:AD:3E:D8:20 | 102 | FXS Port 1 (fax machine) |
| Grandstream DP750 | 192.168.1.5 | C0:74:AD:39:07:06 | 103 | Account 3, SIP Profile 1 |

Identical on all three:

```
SIP server / registrar : 192.168.1.53
Port                   : 5060
Transport              : UDP
Auth ID                : the extension (same as the user ID)
Password               : that extension's secret — the <secret> element of
                         /provision/terminal/<mac>.xml for the device
Codecs                 : PCMU first, then PCMA
DTMF                   : RFC 2833
STUN / outbound proxy  : none — all three are on the LAN
Registration expiry    : 300 s
```

Per device:

- **T54W.** Account 1 only. Account 2 has to stay cleared: it held a second copy
  of `102` aimed at the previous PBX, which duplicates the ATA's extension and
  rings the desk phone on faxes.
- **HT802.** Port 1 only, Port 2 inactive. The unit's admin password was reset
  during the cutover; the console's ATA page reads the same value from
  `ATA_PASSWORD`, so set it there (Settings → Vault) before expecting that page
  to work.
- **DP750.** SIP server and outbound proxy both point at `192.168.1.53:5060`.
  Accounts 1 and 2 — the previous PBX's 301 and 302 — were cleared. Account 3
  carries `103` on SIP Profile 1.

A reconfigured base only re-registers on reboot or at the end of its registration
window, so a handset showing the new server but *not registered* is waiting, not
failing. Prove the credentials independently before chasing the phone: a
REGISTER with the extension's secret from any machine on the LAN answers `401`
and then `200 OK` under digest.

### What a profile hands a handset

Two different facts were tangled here, and they belong in different places:

| Fact | Where it lives |
| --- | --- |
| Which address a handset registers against | the app's profile generator: `PROVISIONING_SIP_DOMAIN`:`PROVISIONING_SIP_PORT` while Cantus is off, `CANTUS_SIP_EDGE` while it is on |
| That the call bridges to Cantus, and that fax is out of scope | the app's profile generator, emitted only while `CANTUS_ENABLED=true` |
| Whether Cantus is running at all, and what the edge is called | this deployment's `.env` |

So `CANTUS_SIP_EDGE` stays what its name says — the SIP↔Cantus edge — and is
empty on an Asterisk-only deployment. It is not a way to point handsets at the
switch's own socket: doing that made every profile claim a Cantus bridge to
`7443`, a port nothing was listening on, and repeat a fax caveat that only holds
over Cantus. Nor is the edge's loopback default (`127.0.0.1:5062`) an answer — a
handset given it registers to itself, which looks exactly like a registration
that never happens.

That profile change is in the app, which is a separate repository, so it travels
with this deployment as a patch:

```bash
cd /opt/telno-src
git apply <this repo>/deploy/telno/patches/0001-profile-sip-server-and-fax-facts.patch
```

With Cantus off a profile now says what is true:

```xml
<sip role="handset">
  <register>sip:192.168.1.53:5060</register>
  <transport>udp/5060</transport>
  <fax>supported-over-sip</fax>
</sip>
```

With `CANTUS_ENABLED=true` and an edge set, it gains
`<bridged-to>cantus://…:7443</bridged-to>` and flips `<fax>` to
`unsupported-on-cantus`. The compat file's `P47` follows the same rule.

### Vendor configs a stock phone parses

`telno` (JSON) and `terminal` (our XML) are the profiles this platform writes;
a stock handset parses neither. Two vendor serializers exist for exactly that,
chosen per device and never served unless asked for by name:

| `format` | File | What it carries |
| --- | --- | --- |
| `yealink` | `.cfg` | `account.1.*` (user, auth name, password, `sip_server.1.address` and `.port`) plus `device.checkin.url` / `.token` / `.interval` |
| `grandstream` | `.xml` | the `<gs_provision>` document: `P35`/`P3`/`P47`/`P40` for the line, `P140`/`P141`/`P142` for the check-in |
| `compat` | `.xml` | the same Grandstream document, under its older name |

Both are reachable two ways, with the same MAC rule — an unknown MAC is a 404,
so extensions cannot be enumerated:

```bash
# The console, per device
curl -X GET 'https://telno.innotel.site/api/estate/devices/<id>/provisioning?format=yealink'
# The phone itself, at boot, with no session
curl -i http://192.168.1.53:8080/provision/yealink/c074ad3ed820.cfg
```

The check-in token in the file is the only copy: fetching the config rotates it,
so the file a phone already downloaded stops working when a new one is issued.
`POST /api/devices/heartbeat` with `x-device-token: dv_…` is what moves
`last_seen_at`; nothing else fakes liveness.

Confirm what a handset would actually pull:

```bash
curl -s http://127.0.0.1:8080/provision/terminal/805E0C370B51.xml | grep -A4 '<sip'
```

Fetching a profile rotates that device's check-in token; it never changes the
line's secret, so a handset already registered keeps working.

### Numbers: typed in, or pulled from the carrier

Numbers can still be entered by hand — that path is unchanged, and the app never
needs a carrier to work. What was missing is the other direction: a DID bought in
the VoIP.ms portal, or bought before the platform was pointed at the carrier,
existed there and nowhere in the `numbers` table, so it could not be routed,
billed or released from the console. `GET /provider/voipms/inventory` has always
reported those as `unknownLocally`; it now has a companion that records them.

```bash
# Requires the VoIP.ms API username/password to be set on the platform.
curl -s -X POST https://telno.innotel.site/provider/voipms/inventory/import \
  -H "authorization: Bearer $TELNO_TOKEN"
# { "held": 4, "imported": 3, "numbers": ["+1..."], "skipped": 1, ... }
```

It is idempotent: a number already present is skipped and left exactly as it is,
including one an operator typed in by hand. The one exception is a row marked
released that the carrier still holds and bills — that row is restored
(`released_at` cleared, status active, billing date refreshed, original
`rented_at` kept), because a released flag on a line that is still invoiced leaves
it unroutable and paid for. Those come back as `restored` / `restoredNumbers`
rather than as imports.

No rental charge is recorded for imported rows — that rent was incurred outside
this ledger — so billing starts with the next sweep. Safe to run from a timer if
the carrier is where numbers are actually bought.

### Device console logins

A device record can now hold the login for the device's own web console, so it is
found against the hardware instead of in someone's notes. The password is stored
but never returned: reads report `consoleUser` and `hasConsolePass`.

```bash
curl -s -X PATCH https://telno.innotel.site/estate/devices/<id> \
  -H "authorization: Bearer $TELNO_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"consoleUser":"admin","consolePass":"<the password on the device>"}'
```

The Estate section drives it: each device row has a lock action that opens the
login for that device, the row shows the username once one is saved, and the
password field starts blank because the API never sends it back.

The rest travel as patches, in order:

```bash
cd /opt/telno-src
git apply <this repo>/deploy/telno/patches/0002-device-console-login.patch
git apply <this repo>/deploy/telno/patches/0003-import-purchased-dids.patch
git apply <this repo>/deploy/telno/patches/0004-estate-console-login-ui.patch
git apply <this repo>/deploy/telno/patches/0005-vendor-provisioning-configs.patch
git apply <this repo>/deploy/telno/patches/0006-scif-app-bound-domains.patch
git apply <this repo>/deploy/telno/patches/0007-modal-focus-keeps-caret.patch
git apply <this repo>/deploy/telno/patches/0008-release-from-customer-not-from-carrier.patch
git apply <this repo>/deploy/telno/patches/0009-repair-a-number-row.patch
git apply <this repo>/deploy/telno/patches/0010-image-installs-trace-arm.patch
git apply <this repo>/deploy/telno/patches/0011-loud-undecryptable-secret.patch
```

There is no `0012`. The file left uncommitted in `/opt/telno-src` on 2026-11-29
was the dialog half of 0008 — the same hunks 0008 already carries — so a second
patch would only be a duplicate that `git apply` refuses. It was committed in
that tree instead (`efb49a0`), and two stray `Softphone.jsx.bak-*` files were
removed with it.

### Releasing a number, and deleting it at the carrier

These are two different actions and 0008 is why. `DELETE /provider/voipms/numbers/:value` used to
cancel the DID at VoIP.ms and retire the row, so the only way to take a number off one customer for
another was to destroy it. It now releases: `account_id` goes NULL, any extension pointing at the
number is detached, and the months after this one move off the customer's bill onto the platform's
unassigned cost (voiding them would hide rent we still pay, and the per-number-per-month unique key
would stop the sweep recording those months again). `released_at` stays NULL **on purpose** — that
column records "no longer held at the carrier", and a released number is still held and still billed
to us. It can be put on another customer's line immediately.

Cancelling at the carrier is the separate, explicit route: `DELETE /provider/voipms/numbers/:value/carrier`.
It refuses while a customer still holds the number (release first) and otherwise does the old
behaviour — cancel at the carrier, then `status='retired'` and `released_at` stamped. The number
dialog's buttons follow the same split: **Release from customer** and **Delete at carrier**,
with a **Held by** row saying which of the two has happened.

That dialog half of 0008 was applied to `/opt/telno-src` by `7cbc62a` along with
the server routes, but the commit took only the server files; the `web/src` half
stayed in the working tree until 2026-11-29, when it was committed there as
`efb49a0`. The tree is now clean, and re-applying 0008 to it fails on hunks that
are already present — expected, not a bad patch.

### A number row with the wrong digits

`scripts/repair-number.mjs` (0009) rewrites one row from an authoritative number, so `e164`,
`national` and `country` cannot disagree afterwards, re-stamps that row's `number_charges`, takes a
backup of the database file and refuses to merge into an e164 another row already owns. It is a dry
run unless `--apply` is passed:

```bash
docker exec telno node scripts/repair-number.mjs num_9738d54bb1ef +14132642700
docker exec telno node scripts/repair-number.mjs num_9738d54bb1ef +14132642700 --apply
```

### A stored secret that cannot be decrypted

`getSecret()` returns `''` for a vault row it cannot open with the current `SESSION_SECRET`.
That is the right default — a rotated key must not take the console down — but it made three
different situations look identical: a fresh install, a rotated `SESSION_SECRET`, and a
database copied from another install. The console reported VoIP.ms as `not_configured` and
told the operator to enter credentials the database already held.

Patch 0011 adds `secretState(name)` and `unreadableSecrets()` to `src/lib/vault.js` (`getSecret`
now logs at `error` rather than `warn`) and gives the carrier the missing distinction. An
unreadable vault entry with no environment fallback is `code: "secret_unreadable"`, and every
write path refuses with 409 instead of acting as if the provider were unset:

```
GET  /api/provider/voipms          200  configured:false, error/code "secret_unreadable",
                                        unreadableSecrets ["VOIPMS_API_USERNAME","VOIPMS_API_PASSWORD"],
                                        message: "… stored in the vault but cannot be decrypted with this
                                        SESSION_SECRET. Re-enter them in Settings -> Numbers from VoIP.ms."
POST /api/provider/voipms/numbers  409  secret_unreadable  details.secrets [ … ]   (before any carrier call)
```

The environment stays a real fallback: with `VOIPMS_API_USERNAME` and `VOIPMS_API_PASSWORD` set
in `.env`, unreadable vault copies block nothing, so a deployment that fills them there is
unaffected. Deployed as `telno:2026-11-29-p0011b-loud-secret` — that `b` matters, because the
first build (`…p0011-loud-secret`) carried the same change with mis-encoded arrows in the message.

### The SCIF app cannot reach the platform

`native/capacitor.config.json` sets `limitsNavigationsToAppBoundDomains`, and WebKit honours it for
every request the page makes, not just navigation. Without a matching `WKAppBoundDomains` entry in
`Info.plist`, `/api` calls are refused while the page itself still renders — which surfaces in the
app as **"Cannot reach the platform. Is the container running?"** while the same URL works in Safari.

Patch 0006 adds the key to `Info.additions.plist` (merged into `Info.plist` by
`native/scripts/ios-prep.mjs`) and makes `npm run origin` rewrite it, so the origin and its
app-bound domain cannot drift apart:

```bash
cd native
npm run origin -- https://telno.services   # sets server.url, allowNavigation and WKAppBoundDomains
npm run ios                                 # re-cut the project; a config change needs a rebuild
```

After a rebuild the app must be reinstalled on the phone: `WKAppBoundDomains` is read from the app
bundle, so an old build keeps the old list.

The 0002 patch adds the two columns to `devices` in place (`ALTER TABLE`), so an
existing estate keeps its rows; nothing else needs migrating.

## 6. Rollback

Any time before the volumes are deleted:

```bash
cd /opt/telno                                     # the live compose (see the top)
docker compose down                               # container gone, volumes kept
# On cutover day this was: cd /opt/telno-deploy && docker compose -f docker-compose.53.yml down
docker run --rm -v telno_telno-data:/d alpine:3.20 chown -R 1000:1000 /d

# The old container was recreated by compose, so rebuild it from the image it
# still has. This is the config the cutover replaced, captured by docker inspect.
docker run -d --name telno --network host --restart unless-stopped \
  -v telno_telno-data:/data \
  -e HOST=0.0.0.0 -e PORT=8080 -e NODE_ENV=production \
  -e NODE_OPTIONS=--max-old-space-size=256 \
  -e TELNO_DB=/data/control-plane.db \
  -e TELNO_ADMIN_USER=admin -e TELNO_ATA_USER=admin \
  -e TELNO_CANTUS_DIR=/app/vendor/cantus \
  -e TELNO_VOICE_PORT=7443 -e TELNO_PERL=perl \
  -e TELNO_TRUSTED_NETWORKS=127.0.0.1/32,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16 \
  telno:latest

# The image above is a placeholder too: `telno:latest` is not on the host any
# more. Use a tag `docker images | grep telno` shows that predates the cutover.
# And /opt/telno no longer holds the old compose: `docker compose up -d` there
# starts the current app, not the old one.
```

Point the proxy back at the old app. **Never** `down -v` here: it deletes the
database, recordings, spool and the generated secrets.

Keep `telno-data`, `telno-asterisk` and `telno-spool` for 30 days after a
rollback, and copy one archive out of `/data/backups` (daily, seven kept) to a
machine that is not .53.

## Known edges

- **uid 999.** The image runs unprivileged, and the volume it reuses on .53 is
  owned 1000:1000 by the control-plane build. The `chown` in §5 is not optional,
  and rollback reverses it — the entrypoint names the command rather than failing
  obscurely.
- **TLS.** Session cookies are secure, so a production boot refuses an `http`
  public URL on a real hostname. Terminate TLS in the proxy; do not set
  `ALLOW_INSECURE_PUBLIC_URL`.
- **AMI is exposed** on host networking (`bindaddr = 0.0.0.0:5038`). Firewall it
  to 127.0.0.1 and the proxy — it is the interface that can command the switch.
- **Cantus** stays off until a gateway exists on the LAN, and `CANTUS_SIP_EDGE`
  stays empty until one does: it names the edge, and a profile only claims a
  Cantus bridge while `CANTUS_ENABLED=true`. Until then handsets register against
  `PROVISIONING_SIP_DOMAIN`, so switching to Cantus is a change of two values in
  `.env`, not an edit to every handset.
- **Fax** is a call on the switch. T.38 stays off for VoIP.ms; a fax behind an
  analog adaptor on Cantus would need its own SIP path.
- **First build is long and online.** It downloads the Asterisk tarball and
  compiles it; a blocked registry is handled with the `NODE_IMAGE` /
  `SWITCH_IMAGE` build args, and `ASTERISK_VERSION` pins the tarball.
