#!/usr/bin/env bash
# seed-plan-files.sh - create the plan files Coolify bind-mounts before the app runs.
#
# Each plan is a host file mounted into the container. Docker creates a *directory*
# at a bind-mount path that does not exist, and the console then cannot read the
# plan at all — so an empty plan has to exist before the first start, not after.
# Ownership is the container's user (node, uid 1000) and mode 640, because a plan
# holds SIP passwords and only that user needs to write it.
#
# An existing file is never touched: this runs on every install, and a live plan is
# the only copy of what the consoles deliver.
#
# Usage: sudo deploy/seed-plan-files.sh
set -euo pipefail

ROOT=${TELNO_ROOT:-/opt/telno-terminals}
OWNER=${TELNO_UID:-1000}
GROUP=${TELNO_GID:-1000}

seed() {
    local file=$1 content=$2
    if [ -e "$file" ]; then
        printf 'keep   %s\n' "$file"
        return 0
    fi
    install -d -m 750 -o "$OWNER" -g "$GROUP" "$(dirname "$file")"
    printf '%s\n' "$content" >"$file"
    chown "$OWNER:$GROUP" "$file"
    chmod 640 "$file"
    printf 'seed   %s\n' "$file"
}

seed "$ROOT/provisioning.json" '{"accounts": []}'
seed "$ROOT/dp750/accounts.json" '{"accounts": []}'
seed "$ROOT/ht802/lines.json" '{"lines": []}'
