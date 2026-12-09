# Deploying the telno platform

`build.sh` builds the image; `release.sh` is the single entry point a host runs,
and the rest are the housekeeping it calls.

On i3 these live in `/opt/telno-deploy` beside the host-only files that hold
state and secrets (`.env`, `docker-compose.53.yml`, `.image-revisions`,
`attic/`, `state/`). The copies here are the source of truth for the scripts
themselves: change them here, then copy the file to the host.

| file | what it does |
| --- | --- |
| `build.sh` | builds `telno:<date>-<sha>` from the mirror's `origin/main`, and refuses to pin an older commit, drift, or code main has never seen |
| `release.sh` | fetches main, resets the mirror, validates the pin against the tag's label and the compose file, builds, starts, then rotates the rollback key and prunes |
| `rollback-pin.sh` | records the image a deploy replaced as `TELNO_ROLLBACK_IMAGE`, but only for tags `build.sh` actually pinned (`$DEPLOY/.image-revisions`) |
| `prune.sh` | deletes `telno:*` images nothing can reach: not running, not the pin, not the rollback, not referenced by a container. Refuses to run when the rollback key names a missing image |
| `status.sh` | says whether production matches `origin/main`; `--record` (what the timer runs) writes `state/` and the node_exporter textfile the alerts read |
| `prometheus/` | `telno-release` alert rules and their `promtool test rules` cases; installed to `/etc/prometheus/rules` on i3 |

`telno-release.timer` runs `release.sh --deploy` every five minutes, and
`telno-release.service` records a verdict after every tick with
`ExecStopPost=-/opt/telno-deploy/status.sh --record`.

Operator notes (image policy, the rollback drill, why the build cache is not
blanket-pruned) are on the host in `/opt/telno-deploy/MAINTENANCE.md`.
