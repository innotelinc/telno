#!/usr/bin/env bash
# Fail when the vendored voice agent has drifted from the release image it is
# meant to match.
#
# The vendored tree once sat three alembic revisions behind the image in
# service. Nothing noticed until a source build was deployed and refused to
# start, because the missing pieces only exist at runtime. This check compares
# the two before an image is built or a deploy is called done.
#
#   DOGRAH_RELEASE_IMAGE=dograhai/dograh-api:1.53.0 tools/check-dograh-sync.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
PYPROJECT="$ROOT/apps/dograh/api/pyproject.toml"
CHANGELOG="$ROOT/apps/dograh/CHANGELOG.md"

version=$(sed -n 's/^version *= *"\([0-9][0-9.]*\)".*/\1/p' "$PYPROJECT" | head -1)
if [ -z "$version" ]; then
  echo "check-dograh-sync: no version in apps/dograh/api/pyproject.toml" >&2
  exit 1
fi

changelog_version=$(sed -n 's/^## \([0-9][0-9.]*\).*/\1/p' "$CHANGELOG" | head -1)
if [ "$version" != "$changelog_version" ]; then
  echo "check-dograh-sync: pyproject says $version but CHANGELOG starts at ${changelog_version:-nothing}" >&2
  exit 1
fi

image=${DOGRAH_RELEASE_IMAGE:-dograhai/dograh-api:$version}
local_revisions=$(find "$ROOT/apps/dograh/api/alembic/versions" -maxdepth 1 -name '*.py' | wc -l | tr -d ' ')
release_revisions=$(docker run --rm --entrypoint sh "$image" \
  -c 'ls /app/api/alembic/versions/*.py | wc -l' | tr -d ' ')

if [ "$local_revisions" != "$release_revisions" ]; then
  echo "check-dograh-sync: apps/dograh has $local_revisions alembic revisions, $image has $release_revisions" >&2
  echo "check-dograh-sync: sync apps/dograh to the $version tree before building an API image" >&2
  exit 1
fi

# The route whose absence marked the stale tree.
if ! docker run --rm --entrypoint sh "$image" \
  -c 'grep -q "\"/me\"" /app/api/routes/auth.py'; then
  echo "check-dograh-sync: $image has no /api/v1/auth/me route" >&2
  exit 1
fi

echo "check-dograh-sync: apps/dograh matches $image ($local_revisions revisions)"
