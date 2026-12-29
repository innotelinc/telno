# Ontrak Continuum 2.0

A standalone prototype for the next OnTrak: one verifiable evidence timeline for
calls, voicemail, fax, messages, sites and devices; retention as policy instead
of a delete button; and a security posture that states what is enforced and what
is still being watched.

This is **not** a live replacement for the OnTrak instance at `192.168.1.21`.
It shares no database and makes no network changes to that instance. It is the
working blueprint for a staged upgrade.

## What is implemented

- **Hash-chained ledger.** Every entry commits to the SHA-256 hash of the entry
  before it. Verification walks the whole chain, so an edited or removed middle
  row is detected, not just a bad last row.
- **Retention authorization, not deletion.** `POST /api/retention/authorize`
  appends an `retention-authorization` record with the subject and reason. The
  original evidence stays in place.
- **Admin-only writes.** Both append endpoints require
  `x-continuum-key: $CONTINUUM_ADMIN_KEY`. If the key is not configured, the
  prototype refuses writes rather than falling back to a default.
- **Policy as data.** `lib/policy.js` names the primary administrator first
  (`darnelhunter@gmail.com`), then the two secondary identities, and records
  that customers and staff cannot delete call history.
- **Read-only dashboard.** The public surface has no write form and no secret.
  It renders chain state, entries, policy, posture, the two-pass roadmap and the
  consolidation map.
- **No runtime dependencies.** Node's built-in HTTP server, `crypto` and file
  APIs only.

## Two passes

### Pass 1 — Continuum Core

The first pass asked what must never be lost. The answer was not "a call table";
it was the evidence that a call happened, who handled it, what was recorded, and
who authorized any exception. That produced the ledger, the retention policy and
the rule that an exception is another evidence entry rather than a deletion.

### Pass 2 — Evidence Mesh

The second pass asked what breaks when more than one console writes. The answer
was ordering, identity and verification: a shared sequence, a named actor, a
predecessor hash, and a verification result that can be shown to an auditor. The
roadmap keeps the next step to signed ingestion and dedupe keys before any
automation is allowed to act on the evidence.

The residual conclusion is deliberate: a prototype should prove the invariant
before it takes responsibility for a live estate. The .21 instance stays as it
is until the staged path below is accepted.

## Run

```bash
cd telno-platform/apps/ontrak-continuum
CONTINUUM_ADMIN_KEY='choose-a-long-random-value' npm start
# http://localhost:8090
```

Data is written to `data/ledger.json` by default. Set `CONTINUUM_DATA` to put it
on a mounted volume. Do not commit the data file.

### Where it is staged today

The ledger runs on the lab host `192.168.1.54` (i4) as `ontrak-continuum.service`
(systemd, port 8090, `Restart=always`). Its admin key and data live under
`/opt/ontrak-continuum` on that host, outside the repository, and the unit keeps
writes inside that directory. The Telno platform's OnTrak page talks to it with
`ONTRAK_CONTINUUM_URL` / `ONTRAK_CONTINUUM_KEY`, so a role change made in the
console lands here as evidence as well as in the platform's own audit table.

The `.21` instance is still untouched. It answers on port 3300, but it is not
reachable from the build host over SSH (no host key is pinned, and no read
credential was used), so step 1 of the staged path below — the read-only
inventory — still needs an authorized read account before it can start.

Append an evidence record:

```bash
curl -sS http://localhost:8090/api/ledger \
  -H "content-type: application/json" \
  -H "x-continuum-key: $CONTINUUM_ADMIN_KEY" \
  -d '{"kind":"evidence","subject":"site:head-office","summary":"Commissioning photos attached"}'
```

Authorize an exception without erasing the record:

```bash
curl -sS http://localhost:8090/api/retention/authorize \
  -H "content-type: application/json" \
  -H "x-continuum-key: $CONTINUUM_ADMIN_KEY" \
  -d '{"subject":"call:example","reason":"Legal hold reviewed; replacement approved by primary administrator"}'
```

## Test

```bash
npm test
```

The tests cover genesis chaining, tamper detection, removed-middle-entry
detection, reload verification, tampered-file refusal, hash coverage and the
retention-policy order.

## Staged upgrade path from the .21 instance

1. **Inventory, read-only.** Export the current OnTrak entities and map each to
   a Continuum subject. Do not write to the live database.
2. **Shadow ledger.** Run Continuum beside .21, ingesting copies of evidence and
   comparing counts and timestamps. No customer traffic changes.
3. **Dedupe and identity.** Agree the dedupe keys for calls, devices and sites,
   and the administrator identity that may authorize exceptions.
4. **Read-only door.** Put the Continuum dashboard behind the same SSO and show
   it to operators next to the existing console.
5. **One write path at a time.** Move low-risk evidence classes first, with a
   rollback that keeps .21 authoritative until the ledger verification and
   reconciliation both pass.
6. **Then version the product.** Only after two clean passes and a rollback
   rehearsal should the next OnTrak version treat Continuum as authoritative.

## Boundaries

- No DNS, MX, Mailjet, relay, TLS, SIP, firewall or Authentik changes.
- No live database migration.
- No credential is stored in the repository; the admin key is environment-only.
- The public dashboard is read-only. The write API is for the operator and the
  future mesh, not for the browser.
