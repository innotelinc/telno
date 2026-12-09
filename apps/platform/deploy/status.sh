#!/usr/bin/env bash
# Say — and keep saying — whether production matches the repo.
#
# The release timer only warns in the journal when the pin is somewhere other
# than origin/main, and journald rotates those warnings away. This writes the
# verdict down where it can still be read later, and appends only the drift.
#
#   ./status.sh            print the verdict
#   ./status.sh --record   print, and keep a snapshot + drift log (timer use)
#   ./status.sh --check    print, and exit 1 when anything is adrift
set -uo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
ENV_FILE="$DEPLOY/.env"
STATE="$DEPLOY/state"
MODE=${1:-}
case "$MODE" in --record | --check | "") ;; *)
  echo "status: unknown argument '$MODE' (try --record or --check)" >&2
  exit 2
  ;;
esac

[ -f "$ENV_FILE" ] || { echo "status: no $ENV_FILE" >&2; exit 1; }
envval() { sed -nE "s/^$1=(.*)$/\1/p" "$ENV_FILE" | tail -1; }
short() { printf '%s' "${1:0:7}"; }
rev_of() { docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true; }

SRC=$(envval TELNO_SRC)
PIN=$(envval TELNO_IMAGE)
ROLLBACK=$(envval TELNO_ROLLBACK_IMAGE)
MAIN=$(git -C "$SRC" rev-parse --short=7 origin/main 2>/dev/null || echo unknown)
HEAD=$(git -C "$SRC" rev-parse --short=7 HEAD 2>/dev/null || echo unknown)
RUN_IMAGE=$(docker inspect --format '{{.Config.Image}}' telno 2>/dev/null || echo none)
HEALTH=$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' telno 2>/dev/null || echo none)
PIN_REV=$(rev_of "$PIN")
RUN_REV=$(rev_of "$RUN_IMAGE")
ROLL_REV=$(rev_of "$ROLLBACK")

# This mirror is a shallow blobless clone, and merge-base exits 128 rather than
# 1 when the history it would walk was never fetched. Keep "not an ancestor"
# apart from "cannot tell", so a shallow clone never reads as real drift.
ancestry() {
  git -C "$SRC" merge-base --is-ancestor "$1" origin/main >/dev/null 2>&1
  case $? in 0) echo yes ;; 1) echo no ;; *) echo unknown ;; esac
}

DRIFT=()
NOTES=()
[ -n "$PIN" ] || DRIFT+=("no TELNO_IMAGE in $ENV_FILE")
if [ -n "$PIN" ] && [ -z "$PIN_REV" ]; then
  DRIFT+=("pin $PIN is not on this host (pruned?)")
elif [ -n "$PIN_REV" ] && [ "$(short "$PIN_REV")" != "$MAIN" ]; then
  case "$(ancestry "$PIN_REV")" in
    yes) DRIFT+=("prod is behind main: pin $(short "$PIN_REV"), main $MAIN") ;;
    no) DRIFT+=("pin $(short "$PIN_REV") is not on origin/main") ;;
    *) DRIFT+=("prod is not at main: pin $(short "$PIN_REV"), main $MAIN") ;;
  esac
fi
[ "$RUN_IMAGE" = "$PIN" ] || DRIFT+=("running $RUN_IMAGE is not the pin $PIN")
# "starting" is what a healthy deploy looks like for its first half-minute.
# Calling that drift would log a false alarm every single release.
case "$HEALTH" in
  healthy) : ;;
  starting) NOTES+=("telno is starting (normal right after a deploy)") ;;
  *) DRIFT+=("telno is $HEALTH") ;;
esac
[ "$HEAD" = "$MAIN" ] || NOTES+=("mirror HEAD $HEAD is not main $MAIN")
if [ -z "$ROLLBACK" ]; then
  NOTES+=("no TELNO_ROLLBACK_IMAGE set; prune.sh will keep no explicit rollback")
elif [ -z "$ROLL_REV" ]; then
  NOTES+=("rollback $ROLLBACK is not on this host")
fi

line="telno: main=$MAIN pin=$PIN($(short "$PIN_REV")) running=$RUN_IMAGE($(short "$RUN_REV")) health=$HEALTH rollback=$ROLLBACK($(short "$ROLL_REV"))"
echo "$line"
if [ ${#DRIFT[@]} -eq 0 ]; then
  echo "telno: aligned"
else
  printf 'telno: DRIFT %s\n' "${DRIFT[@]}"
fi
for n in ${NOTES[@]+"${NOTES[@]}"}; do
  echo "telno: note: $n"
done

if [ "$MODE" = --record ]; then
  mkdir -p "$STATE"
  printf '%s %s\n' "$(date -Is)" "$line" >"$STATE/status.txt"
  if [ ${#DRIFT[@]} -gt 0 ]; then
    printf '%s DRIFT %s\n' "$(date -Is)" "$(printf '%s; ' "${DRIFT[@]}")" >>"$STATE/drift.log"
    # bounded: the file is for the last few days, not the lifetime of the host
    tail -n 500 "$STATE/drift.log" >"$STATE/drift.log.tmp" && mv "$STATE/drift.log.tmp" "$STATE/drift.log"
  fi

  # The part that turns a warning into an alert. node_exporter's textfile
  # collector publishes whatever lands in this directory, so the verdict the
  # timer just reached becomes a metric Prometheus can fire on. Silent if the
  # directory is not there: recording must never fail a release tick.
  METRICS_DIR=${TELNO_METRICS_DIR:-/var/lib/node_exporter/textfile}
  if [ -d "$METRICS_DIR" ]; then
    ok=1
    [ ${#DRIFT[@]} -gt 0 ] && ok=0
    tmp="$METRICS_DIR/.telno-release.$$"
    {
      echo '# HELP telno_release_ok 0 when the last release tick left production adrift from origin/main.'
      echo '# TYPE telno_release_ok gauge'
      echo "telno_release_ok $ok"
      echo '# HELP telno_release_drift_items Separate drift conditions the last tick found.'
      echo '# TYPE telno_release_drift_items gauge'
      echo "telno_release_drift_items ${#DRIFT[@]}"
      echo '# HELP telno_release_last_run_timestamp_seconds When the timer last recorded a verdict.'
      echo '# TYPE telno_release_last_run_timestamp_seconds gauge'
      echo "telno_release_last_run_timestamp_seconds $(date +%s)"
    } >"$tmp" 2>/dev/null && mv "$tmp" "$METRICS_DIR/telno-release.prom" || rm -f "$tmp"
  fi
fi

if [ "$MODE" = --check ] && [ ${#DRIFT[@]} -gt 0 ]; then
  exit 1
fi
exit 0
