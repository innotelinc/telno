# Asterisk Console

A modern, all-in-one administration console for Asterisk — a clean-room reconstruction of the
FreePBX 17 admin UI, with **no PHP**, no module marketplace, and no external services. It ships as a
single Docker container.

```
export ADMIN_PASSWORD='choose-a-long-password'   # the only source of the first admin password
docker run -d --name asterisk-console -p 8080:8080 \
  -v pbx-data:/data -e ADMIN_PASSWORD \
  --restart unless-stopped asterisk-console
```

Open <http://localhost:8080> and sign in as `admin` (or `ADMIN_USER`). `ADMIN_PASSWORD` is the only
source of the bootstrap password: without it the app waits for the first-run setup screen, and a
short password aborts startup rather than creating a weak account.

Once the administrator exists the setup wizard opens: name the PBX, optionally link Asterisk over
AMI, and create the first extension. Nothing is seeded, so an install that skips the wizard is
simply empty rather than full of sample extensions.

### Letting the wizard install Asterisk

The Asterisk step offers two paths: connect to a PBX you already run, or install one. The install
path picks one of the long-term-support lines — **22 LTS** (recommended, 22.12.0) or **24 LTS**
(24.0.0) — each shown with its upstream security-support date, and starts
one container from `andrius/asterisk:<version>`. Those tags are rolling builds and can lag the
release they name; `asterisk/Dockerfile` compiles the current one, and the installer prefers a
locally built `asterisk-console/asterisk:<release>` image when the host has one. The installed
version is named in the wizard — including a line the picker no longer offers — and re-running it
from Settings switches the engine to another line while keeping the configuration and the AMI
secret.

- `/etc/asterisk` is this console's own `<data>/pbx` directory, so *apply to disk* writes the files
  the running Asterisk reads;
- the AMI account is generated (user `console`, random secret) and restricted to private address
  ranges;
- the container joins the console's Docker network as `asterisk`, so AMI is reached by alias and no
  AMI port is published;
- SIP and the RTP range are published one-to-one on `pbx_sip_port` and `pbx_rtp_start..end`
  (Settings → Asterisk), matching the transport and `rtp.conf` the console generates.

Where the rolling tag is behind — 24.0.0 shipped on 5 November 2026 while `24-rc` still carried
rc3 — compile the release the wizard names. It prints the command under *Build Asterisk … from
source*; the same thing by hand is:

```sh
docker build -t asterisk-console/asterisk:24.0.0 \
  --build-arg ASTERISK_VERSION=24.0.0 asterisk
```

That image runs as uid 1000, the uid the console writes its configuration with, and carries no
configuration of its own: the console still mounts `<data>/pbx` at `/etc/asterisk`.

Reinstalling keeps the configuration files and the AMI secret. Installing needs the Docker socket,
which is host-root-equivalent access, so it is opt-in:

```sh
docker run -d --name asterisk-console -p 8080:8080 \
  -v pbx-data:/data \
  -v /var/run/docker.sock:/var/run/docker.sock \
  --group-add "$(stat -c %g /var/run/docker.sock)" \
  asterisk-console
```

