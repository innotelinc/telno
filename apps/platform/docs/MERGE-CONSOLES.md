# Three apps, one repository, one container

Three products run today, each with its own login, its own deploy and its own
framework.

| Product | Where | Stack | Identity |
|---|---|---|---|
| Asterisk Console (`pbx.innotel.site`) | `.52`, Coolify container | Express + React + SQLite `console.db` | `users` rows, `ac_session` + `ac_csrf`, scrypt |
| Telno Console (`telno.services`, `telno.innotel.us`) | `.53`, compose | Fastify + React + SQLite `telno.db` | `accounts` rows, `telno_session` (signed JWT) |
| SCIF (`scif.innotel.tech`) | `.52`, compose | Node API + React + Postgres | `users` rows (salt + hash + wrapped key), JWT |

All four hostnames resolve to `73.68.203.71` and are vhosted by the openresty
front on `192.168.1.71`, so the single front door already exists. What is
missing is one repository, one container and one identity.

**What this is not.** The three applications are not being rewritten into one
program. Each keeps its framework, its routes, its process, its port and its
data store; nothing moves between Express, Fastify and SCIF's API. What changes
is where the code lives (one repository), how it ships (one image), how it runs
(one container with three processes), and who owns the password (telno).

## Decisions this plan assumes

The questions left open are settled here with the defaults that keep the least
existing work and the smallest blast radius.

1. **Existing users are migrated, then made to choose a password.** Console's
   `admin` and SCIF's `admin` / `dhunter` become telno accounts under the same
   handles. Each must set a new password at first sign-in; no old hashes are
   carried across.
2. **One database means one identity store.** Telno's `accounts` becomes the
   only place a password lives. Operational data stays put: calls and faxes in
   `telno.db`, PBX configuration and console rows in `console.db`,
   contacts/messages and per-user key material in SCIF's Postgres. Merging three
   schemas into one file buys nothing and would move SCIF's device cryptography
   for no reason.
3. **One container means one image running three processes**, under supervisord
   — which the telno image already uses for Asterisk. Each app stays the app it
   is: its own framework, its own routes, its own port, its own tests. Nothing
   is ported between Express, Fastify and SCIF's API.
4. **`telno.innotel.us` becomes the console's canonical host.**
   `pbx.innotel.site` redirects for one release, then retires.

## Stage 0 — foundations (done)

- Telno answers credentialed CORS for `capacitor://localhost`, with the
  cross-site mutation guard that replaces the protection `SameSite=Lax` gave
  the cookie — verified on the public host, including a live
  `SameSite=None; Secure` login.
- The telno image can only be built by `deploy/build.sh`, which names the tag
  after the commit. Neither compose file can build, so nothing can retag a
  running image.

## Stage 1 — one identity store

Sign in once at telno, arrive in console and SCIF without a second form.

- `accounts` gains `handle` (unique, the console/SCIF username) and an
  `account_links(app, local_user_id, account_id)` table.
- Telno grows `GET /api/auth/me` and `POST /api/auth/exchange`, plus
  `GET /api/auth/authorize?app=&return=` issuing a single-use, 60-second code
  for a signed-in session.
- Console and SCIF stop asking for a password: their `/login` redirects to
  telno's `/login?return=…`, and on return each app POSTs the code to
  `/api/auth/exchange` server-to-server over the LAN and sets its own session
  cookie from the answer. Everything else in those apps is untouched.
- Why exchange, not one shared cookie: `innotel.site`, `innotel.tech` and
  `telno.services` are three registrable domains. No cookie spans them, so the
  credential is handed over once per app.
- Revocation is telno's `token_version`: bumping it fails every app's next
  `verify`.

**Exit criteria:** one sign-in reaches all three; revoking in telno ends all
three sessions; no console or SCIF form asks for a password.

## Stage 2 — one repository, one image

- `innotelinc/console` and `innotelinc/scif` are imported as `apps/console/` and
  `apps/scif/` with history (`git subtree`). Nothing is rewritten: each keeps its
  server, entry point, ports and test suite, and the only edit to their code is
  the auth exchange from stage 1, plus `packages/auth/` holding the client both
  share.
- The Dockerfile gains a combined target: telno as today, console on 8082, SCIF
  API on 8083 — three supervisord programs in one image, each app with its own
  named volume so existing data is reused, not copied.
- CI builds through `deploy/build.sh`; the image carries the commit label
  exactly as the telno image does now.
- Each app keeps its own health endpoint, so the container's health is three
  checks, not one.

**Exit criteria:** one image runs all three against copies of the real databases
on this host; each app's suite still runs from the repository; stopping one
process does not take the others down.

## Stage 3 — data, and the switch question

- Backfill `account_links` for console users (SQLite `users.id`) and SCIF users
  (uuid) by handle. Rows without an account are listed, not guessed.
- **Check how SCIF wraps private keys before this stage.** If the wrapping key is
  derived from the password, a forced reset breaks every existing device's key
  material and must unwrap and rewrap first. If it is derived from a per-user
  secret in Postgres, the reset is free.
- Asterisk: the console manages the PBX on `.52` while telno's image starts its
  own Asterisk. One container cannot host both switches, so the image keeps
  telno's and the console must point at the same AMI endpoint. Confirm which
  switch holds the live extensions before cutover.

**Exit criteria:** every pre-existing row maps to exactly one account and counts
match per app; a fax, a call and a PBX config write all succeed through the
combined image.

## Stage 4 — cutover and rollback

- Deploy the combined image on `.53`; `.71` vhosts move from three backends to
  the one container's three ports, one hostname at a time — telno first (already
  there), then SCIF, then console.
- Rollback per hostname: the current images stay tagged (`telno:2026-11-30-6e5054e`,
  console `06d862b`, scif-api as built) and a vhost reverts by editing one proxy
  line.
- Retire the Coolify console app and the SCIF compose project after two clean
  weeks.

**Exit criteria:** all four hostnames answer from the one container; CORS
preflight and the cross-site guard still hold; old containers stopped but their
volumes intact.

## Risks worth naming

- **Three CSRF models.** Console double-submits `x-csrf`, telno guards by Origin,
  SCIF leans on SameSite. Stage 1 makes every mutation pass the same origin
  guard; the console's token becomes redundant and should be removed then, not
  before.
- **Two Asterisks.** The one decision that can break live telephony.
- **Forced resets versus key material.** See stage 3.
- **Coolify versus compose.** The console deploys via Coolify; the combined image
  does not. Cutover moves it to compose, and the Coolify app is deleted only
  after the rollback window.
- **One image, one blast radius.** Three products now restart together. Each
  keeps its own health endpoint and the vhosts are switched one hostname at a
  time, so a bad build is rolled back per product rather than all at once.

## Rough size

Stage 1 is the bulk of the thinking and little code (a week). Stage 2 is
packaging, not porting (days). Stage 3 depends on the key-wrapping answer (days
to a week). Stage 4 is an afternoon plus a week of watching. Nothing starts
until stage 1's exchange flow is reviewed, because every later stage assumes it.
