# Moving Faxline onto Coolify

Faxline is the first service to leave hand-managed compose, because it is the
lowest-risk one: a single stateless process, one volume, no SIP sockets, and no
traffic that cannot wait for a container restart.

## Where it runs today

| Item | Value |
| --- | --- |
| Definition | `apps/faxline` built by the Coolify application (the `telno-faxline` compose block is gone) |
| Container | Coolify app container, published on `9010` by the `i3-local` server |
| Port | `9010` on the host, `9010` in the container |
| Volume | named `faxline-data`, mounted at `/data` (SQLite database + stored faxes) |
| Public name | `https://faxline.telno.services` (edge vhost 475, Let's Encrypt cert 235) |
| Talks to | the platform over `TELNO_URL` + `FAXLINE_TOKEN` |

## Destination

Coolify is live at <https://coolify.innotel.tech>. Faxline is a Coolify
application in the `Telno` project (`production`), scheduled on the `i3-local`
server — the same host the compose service would have run on.

| Item | Value |
| --- | --- |
| Application | `faxline`, uuid `hywa927bbighzimqwqond6uq` |
| Source | `git@github.com:innotelinc/telno-platform.git`, `main`, base `/apps/faxline` |
| Access | read-only deploy key `coolify-faxline` (Coolify key `telno-faxline-deploy`) |
| Port | `9010`, published as `9010:9010`, domain `https://faxline.telno.services` |
| Volume | `faxline-data` at `/data` |

## Preconditions

1. ~~A Coolify API token~~ — issued; the v1 API answers 200.
2. The platform origin Faxline can call. `https://one.telno.services` answers
   `302` for `/api/faxline/numbers` (it is the portal front door, not the API),
   so the working value is the LAN origin `http://192.168.1.53:8080`. That is the
   value in the application's `TELNO_URL`.
3. ~~Access to the current `faxline-data` volume~~ — there was no running
   `telno-faxline` container and no `faxline-data` volume on i3, so the move
   starts from an empty volume and needs no copy.
4. Ghostscript — now installed by the image itself.

## Provisioning

1. **Project.** New project `telno`, then *New Resource → Dockerfile*.
   - Repository: `innotelinc/telno-platform`
   - Branch: `main`
   - Base directory: `/apps/faxline`
   - Port exposed: `9010`
2. **Persistent storage.** Add a volume named `faxline-data` mounted at `/data`.
   Same path as today, so the database and every stored fax keep working.
3. **Environment.**

   | Key | Value |
   | --- | --- |
   | `PORT` | `9010` |
   | `FAXLINE_DATA_DIR` | `/data` |
   | `TZ` | `America/New_York` |
   | `FAXLINE_TOKEN` | same shared secret the platform holds |
   | `FAXLINE_BASE` | **leave unset** — it is a mount *path* prefix (`/faxline`), not a URL; setting it to the domain makes every API call 404 |
   | `TELNO_URL` | `http://192.168.1.53:8080` (the API origin; the public name redirects) |
   | `PUBLIC_BASE_URL` | `https://faxline.telno.services` |
   | `FAX_PROVIDER` | leave unset. The internal Telno switch is used whenever `TELNO_URL` and `FAXLINE_TOKEN` are set; naming an external adapter (`telnyx`, `webhook`) is how a carrier replaces it |
   | `FAX_WEBHOOK_SECRET` | generate; the provider webhook signature uses it |
   | `FAXLINE_SEED_DEMO` | `1` only on a brand-new empty volume |

4. **Domain.** `https://faxline.telno.services`, container port `9010`, TLS via
   Let's Encrypt. The name now resolves and terminates at the public edge; see
   *Edge wiring* below for the two rows that make it work.

## Edge wiring

The public edge is not Coolify's proxy: every `*.telno.services` name points at
`73.68.203.71`, which is Nginx Proxy Manager (`cerulean-npm` on i4). Coolify only
publishes the container on `9010`; the edge forwards to it.

| Item | Value |
| --- | --- |
| DNS | Technitium zone `telno.services`: `faxline` A → `73.68.203.71`, TTL 3600 |
| Proxy host | NPM id `475`, `faxline.telno.services` → `http://192.168.1.53:9010` |
| TLS | NPM certificate id `235` (Let's Encrypt, HTTP-01), `ssl_forced: true` |
| SSO | `advanced_config` copied from host `471`: `auth_request` → oauth2-proxy `192.168.1.55:14018` |
| Token | the same `advanced_config` sets `x-faxline-token` after SSO answers, so a signed-in staff browser is a valid console caller |

Both rows were created through their APIs rather than the UIs — the Technitium
API token is `TECHNITIUM_TOKEN` in the cerulean `.env`, and NPM accepts
`POST /api/tokens` (`admin@innotel.us` + `NPM_PASSWORD`) for a bearer token.
Note that this NPM build only accepts `meta.dns_challenge` on
`POST /api/nginx/certificates`; sending `letsencrypt_email` or
`letsencrypt_agree` there returns `400 data/meta must NOT have additional
properties`.

Verification:

```bash
# No session at the edge: the host answers with the sign-in, not the workspace.
curl -s -o /dev/null -w '%{http_code} %{redirect_url}\n' https://faxline.telno.services/   # 302 …/oauth2/start
# Straight at the container, which is what the console does server-side:
tok=$(grep -E '^FAXLINE_TOKEN=' /opt/telno-deploy/.env | cut -d= -f2-)
curl -s -H "x-faxline-token: $tok" http://192.168.1.53:9010/api/stats                    # 200 JSON
```

**Two doors, one process.** The workspace decides its mount per request, because
the console proxies `/faxline/*` with the prefix intact while its own hostname
answers at the root. A prefix fixed at boot could only serve one: behind the
console the page asked for `/js/main.js` — the console's bundle — and sat on
"Starting Telno Faxline…". `server.js` now reads the configured base, then the
proxy's `x-forwarded-prefix`, then the path itself. `FAXLINE_BASE` is only an
override for a deployment that really does answer at one fixed path.

**Browsers use this host now.** NPM host `475` asks the edge oauth2-proxy for a
signed-in session and, once it has one, adds the shared token before forwarding.
That makes `https://faxline.telno.services` a usable front door for staff while
`server.js` still refuses anything arriving without the token.

## Data copy

Nothing to copy: the compose service was never started on i3 (there is no
`telno-faxline` container and no `faxline-data` volume), so the Coolify volume
starts empty and the demo seed fills it once.

The store now resolves its directory from `FAXLINE_DATA_DIR`, so the mount at
`/data` is where `faxline.db` and `files/` live. Before that fix the process
wrote to `/app/data` inside the container layer — a deployment would have lost
every fax on the next recreate.

## Cutover

1. Deploy the Coolify application; wait for *Running*.
2. Check `curl -s -H "x-faxline-token: $FAXLINE_TOKEN"
   https://faxline.telno.services/api/stats` returns JSON, and that the fax list
   shows the existing faxes (proves the volume came across).
3. Send one fax through the simulator and confirm it reaches `delivered`.
4. ~~Stop and disable the old service~~ — there was none to stop, and the
   `telno-faxline` block is gone from `docker-compose.yml` so nothing can start a
   second listener on 9010.
5. ~~Point the platform at the new address~~ — `FAXLINE_URL` is
   `http://192.168.1.53:9010` and `/faxline/*` on the platform reaches the app
   behind the console session.

## Rollback

Start the old container again (`docker compose up -d telno-faxline`) with the
original `faxline-data` volume still attached. Nothing is deleted during
cutover, so rollback is a restart, not a restore.

## Remaining work

- ~~DNS~~ — `faxline` A → `73.68.203.71` exists in the Technitium zone and
  resolves publicly.
- ~~TLS~~ — NPM certificate 235 is issued and served; `curl` verifies the chain
  (`ssl_verify_result 0`) and `/api/stats` answers JSON with the token.
- ~~Cutover~~ — `FAXLINE_URL` points at the Coolify app
  (`http://192.168.1.53:9010`) and the `telno-faxline` compose block is gone.
- **Certificate renewal.** NPM renews certificate 235 on its own schedule; if the
  host is ever moved, recreate the proxy host instead of editing nginx by hand.
- ~~Provider~~ — the internal Telno switch is the provider whenever
  `TELNO_URL` and `FAXLINE_TOKEN` are set; `FAX_PROVIDER=simulator` in the
  application's environment is the absence of a choice, not an override, so a
  send made here is the same fax the console's Fax page shows.
