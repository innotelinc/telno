#!/usr/bin/env bash
# Record the image a deploy just replaced as the one a rollback would want.
#
# release.sh calls this before pruning. TELNO_ROLLBACK_IMAGE has to be written
# then and not discovered later, because prune.sh keeps exactly what that key
# names: whatever the deploy replaced is gone otherwise.
set -euo pipefail

DEPLOY=${TELNO_DEPLOY:-/opt/telno-deploy}
ENV_FILE="$DEPLOY/.env"
OLD=${1:-}
NEW=${2:-}

if [ -z "$OLD" ] || [ -z "$NEW" ]; then
  echo "rollback-pin: usage: rollback-pin.sh OLD_PIN NEW_PIN" >&2
  exit 2
fi
[ -f "$ENV_FILE" ] || { echo "rollback-pin: no $ENV_FILE" >&2; exit 1; }

if [ "$OLD" = "$NEW" ]; then
  echo "rollback-pin: pin did not move ($NEW), leaving the rollback alone"
  exit 0
fi
if ! docker image inspect "$OLD" >/dev/null 2>&1; then
  echo "rollback-pin: $OLD is not on this host, not recording it as the way back"
  exit 0
fi
# An image that exists is not enough: a malformed tag can hold a label with no
# revision at all, and recording that as the rollback both names nothing and
# stops prune from protecting the real fallback.
OLD_REV=$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$OLD" 2>/dev/null || true)
case "$OLD_REV" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]*) : ;;
  *)
    echo "rollback-pin: $OLD carries no usable revision label (${OLD_REV:-none}), not recording it"
    exit 0
    ;;
  esac

# Existing with a hex label is still not proof this is a release: build.sh keeps
# .image-revisions for every tag it pinned, and an image made by hand (or a
# leftover from a rogue build) is not in it. Recording one of those would name a
# fallback that main never produced — and stop prune protecting the real one.
REVISIONS="$DEPLOY/.image-revisions"
if ! grep -qx "$OLD=$OLD_REV" "$REVISIONS" 2>/dev/null; then
  echo "rollback-pin: $OLD is not a build this host pinned ($REVISIONS has no entry for it), not recording it"
  exit 0
fi

if grep -q '^TELNO_ROLLBACK_IMAGE=' "$ENV_FILE"; then
  sed -i "s|^TELNO_ROLLBACK_IMAGE=.*|TELNO_ROLLBACK_IMAGE=$OLD|" "$ENV_FILE"
else
  printf 'TELNO_ROLLBACK_IMAGE=%s\n' "$OLD" >>"$ENV_FILE"
fi

GOT=$(sed -nE 's/^TELNO_ROLLBACK_IMAGE=(.*)$/\1/p' "$ENV_FILE" | tail -1)
[ "$GOT" = "$OLD" ] || { echo "rollback-pin: wrote $GOT, expected $OLD" >&2; exit 1; }
echo "rollback-pin: TELNO_ROLLBACK_IMAGE=$OLD (replaced by $NEW)"