Where a platform refuses both the bind mount and `--group-add` (Coolify's API does), run a socket
proxy on the console's own network and point the console at it — no host socket in the web app:

```sh
docker run -d --name docker-socket-proxy --restart unless-stopped --network coolify \
  -e CONTAINERS=1 -e IMAGES=1 -e NETWORKS=1 -e POST=1 -e INFO=1 -e VERSION=1 -e PING=1 \
  -e ALLOW_START=1 -e ALLOW_STOP=1 -e ALLOW_RESTARTS=1 -e EXEC=0 -e VOLUMES=0 \
  -v /var/run/docker.sock:/var/run/docker.sock:ro tecnativa/docker-socket-proxy:latest
docker run -d ... -e PBX_DOCKER_HOST=tcp://docker-socket-proxy:2375 asterisk-console
```

The console reads `PBX_DOCKER_HOST` (falling back to `DOCKER_HOST`). Use the
prefixed name on a platform that exports `DOCKER_HOST` to its own builder:
Coolify passes it into the image build, where the CLI then tries to reach the
docker daemon through it and the build fails.

Without a Docker endpoint the wizard prints the exact `docker run` — and an equivalent compose file — for
the chosen version. Both mount `PBX_DIR`, the host path of this console's data directory, and the
AMI account plus base configuration are written before the command is shown, so the Asterisk it
starts is usable as-is: fill in the host, press *Test connection*, and continue.

---

## What was observed

The source system was inspected through REA over the live Chrome DevTools Protocol session
(`list-browser-targets` → `inspect-web-page` on port 9222), not guessed from screenshots.

| Observation | Evidence |
| --- | --- |
| Target: `FreePBX Administration`, `https://voice.innotel.us/admin/config.php` | target list, `target_id AE3928…` |
| Version string `17.0.33.4` (asset query strings) | 32 recorded resources |
| UI stack: Bootstrap 4.6.1, jQuery 3.6.0, Font Awesome 4.7, notie, bootstrap-select, bootstrap-table, jQuery UI 1.13.2, Typeahead, CanvasJS, Packery + Draggabilly | resource inventory |
| Layout: top navbar (hamburger, brand image, two collapsible nav levels), left module sidebar, dashboard widget grid, Sangoma/GPL footer | DOM tree (1,293 nodes) + accessibility tree (540 nodes) |
| Navigation: 5 groups — Admin, Applications, Connectivity, Reports, Settings | accessibility roles `button expanded=false` |
| **84 modules** reachable via `config.php?display=…` | 192 DOM URLs, de-duplicated |
| Global search cached in `localStorage` under `search&command=global` keys | storage key names (values redacted) |
| Dashboard widgets: Asterisk, Uptime, CPU, Memory, Disk, Network, `eth0@if77` | accessibility node names |

The compiled theme stylesheet is auth-gated (`302`), so colours and spacing were **not** copied.
The visual language here is a deliberate new design; the *structure* (groups, modules, dashboard
widgets, two-level nav) preserves what the target actually does.

Inferences, kept separate from observations: the nav is a collapsible sidebar rather than a
mega-menu (inferred from `aria-expanded` buttons wrapping nested `<ul>` lists), and the dashboard
is a draggable widget board (inferred from Packery/Draggabilly and per-widget toggle buttons).

---

## What this build does

### 1. No PHP, modern interface

Node 24 + Express serving a React 18 SPA. Server-rendered PHP templates, jQuery DOM mutation and
the `lessphp` runtime compiler are gone. Assets are content-hashed and immutable-cacheable; the
whole client is ~253 kB (73 kB gzipped).

### 2. Robust interface

- Schema-driven modules: one declaration drives DDL, validation, CSV, config generation and UI.
- Real form validation with friendly errors (`Display name is required`), unique-constraint
  handling (409), optimistic UI refresh, debounced search.
- Keyboard command palette (`Ctrl/⌘ K`), collapsible nav with persisted state, light/dark theme,
  responsive drawer under 1024 px, print styles.
- Accessibility: focus-visible rings, ARIA dialogs, labelled controls, tabular numerals, no
  colour-only status (every dot is paired with text).
- Toasts, confirm dialogs, empty states, skeleton loaders, and per-module JSON hints.

### 3. New features (not in the original)

| Feature | Why it matters |
| --- | --- |
| **Dialplan tracer** | Shows step by step how a dialled number resolves (extension → queue → feature code → blacklist → outbound pattern) before placing a call. |
| **Live channel monitor** | Server-Sent Events stream of active calls, queue waits and talk duration. |
| **Generated-config viewer** | Every file is previewed with syntax colouring, line counts, warnings, copy/download, and an explicit *apply to disk* step. |
| **CSV import/export** | Extension bulk load upserts by extension number; exports exclude secrets. |
| **Audit log** | Every mutation, login, settings change and config write, with actor and IP. |
| **Scoped API tokens** | 192-bit random, SHA-256-hashed, shown once and sent as `Authorization: Bearer …`; requests run with the token's `readonly` / `operator` / `admin` scope and are logged. |
| **Config warnings** | e.g. flags `chan_sip` extensions as deprecated, missing SIP secrets. |
| **Host telemetry** | Uptime, load, memory and storage on the dashboard and system page. |

### AI recordings and music on hold

Recordings and music-on-hold classes can be generated from text or from your voice. Everything
routes through one OpenAI-compatible gateway (set `OMNIROUTE_BASE_URL`, default
`https://gateway.innotel.us/v1`, and `OMNIROUTE_API_KEY`):

- **Recordings → Generate with AI**: text is rendered to `8 kHz mono WAV` by the TTS model
  (`AI_TTS_MODEL`, default `google/gemini-2.5-flash-preview-tts`), stored on the `/data` volume and
  added as a recording. **Record voice input** captures the microphone in the browser, converts it
  to WAV locally and transcribes it (`AI_STT_MODEL`) so you can dictate the script instead of typing.
- **New recording** offers all three ways at once: write it with AI, upload a file, or record it
  from the microphone. The same modal is reachable from any field that plays audio.
- **Music on Hold → Generate Jingle**: the model writes a one-line tagline from your brief, voices
  it, and mixes it over a synthesized music bed, then creates or updates the music class. Generating
  again **replaces** that class's audio instead of stacking a second Jingle in front of the first.
- **Announcements and IVR greetings** are recordings too, so their *Recording* field is the same
  control: pick an existing recording, hear it, or make one on the spot. **Upload** on a Recordings
  row replaces that recording's audio in place, keeping its name — every destination that points at
  it keeps working.
- **IVR menus are built, not typed.** Each entry is a key plus a destination chosen from what already
  exists (extensions, ring groups, queues, IVRs, announcements, voicemail, hang up…), with the type
  following automatically, the next free key suggested, and duplicate keys flagged. Every other
  destination field — inbound routes, time conditions, announcements — uses the same picker, so no
  number has to be remembered or typed.

Generated files live in `/data/media/moh/<class>` (hold music) and `/data/media/recordings`, and are
served to signed-in users at `/api/media/…` with a **Preview** action on each record.

You can also upload your own audio for a class (**Upload** on a Music on Hold row). Anything ffmpeg can
read — MP3, M4A/AAC, OGG/Opus, FLAC, 44.1 kHz stereo WAV — is converted to `8 kHz mono 16-bit PCM WAV`
first, so Asterisk always plays it, and a file that is already in that shape is stored untouched. The
Docker image ships ffmpeg; a local `npm start` needs `ffmpeg` on `PATH` (or `FFMPEG_PATH`) only when a
file actually needs converting. A conversion that runs past 30 seconds or 64 MB of output is killed,
so a malformed or very long file fails the request instead of holding it open. Uploading replaces the
class's own audio by default (the new file is written before the old one is removed), and deleting a
class removes only the files the console wrote — audio an operator added by hand, or another class's
files in a shared directory, is never deleted.

After a Jingle, upload or delete changes a class's audio, the console reloads `res_musiconhold.so` over
AMI so Asterisk plays the new files at once (the AMI user needs the `command` write class). The
response says whether that reload happened, and when AMI is not configured it says plainly that
Asterisk was not reloaded instead of implying the new audio is already live.

**Reload hold music** on the Music on Hold page asks for that same reload on demand, so files dropped
into a class directory by hand go live without generating a Jingle.

`docker-compose.yml` mounts the `pbx-moh` volume at both `/data/media/moh` and the stock Asterisk
hold-music path `/var/lib/asterisk/moh`, and `musiconhold.conf` names the stock path, so generated
hold music plays without a manual copy. With a plain `docker run`, add both mounts:

```
docker run -d --name asterisk-console -p 8080:8080 \
  -v pbx-data:/data -v pbx-moh:/data/media/moh -v pbx-moh:/var/lib/asterisk/moh \
  -e ADMIN_PASSWORD -e SESSION_SECRET asterisk-console
```

A class is only auto-filled when it still uses the stock `/var/lib/asterisk/moh` default: it moves to
the console's store and gets a generated bed when empty. A deliberately custom directory is never
rewritten or written into — the config page warns when it holds no readable audio.

The stock path is only written into `musiconhold.conf` when that directory really holds the class's
audio; an unmounted or empty `/var/lib/asterisk/moh` keeps the console store path and raises a config
warning instead of pointing Asterisk at silence.

**Upgrading:** hold music used to live inside `pbx-data`. The new `pbx-moh` mount would hide it, so
compose runs a one-off `moh-seed` service that copies `pbx-data/media/moh` into `pbx-moh` before the
app starts (a no-op once it has audio). On a plain `docker run`, the app keeps classes on the media
volume, logs the one-off copy to run, and any class still empty gets a generated bed:

```
docker run --rm --user root -v <data-volume>:/from:ro -v <moh-volume>:/to asterisk-console \
  sh -c 'cp -a /from/media/moh/. /to/'
```

### Fax, received and delivered

Fax used to be a separate service (Telno Faxline, its own app on `:4321` with its own database),
and nothing in the platform linked to it — which is why a fax went to nothing. It lives here now:
Asterisk is where T.38 actually terminates, and this console already owns the DIDs.

**The Asterisk side is generated, not hand-written.** A DID with **Takes fax** turned on gets its
own context in `extensions.conf`, and `from-trunk` sends that exact number to it before any route
pattern can claim it:

```asterisk
[fax-14155550100]
exten => s,1,NoOp(Inbound fax on 14155550100)
 same => n,Answer()
 same => n,Set(FAXOPT(ecm)=yes)
 same => n,ReceiveFAX(/var/spool/asterisk/fax/${UNIQUEID}.tif)
 same => n,System(/etc/asterisk/fax-post.sh 14155550100 "${FAXSTATUS}" ... )
 same => n,Hangup()
```

`res_fax` receives the pages, negotiating T.38 when the far end offers it and falling back to audio
otherwise — so `ReceiveFAX` is called with no options. (`c` and `l` look like gateway flags but are
res_fax's polling modes, which `ReceiveFAX` refuses outright with "does not support polling",
aborting every incoming fax.) `fax-post.sh` is generated beside the dialplan and posts the finished TIFF as the request
body to `/api/fax/inbound`, with the token read from `/etc/asterisk/fax-token` so it never appears
in `dialplan show` or an AMI trace. Mount `/var/spool/asterisk/fax` into the console container (or
point `FAX_CONSOLE_URL` at it) if the two run separately.

Proven end to end against Asterisk 20.6 with `res_fax_spandsp`: a `SendFax` over a SIP loopback into
the generated `from-trunk` entry produced `/var/spool/asterisk/fax/<uniqueid>.tif`, the generated
script posted it, and the inbox row's stored document hashed identically to the file Asterisk wrote
(`sha256 3b8698ce…`, 7 836 bytes).

- **DIDs → Takes fax** and **Fax destination**: one webhook URL per number. A number that takes fax
  but names no destination still records the fax, and reports it as undelivered with the reason.
- **Fax → Fax inbox** is the system of record. The row is written *before* delivery is attempted, so
  a webhook that is down or a relay that is misconfigured costs a delivery, never the fax.
- **Deliver again** retries a failed row once the destination or relay is fixed.
- The receiver posts what Asterisk produced:

```bash
curl -X POST http://127.0.0.1:8080/api/fax/inbound \
  -H 'content-type: application/json' \
  -H "x-fax-token: $FAX_INBOUND_TOKEN" \
  -d '{"number":"+14155550100","from":"+14155550199","pages":2,"document":"<base64 tiff>"}'
```

It answers `201` with the stored row and the delivery result, and accepts either JSON with the
pages base64 in `document` or the pages themselves as the body (`content-type:
application/octet-stream`, up to 12 MB) — the second is what the generated script uses, so a
four-page TIFF is not escaped through JSON. Until `fax_inbound_token` is set in **Settings → Fax**
the endpoint answers `401` to everyone; a signed-in operator may also post by session.

### Fax preflight

**Asterisk status → Fax preflight** asks the switch what it is missing, over AMI: `res_fax` plus a
technology module, the `fax-<did>` context for every fax DID, the post script's mode, the token
file, and whether the console answers at the configured URL. Checks that cannot be made say
`unknown` and name the command to run on the switch, rather than reporting success — the config
directory is only visible here when the console shares the volume. **Settings → Fax → Console URL**
is what the switch is told to post to; `127.0.0.1` only works when both run on one host.

The number, caller and page count travel as request **headers**, not query parameters: a caller ID
arrives as `+1 (413) 364-2700`, and an unescaped space or plus in a URL either breaks it or silently
changes the number the fax is filed under.

Webhook deliveries carry `x-fax-event: fax.received` and, when `fax_webhook_secret` is set,
`x-fax-signature: sha256=…`. That is the only transport: a hand-rolled SMTP client was removed
rather than shipped untested against real relays. A destination that wants the fax by email can
subscribe a webhook to a mail service.

### 4. Plug and play

```
cp docker-compose.yml .
ADMIN_PASSWORD='a-long-password' docker compose up -d
```

- First boot creates the admin from `ADMIN_PASSWORD` only — no default, no test credential. Without
  it you get the first-run setup screen; a password under 8 characters stops startup with a clear
  error before the server listens.
- A fresh install starts empty: no sample extensions, trunks or call records. The setup wizard,
  shown once the administrator exists and re-runnable from Settings, names the PBX, optionally
  links Asterisk over AMI (testing the credentials before saving them) or installs a chosen
  Asterisk version, and creates the first extension.
- Generated configuration now includes a PJSIP UDP transport and `rtp.conf`, so the files it writes
  bind a real SIP socket instead of leaving endpoints with nothing to register to.
- Point the console at Asterisk's AMI and the real thing takes over: with
  `ami_host` / `ami_port` / `ami_user` / `ami_secret` set (Settings → Asterisk), the console keeps one
  AMI session open, Asterisk's channel events feed the live channel list and `cdr_manager`'s `Cdr`
  events are stored as call records. The AMI user needs read classes
  `system,call,log,verbose,agent,user,config,reporting,cdr,dialplan` and write class `command` (for
  the hold-music reload). In the capstone stack that user is not a hand edit: `pbx/entrypoint-dograh.sh`
  renders `manager_console.conf` from `CONSOLE_AMI_SECRET` (the console's `ami_secret`) on every boot,
  includes it from `manager_custom.conf` and pins AMI to `127.0.0.1`; the `ami-bridge` socat sidecar
  shares the PBX network namespace to expose `freepbx:15038` to this container. Elsewhere, bind beyond
  `127.0.0.1`, permit that address, and either publish 5038 or use the PBX's container alias.
- Data lives in one SQLite file on the `/data` volume (WAL mode).
- No native modules, no build toolchain, no Redis, no MariaDB, no PHP-FPM.
- `HEALTHCHECK` hits `/api/health`; `SESSION_SECRET` makes sessions survive restarts.

### 5. Docker

Multi-stage build: Vite compiles the SPA, then a slim `node:24-alpine` runtime installs production
dependencies only, runs as the unprivileged `node` user, and serves API + SPA on port 8080.

### 6. All modules in one

The 84 observed modules are consolidated into **27 data modules** plus config, dialplan and
reporting surfaces. The **Module Registry** page lists all 84 with the module that now owns each
one's data, so nothing silently disappeared:

- Extension Manager + Custom Extensions + Follow Me → **Extensions**
- Inbound Routes / DIDs / DAHDI Channel DIDs → **Inbound Routes, DIDs, DAHDI**
- Ring Groups, Queues, Queue Priorities, IVR, Time Conditions/Groups, Announcements,
  Conferences, Paging, Parking, DISA, Misc Destinations → dedicated modules
- Voicemail + Voicemail Blast + Voicemail Admin → **Voicemail**
- Blacklist, Allowlist, Contact Manager, CID Lookup, Directory → **Blacklist, Allowlist, Contacts**
- Module Admin, Updates, Certman, Backup, PHP Info, Config Edit → replaced by built-in
  config generation, the registry page and the API

The one thing that cannot be carried over is PHP module code itself; equivalent behaviour is
implemented natively.

---

## Architecture

```
server/
  schema.js     entity + field declarations, nav, module registry  ← single source of truth
  db.js         node:sqlite DDL, migrations, demo seed
  auth.js       scrypt, HMAC sessions, CSRF, throttling
  asterisk.js   config generation, dialplan tracer, AMI client, telemetry
  index.js      REST API, CSV, SSE, static SPA
web/src/
  app.tsx       shell: sidebar, topbar, palette, theme, SSE
  lib/          api client, live context, UI kit + SVG charts
  pages/        dashboard, entities (generic CRUD), cdr, tools, admin, login
```

Adding a module: append an entry to `ENTITIES` in `server/schema.js` and an item to `NAV_GROUPS`.
The table, REST routes, CSV, form, list view and validation all follow automatically.

### API sketch

```
GET    /api/meta                       nav, entities, destinations, module registry
# Automation can authenticate with:  Authorization: Bearer ac_…
GET    /api/entities/:entity?q=        list + search
POST   /api/entities/:entity           create (operator+)
PUT    /api/entities/:entity/:id       update
DELETE /api/entities/:entity/:id       delete
GET    /api/entities/:entity/export.csv
POST   /api/entities/:entity/import    text/csv body
POST   /api/entities/music/:id/audio   raw audio body; converted to 8 kHz mono WAV (?append=1 to stack)
GET    /api/config[?write=1]           generated Asterisk files
POST   /api/tools/dialplan-test        {"number":"6000","callerId":"1001"}
GET    /api/dashboard | /api/cdr | /api/audit | /api/settings | /api/events (SSE)
```

### Generated configuration

`pjsip.conf`, `extensions.conf`, `queues.conf`, `voicemail.conf`, `features.conf`,
`musiconhold.conf`, `chan_dahdi.conf` (+ `sip_additional.conf` when legacy extensions exist), all
built from the database with `; Generated … do not edit` headers. Writing to disk is an explicit
admin action.

---

## Security

- scrypt password hashing; HTTP-only, `SameSite=Lax`, signed session cookies (Secure over HTTPS).
- Double-submit CSRF token required on every mutation.
- Roles: `admin` (everything), `operator` (data + config apply), `readonly` (no mutations, secrets
  redacted in responses).
- API tokens: 192-bit random values, only their SHA-256 digest is stored, scope-limited, revocable
  and recorded in `api_requests`. They are not cookie-bound, so they skip CSRF; cookie sessions still
  require it.
- Login throttling per client address+username; `login_max_attempts` sets the limit (default 8, `0`
  turns it off). The address comes from `X-Forwarded-For` only as far as `TRUST_PROXY` allows it to be
  believed: empty (the default) trusts loopback and the private ranges a proxy in front of the container
  has, and Express takes the rightmost entry it did not trust itself — so two clients behind one proxy are
  two buckets and a client cannot invent a prefix to get a fresh one. `TRUST_PROXY=0` trusts nothing
  (directly exposed), a number is a hop count, a list of subnets is used as given, `all` trusts every hop.
  Last-admin and self-delete protections are separate and always on.
- CSP, `nosniff`, `X-Frame-Options`, referrer policy, permissions policy.
- Parameterised SQL everywhere; identifiers quoted; secrets never returned to read-only callers.

## Verification performed

Built (`vite build`, 1,590 modules) and exercised against a live server: health, login, meta
(27 entities / 84 modules / 12 destination types), CRUD incl. duplicate → 409 and missing-field →
400, CSRF rejection → 403, unauthenticated → 401, role enforcement (operator blocked from
settings, allowed to create extensions), config generation with zero warnings and correct
`GotoIfTime`/queue/outbound/from-trunk output, dialplan traces (queue, emergency, outbound,
unmatched), dashboard metrics, CDR filters, CSV export, settings update, API-token issuance, audit
entries, SSE ticks, SPA shell + deep-link routing and asset content types.

A fresh install was exercised end to end against an empty volume: `needsSetup` before an
administrator existed, no rows in any module (no demo data), the wizard's state endpoint, an AMI
credential test that failed cleanly, extension creation with the wizard's payload, setup completion
marking `setupCompleted`, and config generation with six files and no warnings.

The Docker image was built and run as a non-root container against a fresh volume, and the browser
UI was exercised for sign-in, dashboard, the extension list and the create-extension form.

**Verified against a real PBX:** with a FreePBX/Asterisk 22 AMI link configured, the console logs
in over its persistent session, tracks live channels from Asterisk's channel events, and stores
the `cdr_manager` records Asterisk emits at hangup. The UI was not clicked through page by page.

## Limitations

- Asterisk is not bundled: this container manages configuration and state; point
  `ast_config_dir` at a shared volume (or mount it) and reload Asterisk after applying.
- No sample data ships. Live channels and call records come only from Asterisk over AMI
  (`cdr_manager`, enabled by default in FreePBX); with no AMI link the console reports no active
  calls and an empty call history. Records are de-duplicated on `uniqueid`, so a CDR Asterisk
  finalizes twice is stored once with its final duration.
- FreePBX `.conf` imports, commercial modules (endpoint manager, fax pro, etc.) and PHP hook
  modules are out of scope by design.
- Outbound fax is not part of this build. Receiving, per-number routing, the inbox and webhook
  delivery are; Faxline's composer and PDF document engine were not ported.
- Email delivery for received faxes is not implemented: there is no SMTP client in this build.
