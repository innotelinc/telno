#!/usr/bin/env bash
# Drop telno images no deploy can still reach.
#
# An image is kept when it is any of:
#   * what the running container is,
#   * the pin (TELNO_IMAGE) `up -d` would start,
#   * the named rollback (TELNO_ROLLBACK_IMAGE),
#   * referenced by any container, running or stopped (docker ps -a), so a
#     stopped-but-live container is never left pointing at a missing image.
# Every other telno:* tag is a build that main has moved past.
#
# Build cache is deliberately left alone: it is one shared cache, not a set of
# tagged images, and on this host every record was used within the last day, so
# a prune would cost the next build a full re-download to save nothing.
#
#   ./prune.sh             remove
#   ./prune.sh --dry-run   say what would go
set -euo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
ENV_FILE="$DEPLOY/.env"
DRY=0
case "${1:-}" in
  --dry-run) DRY=1 ;;
  "") ;;
  *) echo "prune: unknown argument '$1' (try --dry-run)" >&2; exit 2 ;;
esac

[ -f "$ENV_FILE" ] || { echo "prune: no $ENV_FILE" >&2; exit 1; }
envval() { sed -nE "s/^$1=(.*)$/\1/p" "$ENV_FILE" | tail -1; }

# A rollback key that names nothing is worse than no key: it reads as "keep
# something" while protecting nothing, and would let this script delete the only
# images left to fall back to. Refuse rather than guess.
ROLLBACK=$(envval TELNO_ROLLBACK_IMAGE)
if [ -n "$ROLLBACK" ] && ! docker image inspect "$ROLLBACK" >/dev/null 2>&1; then
  echo "prune: TELNO_ROLLBACK_IMAGE=$ROLLBACK is not on this host; refusing to prune" >&2
  echo "prune: point it at an image that exists (or unset it) before pruning" >&2
  exit 1
fi

KEEP=()
keep() { [ -n "${1:-}" ] && KEEP+=("$1"); return 0; }
keep "$(docker inspect --format '{{.Config.Image}}' telno 2>/dev/null || true)"
keep "$(envval TELNO_IMAGE)"
keep "$(envval TELNO_ROLLBACK_IMAGE)"
while read -r img; do keep "$img"; done < <(docker ps -a --format '{{.Image}}')

kept() {
  local tag=$1 k
  for k in ${KEEP[@]+"${KEEP[@]}"}; do
    [ "$tag" = "$k" ] && return 0
  done
  return 1
}

removed=0
while read -r tag; do
  [ -n "$tag" ] || continue
  if kept "$tag"; then
    echo "keep   $tag"
  elif [ "$DRY" = 1 ]; then
    echo "would  $tag"
    removed=$((removed + 1))
  else
    echo "remove $tag"
    docker rmi "$tag" >/dev/null
    removed=$((removed + 1))
  fi
done < <(docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^telno:' | sort || true)

if [ "$DRY" = 1 ]; then
  echo "prune: $removed image(s) would be removed (nothing touched)"
else
  echo "prune: $removed image(s) removed"
fi
