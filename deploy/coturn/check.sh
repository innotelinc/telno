#!/bin/sh
# Preflight for the TURN relay.
#
# Runs as a one-shot compose service that coturn depends on, so a broken relay
# configuration stops the deploy with one readable line instead of leaving coturn
# in a restart loop. Two failure modes it exists for:
#
#   * a missing config. A bind mount whose host path does not exist is created as
#     an empty *directory* by Docker, and coturn then silently falls back to its
#     built-in defaults: no realm, no auth, every interface — an open relay that
#     accepts any credential.
#
#   * a TURN_SECRET that does not match the file. The app mints credentials with
#     HMAC-SHA1(TURN_SECRET, "<expiry>:<identity>") and coturn verifies them with
#     its static-auth-secret, so a mismatch is invisible until every allocation
#     comes back 401 and hard-NAT clients quietly have no relay.
set -u

CONF="${TURN_CONF:-/etc/coturn/turnserver.conf}"

fatal() {
  echo "[coturn-check] FATAL: $*" >&2
  exit 78   # EX_CONFIG
}

[ -e "$CONF" ] || fatal "nothing at $CONF — the bind source is missing on the host, so Docker mounted nothing useful. Create it with the shared secret before starting the relay."
[ -f "$CONF" ] || fatal "$CONF is a directory, not a file. Docker creates one when the host path in the mount does not exist; point TURN_CONFIG_FILE at the real turnserver.conf."
[ -s "$CONF" ] || fatal "$CONF is empty. It must contain use-auth-secret, realm and static-auth-secret."
[ -r "$CONF" ] || fatal "$CONF is not readable by uid $(id -u). coturn runs as nobody, so the file needs to be owned by nobody:nogroup with mode 0440."

grep -q '^[[:space:]]*use-auth-secret' "$CONF" ||
  fatal "$CONF does not set use-auth-secret, so the credential scheme the app uses is not accepted at all."

SECRET=$(sed -n 's/^[[:space:]]*static-auth-secret=//p' "$CONF" | head -1 | tr -d '\r')
[ -n "$SECRET" ] || fatal "no static-auth-secret in $CONF. The relay cannot verify an app-minted credential without it."

[ -n "${TURN_SECRET:-}" ] ||
  fatal "TURN_SECRET is not set for this deployment, so the app cannot mint any credential the relay would accept. Set it in the env file that the app's compose reads."

if [ "$SECRET" != "$TURN_SECRET" ]; then
  # Lengths only: neither value may end up in a log.
  fatal "TURN_SECRET (${#TURN_SECRET} chars) does not match static-auth-secret in $CONF (${#SECRET} chars). Every allocation would be refused; make the two the same value."
fi

grep -q '^[[:space:]]*realm=' "$CONF" || fatal "no realm in $CONF; coturn needs one to answer a challenge."

echo "[coturn-check] ok: config present and readable, use-auth-secret set, realm set, TURN_SECRET matches"
