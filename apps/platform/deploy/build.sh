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
#   ./build.sh              build HEAD, pin TELNO_IMAGE, print the deploy command
#   ./build.sh --preview    build HEAD into TELNO_PREVIEW_IMAGE instead
#   ./build.sh --dry-run    print what it would do, change nothing
set -euo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
PREVIEW=0
DRY=0
for arg in "$@"; do
  case "$arg" in
    --preview) PREVIEW=1 ;;
    --dry-run) DRY=1 ;;
    *) echo "build: unknown argument $arg" >&2; exit 2 ;;
  esac
done

cd "$DEPLOY" || { echo "build: no $DEPLOY" >&2; exit 1; }
die() { echo "build: $*" >&2; exit 1; }
envval() { sed -nE "s/^$1=(.*)$/\1/p" "$DEPLOY/.env" | tail -1; }

[ -f "$DEPLOY/.env" ] || die "no $DEPLOY/.env"
SRC=$(envval TELNO_SRC); SRC=${SRC:-/opt/telno}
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

if [ "$DRY" = 1 ]; then
  echo "build: dry run, nothing built."
  exit 0
fi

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
    -t "$TAG" .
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
