#!/bin/sh
# Telno container entrypoint.
#
# Plug-and-play order of operations:
#   0. decide the role (all, app or engine) and, as an engine, wait for the
#      configuration the control plane writes
#   1. make sure the data volume is ours to write
#   2. create the data directory and persist generated secrets
#   3. derive the switch configuration from the database
#   4. hand the processes of that role to supervisor (PID 1, restarts on crash)
#
# This script runs unprivileged (USER telno in the image). It never chowns
# anything it does not already own, because it cannot — and that is the point.
set -eu

# One image, three roles.
#
#   all     (default) the switch and the control plane in one container
#   app     the control plane only — how a split deployment runs the console
#   engine  Asterisk only — the container a System Console starts, stops or
#           replaces, with no database of its own
#
# The split exists because the engine the System Console adopts used to be the
# same container as the console itself, so stopping Asterisk stopped the whole
# platform (web console, directory and API included).
ROLE="${TELNO_ROLE:-all}"
case "$ROLE" in
  all|app|engine) ;;
  *) echo "[entrypoint] TELNO_ROLE=$ROLE is not one of all, app, engine" >&2; exit 2 ;;
esac

ASTERISK_CONFIG_DIR="${ASTERISK_CONFIG_DIR:-/etc/asterisk}"

export ASTERISK_CONFIG_DIR

# Nothing in this image needs root (every port is above 1024), so the switch
# runs as the same unprivileged account as the API.
strip_runuser() {
  if [ -f "$ASTERISK_CONFIG_DIR/asterisk.conf" ] && grep -qE '^[[:space:]]*(runuser|rungroup)[[:space:]]*=' "$ASTERISK_CONFIG_DIR/asterisk.conf"; then
    echo "[entrypoint] dropping runuser/rungroup from $ASTERISK_CONFIG_DIR/asterisk.conf (unprivileged container)"
    # '#' as the delimiter on purpose: the pattern itself uses '|' as alternation.
    sed -i -E 's#^[[:space:]]*(runuser|rungroup)[[:space:]]*=.*$#;\1 removed: this container is unprivileged#' "$ASTERISK_CONFIG_DIR/asterisk.conf"
  fi
}

if [ "$ROLE" = engine ]; then
  # No data volume and no database here: the control plane owns both and writes
  # every configuration file. Wait for it, because a fresh install starts both
  # containers at once and Asterisk refuses to boot without its own config.
  waited=0
  while [ ! -f "$ASTERISK_CONFIG_DIR/asterisk.conf" ] && [ "$waited" -lt 180 ]; do
    sleep 1
    waited=$((waited + 1))
  done
  if [ ! -f "$ASTERISK_CONFIG_DIR/asterisk.conf" ]; then
    echo "[entrypoint] no $ASTERISK_CONFIG_DIR/asterisk.conf after ${waited}s: start the control plane first" >&2
    exit 1
  fi
  strip_runuser
  mkdir -p /var/lib/asterisk /var/log/asterisk /var/spool/asterisk /var/run/asterisk
  echo "[entrypoint] starting the voice engine only, as uid $(id -u)"
  exec /usr/bin/supervisord -c /etc/supervisor/telno-engine.conf
fi

DATA_DIR="${DATA_DIR:-/data}"

# An existing volume written by an older image belongs to another account, and
# a non-root process cannot take it over. Say exactly what to run instead of
# failing later with an obscure SQLITE_READONLY or a supervisor that cannot
# write its own pidfile.
if [ -d "$DATA_DIR" ] && ! touch "$DATA_DIR/.write-test" 2>/dev/null; then
  cat >&2 <<EOF
[entrypoint] $DATA_DIR is not writable by uid $(id -u).

This happens when the volume was created by an image that ran as a different
user. Hand it over once, on the host:

  docker compose run --rm --user root --entrypoint sh telno -c \\
    'chown -R telno:telno /data /etc/asterisk /var/spool/asterisk'

Nothing is lost: the database, recordings and spool are only re-owned.
EOF
  exit 1
fi
rm -f "$DATA_DIR/.write-test"

mkdir -p "$DATA_DIR" "$DATA_DIR/run" /var/lib/asterisk /var/log/asterisk \
         /var/spool/asterisk /var/run/asterisk

# Hold music lives on the shared data volume so both the app and the engine
# containers see it. Seed any classes the image ships, without overwriting
# audio an operator has already placed there.
if [ -d /usr/share/telno/moh ]; then
  for source_dir in /usr/share/telno/moh/*; do
    [ -d "$source_dir" ] || continue
    class_dir="$DATA_DIR/moh/$(basename "$source_dir")"
    mkdir -p "$class_dir"
    for audio in "$source_dir"/*; do
      [ -f "$audio" ] || continue
      target="$class_dir/$(basename "$audio")"
      [ -e "$target" ] || cp "$audio" "$target"
    done
  done
fi

# Persisted secrets: generate once, reuse forever, never printed.
persist_secret() {
  name="$1"
  file="$DATA_DIR/$2"
  if [ -f "$file" ]; then
    cat "$file"
    return
  fi
  value=$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | cut -c1-40)
  printf '%s' "$value" > "$file"
  chmod 600 "$file"
  printf '%s' "$value"
}

if [ -z "${SESSION_SECRET:-}" ]; then
  SESSION_SECRET="$(persist_secret SESSION_SECRET session.secret)"
  export SESSION_SECRET
fi

if [ -z "${API_KEY_PEPPER:-}" ]; then
  API_KEY_PEPPER="$(persist_secret API_KEY_PEPPER api-key.pepper)"
  export API_KEY_PEPPER
fi

# The API connects to AMI with this secret, and manager.conf is generated from
# it, so the two can never drift.
if [ -z "${AMI_SECRET:-}" ]; then
  AMI_SECRET="$(persist_secret AMI_SECRET ami.secret)"
  export AMI_SECRET
fi

# A volume written by an image that ran as root carries runuser/rungroup=asterisk.
# This container is unprivileged and that account no longer exists, and Asterisk
# refuses to start over a name it cannot resolve, so the directives are removed
# rather than left to fail.
strip_runuser

# Only meaningful when the container is deliberately started as root (for
# example the one-time volume migration above); as telno this is a no-op.
if [ "$(id -u)" = "0" ]; then
  chown -R telno:telno "$DATA_DIR" "$ASTERISK_CONFIG_DIR" /var/spool/asterisk 2>/dev/null || true
fi

echo "[entrypoint] bootstrapping database and switch configuration"
# Creates the database, the first owner account and every generated .conf.
# A production boot refuses to continue with a weak owner password or an
# insecure public URL, so this is also where those are caught.
node /app/src/index.js --provision-only

if [ "$ROLE" = app ]; then
  echo "[entrypoint] starting the platform without a switch, as uid $(id -u)"
  exec /usr/bin/supervisord -c /etc/supervisor/telno-app.conf
fi

echo "[entrypoint] starting Asterisk and the platform as uid $(id -u)"
exec /usr/bin/supervisord -c /etc/supervisor/telno.conf
