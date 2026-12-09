#!/usr/bin/env bash
# The only way to build the telno image on a deployment host.
#
# Neither docker-compose.53.yml nor docker-compose.53-preview.yml has a `build:`
# section: `docker compose up --build` cannot rebuild, so it cannot replace the
# tag the container is running (`docker compose build` says "No services to
# build"). This script is the one build path, and it makes the tag name the code
# inside it:
#
#   tag = telno:<commit date>-<7-char sha>        # what production runs
#   tag = telno:preview-<7-char sha>              # --preview, a dry run
#
# Rebuilding new code therefore lands on a new tag instead of overwriting an old
# one, and a commit-named tag can never mean anything but that commit.
#
#   ./build.sh                   build HEAD, pin TELNO_IMAGE, print the deploy command
#   ./build.sh --preview         build HEAD into TELNO_PREVIEW_IMAGE instead
#   ./build.sh --dry-run         check everything and print what it would do
#   ./build.sh --allow-rollback  pin an older commit on purpose (loud warning)
#   ./build.sh --allow-unpushed  pin code origin/main does not contain (loud warning)
#
# The pin is a deploy — `up -d` starts whatever TELNO_IMAGE names — so the script
# refuses to write a pin older than the image already running or already pinned
# (see refuse_older). Two builds racing on one host cannot roll the switch back.
set -euo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
PREVIEW=0
DRY=0
ROLLBACK_OK=0
UNPUSHED_OK=0
for arg in "$@"; do
  case "$arg" in
    --preview) PREVIEW=1 ;;
    --dry-run) DRY=1 ;;
    --allow-rollback) ROLLBACK_OK=1 ;;
    --allow-unpushed) UNPUSHED_OK=1 ;;
    *) echo "build: unknown argument $arg" >&2; exit 2 ;;
  esac
done

cd "$DEPLOY" || { echo "build: no $DEPLOY" >&2; exit 1; }
die() { echo "build: $*" >&2; exit 1; }
envval() { sed -nE "s/^$1=(.*)$/\1/p" "$DEPLOY/.env" | tail -1; }

[ -f "$DEPLOY/.env" ] || die "no $DEPLOY/.env"
SRC=$(envval TELNO_SRC); SRC=${SRC:-/opt/telno-platform-src}
ASTERISK_VERSION=$(envval ASTERISK_VERSION); ASTERISK_VERSION=${ASTERISK_VERSION:-22-current}
NODE_IMAGE=$(envval NODE_IMAGE)

[ -d "$SRC/.git" ] || die "$SRC is not a git checkout"

cd "$SRC"
# A tag must name the code it contains; a dirty tree does not have a name.
if [ -n "$(git status --porcelain)" ]; then
  echo "build: $SRC has uncommitted changes, so no tag could name this build:" >&2
  git status --short >&2
  exit 1
fi

SHA=$(git rev-parse HEAD)
SHORT=$(git rev-parse --short=7 HEAD)
DAY=$(git show -s --format=%cs "$SHA")
REVISIONS="$DEPLOY/.image-revisions"

if [ "$PREVIEW" = 1 ]; then
  TAG="telno:preview-$SHORT"
  PIN=TELNO_PREVIEW_IMAGE
  NEXT="docker compose -p telno-preview2 -f $DEPLOY/docker-compose.53-preview.yml up -d"
else
  TAG="telno:$DAY-$SHORT"
  PIN=TELNO_IMAGE
  NEXT="docker compose -f $DEPLOY/docker-compose.53.yml up -d --no-deps telno"
fi

echo "build: $SRC @ $SHORT — $(git show -s --format=%s "$SHA")"
echo "build: tag $TAG"

# What commit does this tag already hold? A label if this script built it,
# otherwise the recorded map (for images that predate this script).
tag_revision() {
  local rev
  rev=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$1" 2>/dev/null || true)
  if [ -z "$rev" ] && [ -f "$REVISIONS" ]; then
    rev=$(sed -nE "s#^$1=([0-9a-f]{40})\$#\1#p" "$REVISIONS" | tail -1)
  fi
  printf '%s' "$rev"
}

running_image() { docker inspect --format '{{.Config.Image}}' telno 2>/dev/null || true; }

# A pin is a deploy: whatever TELNO_IMAGE says is what `up -d` starts. Two builds
# on this host at once used to let a stale checkout finish last and pin its older
# image over the newer one already running — the switch then answered with old
# code until someone noticed the tag. Refuse that here, before the pin is
# written, and let --allow-rollback be the deliberate way back.
refuse_older() {
  local label=$1 ref=$2 rev old_day
  [ -n "$ref" ] || return 0
  rev=$(tag_revision "$ref")
  [ "$rev" = "$SHA" ] && return 0
  if [ -n "$rev" ] && git cat-file -e "${rev}^{commit}" 2>/dev/null; then
    # An image built from a commit main never saw is drift, not a version of
    # main. Comparing against it made one rogue build able to refuse every
    # release that would replace it — main stayed behind and the timer failed
    # on a loop. Say what is being replaced, then let main through.
    if ! on_origin "$rev"; then
      echo "build: warning: $label ($ref, ${rev:0:7}) is not on origin/main, so it is not a version to roll back; main replaces it" >&2
      return 0
    fi
    if git merge-base --is-ancestor "$SHA" "$rev"; then
      die "$SHORT is older than $label ($ref, ${rev:0:7}); refusing to pin a rollback.
       Revert the change as a new commit instead, or pass --allow-rollback on purpose."
    fi
    return 0
  fi
  # No shared history to compare: fall back to the commit date the tag names.
  old_day=$(printf '%s' "$ref" | sed -nE 's/^telno:([0-9]{4}-[0-9]{2}-[0-9]{2})-.*$/\1/p')
  if [ -n "$old_day" ] && [ "$DAY" \< "$old_day" ]; then
    die "$DAY ($SHORT) is older than $label ($ref, $old_day); refusing to pin a rollback.
       Revert the change as a new commit instead, or pass --allow-rollback on purpose."
  fi
}


