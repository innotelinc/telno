#!/usr/bin/env bash
# install-units.sh - put the telno deploy/health watchers on this host.
#
# Copies the scripts out of the checkout so a broken commit cannot take the
# watchers down with it (the auto-deploy poller only runs this when asked), then
# enables the two timers. Re-run it after editing anything in deploy/.
#
# Seeds the plan files the app bind-mounts (never overwriting a live plan) and the
# auto-deploy state with the commit that is live right now, so installing never
# triggers a deployment by itself.
#
# Usage: sudo deploy/install-units.sh
set -euo pipefail

[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)

install -Dm755 "$here/telno-health.sh" /usr/local/sbin/telno-health.sh
install -Dm755 "$here/telno-autodeploy.sh" /usr/local/sbin/telno-autodeploy.sh
install -Dm755 "$here/seed-plan-files.sh" /usr/local/sbin/telno-seed-plan-files.sh
install -Dm644 "$here/notify.sh" /usr/local/lib/telno/notify.sh

install -Dm644 "$here/telno-health.service" /etc/systemd/system/telno-health.service
install -Dm644 "$here/telno-health.timer" /etc/systemd/system/telno-health.timer
install -Dm644 "$here/telno-autodeploy.service" /etc/systemd/system/telno-autodeploy.service
install -Dm644 "$here/telno-autodeploy.timer" /etc/systemd/system/telno-autodeploy.timer

/usr/local/sbin/telno-seed-plan-files.sh

mkdir -p /var/lib/telno-autodeploy
if [ ! -s /var/lib/telno-autodeploy/deployed-sha ]; then
    /usr/local/sbin/telno-autodeploy.sh --check >/dev/null
    /usr/local/sbin/telno-autodeploy.sh >/dev/null || true
fi

systemctl daemon-reload
systemctl enable --now telno-health.timer telno-autodeploy.timer
systemctl --no-pager --lines=0 status telno-health.timer telno-autodeploy.timer
