# Telno DP7502026

A console and zero-touch provisioning service for the **Yealink DP750 DECT base
station** (firmware 1.0.21.33 on the bench unit), sold as **Telno DP7502026**.

It is the third product in the family and shares both its transport and its design
language with the other two: [shared/dp750/device.mjs](../shared/dp750/device.mjs) is the
same session/retry chain the HT802 console uses, and every screen renders from
[shared/ui/console.css](../shared/ui/console.css).

```bash
npm start        # http://127.0.0.1:8909  (DP750_PORT, not CONSOLE_PORT)
npm test         # this product's tests
```

Copy [.env.example](.env.example) to `.env` and [accounts.example.json](accounts.example.json)
to `accounts.json`; both are gitignored, because one holds the base's password and the
other holds SIP secrets.

## Screens

| Screen | What it answers |
| --- | --- |
| **Overview** | Is the base alive, which accounts it holds, how calls leave it, is the estate tracking it |
| **Accounts** | The SIP accounts read back from the base, with names and caller IDs editable, lines added or removed from the plan, and the parameter map one disclosure away |
| **Handsets** | What this console can and cannot see of paired handsets — honestly |
| **Provisioning** | The account plan, the parameters behind it, and one button to apply it |
| **Product** | What this build calls itself, and what the hardware still presents |

## The account map

Account N's settings are **not** at one stride, which is the trap this product exists to
avoid. Measured on a live unit:

| Family | Account 1 | Account 2 | Stride |
| --- | --- | --- | --- |
| SIP user ID | `P4060` | `P4061` | 1 |
| Authenticate ID | `P4090` | `P4091` | 1 |
| Authenticate password | `P4120` | `P4121` | 1 |
| Display name | `P4180` | `P4181` | 1 |
| SIP server | `P47` | `P747` | 700 |
| Outbound proxy | `P48` | `P748` | 700 |
| SIP profile pointer | `P4150` | `P4151` | 1 |

Only accounts 1 and 2 are written. The base stores further slots, but no parameter
number for their credentials was observed here, and a guess written onto a working base
is how a line goes silently dead — so a plan naming account 3 is **refused**, not
truncated.

## Applying

Applying is a write followed by a read of every parameter it wrote. The console reports
what the base holds afterwards, not what it sent; a mismatch is listed rather than
hidden.

A **missing SIP password does not block an apply**. A plan may simply not carry one — and refusing to write the name or
caller ID around it would leave the account unfixable. The password is simply left as it
is. A missing **server** does block: that is a plan that would point the account
somewhere it does not belong.

The provisioning file is stricter than apply on purpose: the base fetches it to
configure itself, so it must carry every credential. A plan with no password is refused
with 409 instead of being served, so the base can never pull half a configuration.

**The printed URL carries the token.** The gate reads `?t=`, so a URL without one is a
URL the base is refused. `/api/state` and `/api/plan` show it masked
(`?t=<token>`, `tokenRedacted: true`); **Reveal** on the Provisioning page asks for the
real string with a confirmed `POST /api/provision/reveal` (no-store, shown for thirty
seconds) and the page never receives it on load. The base's own Config Server Path takes
no query string, so with `PROVISION_TOKEN` set the URL is good for a manual fetch while
the base's scheduled fetch is refused.

**A fetch is the proof, not the command.** The base pulls this file on its own schedule;
nothing in this console can make it. So every real request is recorded —
`[provision] <mac> fetched by <ip>` in the journal, `lastFetch` in `/api/plan`, and the
**Last fetch** row on the Provisioning page. That row reads **never** until the base
actually requests the file, because an accepted command says nothing about delivery.

The health timer requests this file every minute, so those requests are served and logged
as `probe by <ip>` rather than as a fetch: a request carrying `X-Telno-Probe` or a generic
HTTP client's user agent never updates `lastFetch`. The classifier is shared
(`shared/provisioning/fetch.mjs`), so the two consoles agree on what counts as the base.

The record is written to `TELNO_STATE_DIR` (`dp750-last-fetch.json`, a temp directory when
the variable is unset) as well as held in memory: a console restarted by the supervisor
still shows the base's fetch rather than **never**. A redeploy replaces the container's
filesystem, so across a deploy the journal line is the one durable record.

## Starting a plan from the base

With no `accounts.json` on disk, Provisioning offers **start from this base**: the console
reads the accounts the base holds and writes the plan file from them — caller IDs, names,
server and proxy. It copies the SIP passwords too, because this base answers them on read, so the plan
it writes is complete. Applying that plan writes the same settings back to the base.

Seeding never overwrites a plan that already exists without being asked.

## Adding and removing an account

Accounts → **Add account** writes a line to `accounts.json` and nothing to the base. The
server picks the first slot that is free in both places: not in the plan, and either empty
on the base or previously removed here. A slot the base holds but the plan has never seen is
refused, because overwriting it would take a working line out of service unseen. **Apply
plan** is what writes the new line to the base.

**Remove** deletes the line from the plan and records the slot in `disabledAccounts`.
Apply then clears every parameter this console can address for that slot — user ID,
authenticate ID, password, display name, server, proxy and profile — because this firmware
has no separate enable parameter to switch off. A removal-only plan is complete and applies;
it is not the same as an empty plan. Re-adding the slot, by Add account or by editing it,
clears the removal marker in the same write.

## Names and caller IDs

Accounts → **Edit name & caller ID** writes the display name (`P4180`), the caller ID
(`P4060`) and the authenticate ID (`P4090`) for that account, reads every field back from
the base, and carries the change into `accounts.json` in the same step when a plan
exists. A caller ID with spaces, quotes or angle brackets is refused before anything
reaches the base, because a SIP user ID is dialled and matched as written.

## What this product does not do

- **No handset inventory.** This firmware exposes no endpoint that lists paired handsets,
  so the Handsets screen explains that instead of drawing an empty table. Pairing happens
  on the base itself.
- **No registration state.** The base reports configured accounts, not per-account
  registration success; the console shows the former and says so.
- **No firmware or skin changes.** Base firmware, handset screens and casing belong to the
  manufacturer. What this product controls is the data the handsets render — account
  labels and display names — plus the account behind each one.
- **No Cantus endpoint.** Cantus terminates media; the base speaks SIP. When
  `VOICE_BACKENDS` includes Cantus, the console shows the gateway it crosses at, and says
  plainly when none is configured.

## Layout

```
server/config.mjs         environment, one reader, secrets never leave the process
server/provisioning.mjs   the account map, validation, and the XML the base fetches
server/index.mjs          HTTP server, JSON API, static assets, provisioning route
web/                      the console (no framework, no build step)
accounts.json             the accounts to provision (gitignored; holds SIP secrets)
```

## Licence

AGPL-3.0-only, matching the platform.
