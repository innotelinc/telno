# Telno

The whole Telno voice estate in one repository: the platform and the console that
runs it, the Asterisk engine it drives and powers, terminal provisioning for the
T54W, T750 and HT802, Faxline, the portal that fronts them all, the TURN relay,
CHRIST, and the products CHRIST wires together.

This is **the** Telno repository. The estate used to be split across
`innotelinc/telno` (the 2026 control plane) and `innotelinc/telno-platform` (the
consolidated platform, engine, terminals, faxline, portal and CHRIST). The
platform tree has moved here, so one clone builds and deploys everything. The
old control plane — `apps/server`, `apps/console`, `packages/shared` and the
vendored cantus reference stack — was superseded by `apps/platform` and is gone
from this tree; its last state is preserved in this repository's history and in
`docs/legacy/`.

## What is here

```
apps/platform       the platform: Fastify API, React UI, Asterisk image, provisioning
apps/echoform       Echoform: local voice cloning studio; exports voices for the platform's voice clones
apps/engine         the switch's config and role (same image as the platform, TELNO_ROLE=engine)
apps/terminals      terminal consoles and zero-touch provisioning (T54W, HT802, T750)
apps/faxline        Faxline: compose, send, receive and audit faxes
apps/christ         CHRIST — the AI voice composition root
apps/cantus-switch  the Cantus voice plane CHRIST drives
apps/cantus-gateway the SIP border in front of it
apps/portal         the proxy that fronts platform, console, directory and estate page
apps/omniroute      one OpenAI-compatible model endpoint (CHRIST's models profile)
apps/webmail        Loomix Mail over JMAP (CHRIST's mail profile)
apps/ontrak         OnTrak training and service desk (CHRIST's support profile)
apps/capstone       AgentOps + the customer app CHRIST wires numbers into
apps/dograh         the voice runtime capstone speaks through
apps/claude-mem     agent memory (CHRIST's memory attachment)
apps/rea            agent tools over MCP, on stdio
apps/ontrak-mcp     OnTrak's MCP bridge, on stdio
apps/opensms-android  OpenSMS: the phone that becomes an SMS API
deploy/coturn       the TURN relay's preflight and config template
docker-compose.yml  the whole stack, in one file
build.sh            builds the platform image and names it after the commit
web/landing         the static estate landing page (published to GitHub Pages)
docs/legacy/        the 2026 control-plane documentation, kept for reference
ops/                operator scripts
```

`apps/engine` is not a separate program: the platform image contains Asterisk,
and the engine container runs the same image with `TELNO_ROLE=engine`, so the
control plane can restart the switch without taking the API and the directory
down with it. Health → Switch shows the AMI link (host, transport, Asterisk
version) beside Start, Stop and Restart, which act on that container through the
mounted Docker socket. There is no second console.

## Build and test

```
./build.sh                  # telno:<commit date>-<sha7>, built from apps/platform
./build.sh --tag telno:x    # a specific tag

npm run test                # platform, faxline and christ suites
npm run test:platform       # one app at a time
npm --prefix apps/terminals test
npm run ui:check            # console layout at 390 px (needs a browser)
```

The platform image compiles Asterisk, so `build.sh` takes 30–60 minutes; CI runs
the test suites and the web build instead, and `.github/workflows/image.yml`
publishes the image on a schedule. Deployments pull a tag — an image called
`telno:2026-12-09-8e538ad` always holds that commit.

## Deploy

`docker-compose.yml` is the whole stack. On the switch host the platform and the
engine run with host networking, because SIP and RTP have to keep the host's
addresses; `apps/platform/docs/` covers the image, volume ownership, first boot
and rollback. The edge proxy reaches the console on the host's own 8080.

A deploy host builds with `/opt/telno-deploy/release.sh`, which fast-forwards the
mirror checkout named by `TELNO_SRC` to `origin/main` and then runs that host's
`build.sh`. The build refuses to pin a commit that `origin/main` does not
contain, and refuses when the running image holds one, so the code the switch
starts is always code the repository has — `--allow-unpushed` is the deliberate
way past for a hotfix that has to run before it is pushed. `TELNO_IMAGE` in
`/opt/telno-deploy/.env` is what `up -d` starts.

## Licence

AGPL-3.0-or-later. `LICENSE` is unchanged.
