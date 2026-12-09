# CopilotKit access-denied page

Friendly page shown to people who sign in to CopilotKit successfully but are not in the
`copilotkit-local-evaluators` group. It replaces Authentik's built-in denial.

Enforcement lives in the OAuth2 authorization flow, so no token is issued to a non-member:
a redirect stage sends them to `https://access.lab.innotel.us/` before the flow completes.
Members skip the stage and sign in normally.

## Files

| File | Purpose |
| --- | --- |
| `index.html` | The page itself (inline CSS, CopilotKit colour tokens and type) |
| `mark.svg` | CopilotKit mark, copied from the dashboard |
| `jakarta-*.woff2` | Plus Jakarta Sans 400/500/600, self-hosted so no font CDN is needed |
| `apply-authentik.sh` | Idempotent script that creates and wires the Authentik objects |
| `check-copilotkit-door.py` | Estate check: alerts when sign-in or this page stops working |

## Deploying the page

It is served by a small nginx container on `.71`, with the edge in front of it:

```
# docroot on the server
/root/access-denied/html

# container (port 8099 on the host)
docker run -d --name access-denied --restart unless-stopped \
  -p 192.168.1.71:8099:80 \
  -v /root/access-denied/html:/usr/share/nginx/html:ro nginx:alpine
```

The public hostname is a Cerulean/NPM proxy host (`id 330`):

```
access.lab.innotel.us  ->  http://192.168.1.71:8099   (wildcard cert 6, ssl_forced, http2)
```

To publish an edited page, copy the files up — the docroot is a bind mount, so no restart is needed:

```
scp infra/copilotkit-access-denied/index.html \
    infra/copilotkit-access-denied/mark.svg \
    infra/copilotkit-access-denied/jakarta-*.woff2 \
    root@192.168.1.71:/root/access-denied/html/
```

## Re-running the Authentik script

```
scp infra/copilotkit-access-denied/apply-authentik.sh root@192.168.1.71:/root/
ssh root@192.168.1.71 '/root/apply-authentik.sh'
```

It is safe to re-run at any time; it only creates or corrects what is missing and prints
`ok: non-members -> https://access.lab.innotel.us/ | members -> app` on success. It reads its
API token from the `cerulean-authentik` container, so it must run on `.71`.

What it manages:

- redirect stage `copilotkit-denied-redirect` (static target: the page)
- a stage binding on the authorization flow `default-provider-authorization-implicit-consent`
- a **negated** `copilotkit-group-access` policy binding on that stage binding, so the stage
  runs only for non-members
- cleanup of any policy bound to the flow itself, which would deny members outright
- keeps the application-level policy binding disabled (Authentik's app denial page cannot be
  customised, so the tile stays launchable and non-members land here instead)

## Monitoring

Half-hourly, from the edge's `estate-checks.timer`, `check-copilotkit-door.py` publishes
`innotel_estate_check_failures{check="copilotkit-door"}`; the estate's existing
`EstateCheckFailing` rule raises it through the Alertmanager at `192.168.1.44:9093`. The
Grafana "Checks reporting" panel counts series, so the new check appears there on its own.

It exists because on 2026-11-14 the whole stack was reinstalled on `copilotkit`
(`192.168.1.114`) and the fresh CLI left its own bootstrap auth in place
(`AUTH_ISSUER=http://localhost:41313`). Every sign-in then ended at
`/auth/error?error=Configuration` while the edge, the name and the dashboard's front page
all looked perfectly healthy — nothing in the estate asked whether signing in *works*.

Four assertions:

1. **providers** — `/auth/providers` names a provider whose `signinUrl` and `callbackUrl`
   are `https` on `cpk.lab.innotel.us`. A `localhost`, `cpk.localhost` or plain-`http` URL
   is the CLI bootstrap config and is a failure.
2. **sign-in starts** — the same POST the page's button makes (`/auth/csrf`, then
   `/auth/signin/<provider>`) has to redirect to
   `https://auth.innotel.us/application/o/authorize/` carrying `client_id=cpk-dashboard` and
   an `https://cpk.lab.innotel.us/auth/callback/…` `redirect_uri`. It stops at the IdP's
   front door, so it needs no credential. A redirect to `/auth/error?error=…` is reported
   with the error the person would have seen.
3. **deny page** — `https://access.lab.innotel.us/` answers 200 and is this page (it names
   CopilotKit and says "No access"). Its nginx container is independent of the app, so it
   fails and recovers on its own.
4. **front page** — `/login` answers 200 and names CopilotKit, so the edge → k3d → frontend
   hop is tested and not just the API's auth routes.

Exit codes follow the estate convention: `0` clean, `1` a finding, `2` the app did not
answer at all (which is reported as `EstateCheckCouldNotRun`, not as a pass).

The flow itself — that a non-member is redirected here — is Authentik-side and needs a real
non-member credential, so this check does not prove it; `apply-authentik.sh` is what
maintains it.

It runs on the edge, beside the other checks, and is wired into their unit:

```
scp infra/copilotkit-access-denied/check-copilotkit-door.py \
    root@192.168.1.71:/opt/innotel/estate-checks/
```

```
# /etc/systemd/system/estate-checks.service
ExecStart=-/usr/bin/python3 /opt/innotel/estate-checks/check-copilotkit-door.py --prom ${TEXTFILE_DIR}/estate-check-copilotkit-door.prom
```

`systemctl daemon-reload` after editing the unit. `TEXTFILE_DIR` is
`/root/cerulean-backup/authentik`, the directory node-exporter's textfile collector reads.

## Verifying

```
curl -s -o /dev/null -w '%{http_code}\n' https://access.lab.innotel.us/    # 200

# the whole picture in one run, from the edge
ssh root@192.168.1.71 /opt/innotel/estate-checks/check-copilotkit-door.py
```

- Non-member: the authorization flow ends at `https://access.lab.innotel.us/`.
- Member: the flow completes and the app callback receives a code.

Note: because the app-level binding is disabled, anyone with an Authentik account can launch
the tile; the gate is at sign-in. Re-enabling that binding restores a hard block at the tile,
but the denial shown there is Authentik's default page again.