# The repository, not a checkout, decides what production is. This host once held
# a commit that was never pushed, and pinning it would have made the switch run
# code origin/main had never seen. Ask main directly: fetch the ref if this
# checkout lacks it, deepen only when the commit is missing, and let a failed
# fetch read as "not on main" rather than as "probably fine".
on_origin() {
  local rev=$1
  [ -n "$rev" ] || return 1
  git rev-parse --verify --quiet 'origin/main^{commit}' >/dev/null 2>&1 \
    || git fetch --quiet origin '+refs/heads/main:refs/remotes/origin/main' 2>/dev/null \
    || return 1
  if ! git cat-file -e "${rev}^{commit}" 2>/dev/null; then
    git fetch --quiet origin "$rev" >/dev/null 2>&1 || true
  fi
  git cat-file -e "${rev}^{commit}" 2>/dev/null || return 1
  git merge-base --is-ancestor "$rev" origin/main 2>/dev/null && return 0
  # A shallow mirror stops at its tip, so a commit main does contain can look
  # foreign. Deepen once and ask again; if the history is already complete the
  # second answer is the real one.
  git fetch --quiet --deepen=200 origin '+refs/heads/main:refs/remotes/origin/main' >/dev/null 2>&1 || true
  git merge-base --is-ancestor "$rev" origin/main 2>/dev/null
}

if [ "$PIN" = TELNO_IMAGE ]; then
  if [ "$UNPUSHED_OK" = 1 ]; then
    echo "build: --allow-unpushed given; NOT checking against origin/main" >&2
  else
    on_origin "$SHA" || die "$SHORT is not on origin/main, so no deploy could name it.
       Push the commit first, or pass --allow-unpushed if this checkout is deliberately ahead."
    # Drift in what is running is the reason to deploy, not a reason to refuse:
    # blocking here would wedge the host on an off-main image forever. Say it
    # loudly, and let this build replace it with main.
    running_ref=$(running_image)
    running_rev=$(tag_revision "$running_ref")
    if [ -n "$running_ref" ] && ! on_origin "$running_rev"; then
      echo "build: warning: the running container ($running_ref) holds ${running_rev:0:7}, which origin/main does not contain; this build replaces it" >&2
    fi
    echo "build: $SHORT is on origin/main"
  fi
  if [ "$ROLLBACK_OK" = 1 ]; then
    echo "build: --allow-rollback given; NOT comparing against the running image" >&2
  else
    refuse_older "the running container" "$(running_image)"
    refuse_older "the pinned image" "$(envval TELNO_IMAGE)"
  fi
fi

if [ "$DRY" = 1 ]; then
  echo "build: dry run, nothing built."
  exit 0
fi

# Where the app lives inside the checkout: the monorepo kept it in
# apps/platform, this repository keeps it at the root. Whichever exists is
# what gets built, so a checkout does not have to know its own layout.
CTX="$SRC/apps/platform"
[ -d "$CTX" ] || CTX="$SRC"

if docker image inspect "$TAG" >/dev/null 2>&1; then
  HAVE=$(tag_revision "$TAG")
  if [ "$HAVE" = "$SHA" ]; then
    echo "build: $TAG already holds $SHORT, nothing to build."
  elif [ -z "$HAVE" ]; then
    die "$TAG exists and nothing records which commit it is; refusing to reuse it.
       Inspect it, retag it aside (docker tag $TAG $TAG-unknown), or delete it
       (docker rmi $TAG) if you are certain it is not the running image."
  else
    die "$TAG holds ${HAVE:0:7}, not $SHORT; refusing to retag one commit's name onto another."
  fi
else
  args=(
    build
    --label "org.opencontainers.image.revision=$SHA"
    --label "org.opencontainers.image.version=$SHORT"
    --build-arg "ASTERISK_VERSION=$ASTERISK_VERSION"
    -t "$TAG" "$CTX"
  )
  [ -n "$NODE_IMAGE" ] && args+=(--build-arg "NODE_IMAGE=$NODE_IMAGE")
  docker "${args[@]}"
  GOT=$(tag_revision "$TAG")
  [ "$GOT" = "$SHA" ] || die "tag verification failed: $TAG carries ${GOT:-nothing}, expected $SHA"
fi

# Record provenance for images that carry no label, then pin exactly what exists.
grep -qx "$TAG=$SHA" "$REVISIONS" 2>/dev/null || printf '%s=%s\n' "$TAG" "$SHA" >> "$REVISIONS"
python3 - "$PIN" "$TAG" "$DEPLOY/.env" <<'PY'
import io, re, sys
pin, tag, path = sys.argv[1:4]
s = io.open(path, encoding='utf-8').read()
new, n = re.subn(r'^' + pin + r'=.*$', pin + '=' + tag, s, flags=re.M)
if n == 0:
    new = s.rstrip('\n') + '\n' + pin + '=' + tag + '\n'
io.open(path, 'w', encoding='utf-8', newline='\n').write(new)
print('build: ' + pin + '=' + tag)
PY

echo
echo "next: $NEXT"
