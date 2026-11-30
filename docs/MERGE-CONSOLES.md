# Merging the three consoles into telno

Three products run today, each with its own login:

| Product | Where | Stack | Identity |
|---|---|---|---|
| Asterisk Console (`pbx.innotel.site`) | `.52`, Coolify container | Express + React + SQLite `console.db` | `users` rows, `ac_session` + `ac_csrf`, scrypt |
| Telno Console (`telno.services`, `telno.innotel.us`) | `.53`, compose | Fastify + React + SQLite `telno.db` | `accounts` rows, `telno_session` (signed JWT) |
| SCIF (`scif.innotel.tech`) | `.52`, compose | Node API + React + Postgres | `users` rows (salt + hash + wrapped key), JWT |

All four hostnames resolve to `73.68.203.71` and are vhosted by the openresty
front on `192.168.1.71`, so the single front door already exists. What is
missing is one identity, one repository and one container.

## Decisions this plan assumes

The four questions left open are settled here with the defaults that keep the
least existing work and the smallest blast radius:

1. **Existing users are migrated, then made to choose a password.** Console's
   `admin` and SCIF's `admin` / `dhunter` become telno accounts under the same
   handles. Each must set a new password at first sign-in; none of the old
   hashes are carried across.
2. **One database means one identity store.** Telno's `accounts` table becomes
   the only place a password lives. Operational data stays where it is: calls
   and faxes in `telno.db`, PBX configuration and users' console rows in
   `console.db`, contacts/messages and the per-user key material in SCIF's
   Postgres. Copying three schemas into one file buys nothing and would move
   SCIF's device cryptography for no reason.
3. **One container means one image with three process groups**, run by
   supervisord — which the telno image already uses for Asterisk. Porting
   Express routes onto Fastify (or the reverse) is a rewrite, not a merge, and
   is not in this plan.
4. **`telno.innotel.us` becomes the console's canonical host.** `pbx.innotel.site`
   keeps answering as a redirect for one release, then is retired.

## Stage 0 — foundations (done)

- Telno answers credentialed CORS for `capacitor://localhost`, with the
  cross-site mutation guard that replaces the protection `SameSite=Lax` gave
  the cookie, verified on the public host.
- The telno image can only be built by `deploy/build.sh`, which names the tag
  after the commit; neither compose file can build, so nothing can retag a
  running image.

## Stage 1 — one identity store

Goal: sign in once at telno, arrive in console and SCIF without a second form.

- `accounts` gains `handle` (unique, the console/SCIF username) and an
  `account_links(app, local_user_id, account_id)` table, so each app can map its
  own rows to one account.
- Telno grows `GET /api/auth/me` and `POST /api/auth/exchange`, and
  `GET /api/auth/authorize?app=<app>&return=<url>` issues a single-use,
  60-second code for a signed-in session.
- Console and SCIF delete their login forms. Their `/login` redirects to
  telno's `/login?return=…`; on return they POST the code to
  `/api/auth/exchange` (server-to-server, over the LAN) and set their own
  session cookie from the answer. Per-app cookies stay; passwords stop existing
  in two of the three apps.
- Why exchange and not a shared cookie: `innotel.site`, `innotel.tech` and
  `telno.services` are three registrable domains. No cookie can be shared
  across them, so the credential has to be handed over once per app.
- Revocation is telno's `token_version`: bumping it makes the next `me`/`verify`
  fail everywhere.

Exit criteria: one sign-in reaches all three consoles; revoking the account in
telno ends all three sessions; no console or SCIF form asks for a password.

## Stage 2 — one repository, one image

- `innotelinc/console` and `innotelinc/scif` are imported into this repository
  as `apps/console/` and `apps/scif/`, with history preserved (`git subtree`),
  plus `packages/auth/` holding the exchange client both apps share.
- The Dockerfile gains a merged target: telno (as today), console on 8082, SCIF
  API on 8083, all under supervisord, one `/data` volume per app mounted from
  named volumes so the existing data is reused, not copied.
- CI builds through `deploy/build.sh`; the resulting image carries the commit
  label, exactly as the telno image does now.

Exit criteria: the merged image runs all three locally against copies of the
real databases; each app's existing test suite still runs from the monorepo.

## Stage 3 — data and the switch question

- Backfill `account_links` for console users (SQLite `users.id`) and SCIF users
  (uuid), matching by handle; any row without an account is listed, not guessed.
- **Before this stage, check how SCIF wraps its private keys.** If the wrapping
  key is derived from the password, a forced reset breaks every existing
  device's key material and the reset has to unwrap and rewrap first. If it is
  derived from a per-user secret stored in Postgres, the reset is free.
- Asterisk: the console manages the PBX on `.52`, while telno's image starts its
  own Asterisk. One container cannot host both switches, so the merged image
  must keep telno's, and the console must be pointed at the same AMI endpoint
  telno uses. Confirm which switch holds the live extensions before cutover.

Exit criteria: every pre-existing row maps to exactly one account; counts match
per app; a fax, a call and a PBX config write all succeed through the merged
image.

## Stage 4 — cutover and rollback

- Deploy the merged image on `.53`; `.71` vhosts switch from the three old
  backends to the one container's ports, one hostname at a time (telno first —
  it already runs there — then SCIF, then console).
- Rollback per hostname: the current images stay tagged (`telno:2026-11-30-6e5054e`,
  console `06d862b`, scif-api as built), and a vhost reverts to its old backend
  by editing one proxy line.
- Retire the Coolify console app and the SCIF compose project after two clean
  weeks.

Exit criteria: all four hostnames answer from the merged container; the CORS
preflight and the cross-site guard still hold; old containers stopped but their
volumes intact.

## Risks worth naming

- **Three CSRF models.** Console double-submits `x-csrf`, telno guards by
  Origin, SCIF depends on SameSite. Stage 1 makes every mutation pass the same
  origin guard; the console's token becomes redundant and should be removed
  then, not before.
- **Two Asterisks.** See stage 3 — this is the one decision that can break live
  telephony.
- **Forced resets and key material.** See stage 3.
- **Coolify vs compose.** The console is deployed by Coolify; the merged image
  is not. Cutover moves it to compose, and the Coolify app is deleted only after
  the rollback window.

## Rough size

Stage 1 is the bulk of the thinking and little code (a week). Stage 2 is mostly
mechanical (days). Stage 3 depends on the key-wrapping answer (days to a week).
Stage 4 is an afternoon plus a week of watching. Nothing here starts until
stage 1's exchange flow is reviewed, because every later stage assumes it.
