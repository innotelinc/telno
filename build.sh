#!/usr/bin/env bash
# Build the Telno platform image from apps/platform.
#
#   ./build.sh                 telno:<commit date>-<sha7>
#   ./build.sh --tag telno:x   a specific tag
#
# The tag names the commit it contains, the same contract the deployment
# builder uses: an image called telno:2026-12-02-0fb45c7 always holds 0fb45c7.
set -euo pipefail

cd "$(dirname "$0")"
TAG=""
while [ $# -gt 0 ]; do
  case "$1" in
    --tag) TAG=${2:?--tag needs a value}; shift 2 ;;
    *) echo "build: unknown argument $1" >&2; exit 2 ;;
  esac
done

if [ -n "$(git status --porcelain)" ]; then
  echo "build: the tree has uncommitted changes, so no tag could name this build:" >&2
  git status --short >&2
  exit 1
fi

SHA=$(git rev-parse HEAD)
SHORT=$(git rev-parse --short=7 HEAD)
DAY=$(git show -s --format=%cs "$SHA")
TAG=${TAG:-telno:$DAY-$SHORT}

echo "build: $(git show -s --format=%s "$SHA") ($SHORT)"
echo "build: tag $TAG"
docker build \
  --label "org.opencontainers.image.revision=$SHA" \
  --label "org.opencontainers.image.version=$SHORT" \
  --build-arg "ASTERISK_VERSION=${ASTERISK_VERSION:-22-current}" \
  ${NODE_IMAGE:+--build-arg "NODE_IMAGE=$NODE_IMAGE"} \
  -t "$TAG" \
  apps/platform
echo "build: $TAG"
