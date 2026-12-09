#!/usr/bin/env bash
# Build — and optionally start — origin/main, never a working checkout.
#
#   ./release.sh                  refresh the mirror, build origin/main
#   ./release.sh --deploy         ... and start it once the build succeeds
#   ./release.sh --dry-run        refresh, then say what would be built
#   ./release.sh --preview        build a preview tag instead
#
# TELNO_SRC in .env names a checkout that is only ever a copy of origin/main. A
# working checkout on this host carries a session's uncommitted edits, and a
# build of one would put code into the image that no commit names.
#
# Before it builds, this refuses the two states that make `up -d` start
# something the build did not produce: a pin whose image is gone (pruned), and a
# compose file whose telno service resolves to a different image than the pin.
set -euo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
ENV_FILE="$DEPLOY/.env"
COMPOSE="$DEPLOY/docker-compose.53.yml"
DEPLOY_NOW=0
DRY=0
ARGS=()
for arg in "$@"; do
  case "$arg" in
    --deploy) DEPLOY_NOW=1 ;;
    --dry-run) DRY=1; ARGS+=("$arg") ;;
    *) ARGS+=("$arg") ;;
  esac
done

die() { echo "release: $*" >&2; exit 1; }
envval() { sed -nE "s/^$1=(.*)$/\1/p" "$ENV_FILE" | tail -1; }

[ -f "$ENV_FILE" ] || die "no $ENV_FILE"
SRC=$(envval TELNO_SRC)
[ -n "$SRC" ] || die "no TELNO_SRC in $ENV_FILE"
[ -d "$SRC/.git" ] || die "TELNO_SRC ($SRC) is not a git checkout"
PIN=$(envval TELNO_IMAGE)
[ -n "$PIN" ] || die "no TELNO_IMAGE in $ENV_FILE"
# What this release replaces. Read before build.sh rewrites the pin, so the
# rollback key can still name it once the new image is the one running.
OLD_PIN=$PIN

# One release at a time: a timer tick and a hand-run build on the same mirror
# would reset the tree under each other.
exec 9>"$DEPLOY/.release.lock"
flock -n 9 || die "another release is running (lock: $DEPLOY/.release.lock)"

# The pin is what `up -d` starts, so it has to resolve to the commit its name
# claims. A pruned image, or a tag retagged behind its label, is refused here
# rather than being papered over by the build that follows.
docker image inspect "$PIN" >/dev/null 2>&1 \
  || die "TELNO_IMAGE=$PIN is not on this host (pruned?); restore the image or point the pin at one that exists"
PIN_REV=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$PIN")
TAG_SHA=${PIN##*-}
case "$PIN_REV" in
  "$TAG_SHA"*) : ;;
  *) die "tag $PIN holds ${PIN_REV:-no revision}, not $TAG_SHA; fix the tag before building over it" ;;
esac

# The compose file decides what the container is; the pin only feeds it. If they
# disagree — an edited file, or an unset pin falling back to the image default —
# a deploy would start something other than what was just built.
docker compose -f "$COMPOSE" config --quiet 2>/dev/null || die "$COMPOSE does not parse"
COMPOSE_IMAGE=$(docker compose -f "$COMPOSE" config --format json 2>/dev/null \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["services"]["telno"]["image"])' 2>/dev/null || true)
[ "$COMPOSE_IMAGE" = "$PIN" ] \
  || die "$COMPOSE starts ${COMPOSE_IMAGE:-nothing}, but the pin is $PIN"

cd "$SRC"
git fetch --quiet --depth 1 origin '+refs/heads/main:refs/remotes/origin/main'
# The mirror's tree is disposable — but someone may have forgotten that and
# edited it. Keep the work in a named stash before the reset, so a release can
# never be the thing that deleted it.
if [ -n "$(git status --porcelain)" ]; then
  KEEP="release-autosave-$(date +%Y%m%dT%H%M%S)"
  git stash push --quiet --include-untracked -m "$KEEP" >&2
  echo "release: saved uncommitted work in $SRC as stash '$KEEP' (git -C $SRC stash list)" >&2
fi
git reset --hard --quiet origin/main
echo "release: $SRC at $(git rev-parse --short=7 HEAD) — $(git log -1 --format=%s)"

bash "$DEPLOY/build.sh" ${ARGS[@]+"${ARGS[@]}"}

[ "$DEPLOY_NOW" = 1 ] && [ "$DRY" = 0 ] || exit 0

# build.sh pinned the tag it built. Start it only when the container is not
# already that image, so a timer tick with an unchanged main changes nothing.
PIN=$(envval TELNO_IMAGE)
RUNNING=$(docker inspect --format '{{.Config.Image}}' telno 2>/dev/null || true)
if [ "$RUNNING" = "$PIN" ]; then
  echo "release: telno already runs $PIN"
else
  docker compose -f "$COMPOSE" up -d --no-deps telno
  echo "release: started $PIN"
fi

# Housekeeping, after the container is on the new image: name the image just
# replaced as the rollback, then drop images nothing can reach any more. The
# order matters — prune keeps what the rollback key names, so it has to be set
# first. Neither step is worth failing a release over.
bash "$DEPLOY/rollback-pin.sh" "$OLD_PIN" "$PIN" \
  || echo "release: warning: could not record the rollback image" >&2
if PRUNE_OUT=$(bash "$DEPLOY/prune.sh" 2>&1); then
  PRUNED=$(printf '%s\n' "$PRUNE_OUT" | grep -c '^remove ' || true)
  if [ "${PRUNED:-0}" -gt 0 ]; then
    echo "release: pruned $PRUNED superseded image(s)"
  fi
else
  echo "release: warning: prune.sh failed: $PRUNE_OUT" >&2
fi

# A no-op tick is a success. Ending on a false test would exit 1 here and mark
# every quiet release as a failed unit.
exit 0
