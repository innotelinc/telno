# Security posture — December 2026

This note records what was changed, what was checked, and what remains. It is
scoped to the Telno platform; it is not a claim that every CVE in every
dependency has been eliminated.

## Changes made

- **Call history is retained.** There is no `DELETE /calls` route and no
  account-delete cascade in the schema. `PUT /calls/:id/audio` now requires an
  account whose email is on the administrator allowlist in
  `CALL_HISTORY_ADMINS` (default order: `darnelhunter@gmail.com`,
  `dhunter@innotel.us`, `admin@innotel.us`). Ordinary owner/operator accounts can
  read and play audio but cannot replace it. Every replacement is written to the
  audit trail as `call.recording_replaced`.
- **The retention policy is visible.** `GET /api/calls` and
  `GET /api/calls/policy` return the policy view; the Calls screen states that
  customers, users and staff cannot delete history and names the primary admin.
- **Maintenance paths are gated.** `scripts/repair-calls.mjs --apply` refuses to
  run unless `CALL_HISTORY_ADMIN` is the primary administrator.
  `src/seed.js --force` refuses to run in production.
- **Safe response headers.** Added `X-Permitted-Cross-Domain-Policies: none` and
  `X-DNS-Prefetch-Control: off` alongside the existing `nosniff`,
  `Referrer-Policy`, `X-Frame-Options`, `Permissions-Policy` and production CSP.
  These do not alter DNS, TLS, ingress, mail, SIP or authentication flows.

## Dependency audit

Run from `apps/platform`:

```bash
npm audit --omit=dev
```

At the time of this change:

- **Fixed:** `ws` high-severity memory-exhaustion DoS
  (GHSA-37g9-w4hg-h9qr), updated from 8.22.x to 8.23.1. This matters because the
  softphone and WebSocket relay use `ws`.
- **Remaining:** none. The two moderate advisories that were reached through
  `@fastify/static@10.1.7` — `glob` (GHSA-qxr8-q827-836c, GHSA-c6wh-w8c3-cv3g)
  and `minimatch` (GHSA-g3hv-75wg-m249, GHSA-c859-jr93-m5j4) — are closed by the
  major upgrade to `@fastify/static@11` (`glob@14.0.7`, `minimatch@11.0.10`).
  `npm audit --omit=dev` now reports 0 vulnerabilities. The upgrade was checked
  against the console and the release archive it serves: hashed assets still
  answer `200` with their own MIME types, `/landing` still renders, and the SPA
  fallback still refuses a stale asset rather than returning HTML for a module
  script.

## PHP and the last twelve months

The platform has no PHP runtime, no Apache `mod_php`, and no PHP entry point.
The only PHP file in the monorepo is an example client under
`apps/omniroute/examples/quickstart/php_curl.php`; it is not copied into the
platform image and is not served. PHP-specific advisories therefore do not
apply to the running platform.

Recent dependency advisories are handled through `npm audit` and the lockfile.
The platform is a Node/Fastify service; the audit above is the current
authoritative list for its production dependency tree, not a blanket statement
about every package in every unrelated app.

## Deliberately not changed

No DNS records, MX records, Mailjet routes, relay allowlists, TLS termination,
SIP trunks, firewall rules, Authentik configuration, mail credentials or
database retention settings were changed by this hardening pass. Those are
connectivity, deliverability or AAA changes and need their own staged review.

## Operator follow-ups

1. Put `CALL_HISTORY_ADMINS` and `CALL_HISTORY_PRIMARY` in the deployment
   environment if you want to pin them explicitly; the defaults are the three
   admin identities above.
2. Schedule the `@fastify/static` major upgrade and test `/`, `/landing`,
   `/download/` and hashed assets after it.
3. Re-run `npm audit --omit=dev` after every dependency change.
