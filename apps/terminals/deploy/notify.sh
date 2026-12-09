#!/bin/sh
# notify.sh - one alert channel for the telno deploy/health units on i3.
#
# Sourced, not executed. It provides notify TITLE BODY and expects the caller to
# define log(). It tries the estate's ntfy first (the authenticated instance at
# 192.168.1.71:2586, credentials in /etc/innotel/ntfy.env, the same file
# fleet-deploy/estate-notify.sh reads), then ALERT_WEBHOOK / ALERT_NTFY_TOPIC from
# /root/coolify-health.env. A host with no channel configured still runs: it logs
# that the alert had nowhere to go and returns non-zero.
#
# The ntfy password never reaches a command line: it goes to curl through -u read
# from the sourced file inside a subshell, which keeps it out of this script's
# environment and out of any caller's.

notify() {
    _nt_title=$1
    _nt_body=$2

    log "NOTIFY [$_nt_title] $_nt_body"

    _nt_env=${NTFY_ENV_FILE:-/etc/innotel/ntfy.env}
    if [ -r "$_nt_env" ]; then
        (
            set -a
            # shellcheck disable=SC1090
            . "$_nt_env"
            set +a
            [ -n "${NTFY_TOPIC:-}" ] || exit 1
            curl -fsS -m 10 -u "${NTFY_USER:-}:${NTFY_PASSWORD:-}" \
                -H "Title: $_nt_title" -H "Priority: high" \
                -d "$_nt_body" "${NTFY_URL:-http://192.168.1.71:2586}/$NTFY_TOPIC"
        ) >/dev/null 2>&1 && return 0
        log "WARN ntfy post failed ($_nt_env)"
    fi

    if [ -n "${ALERT_WEBHOOK:-}" ]; then
        _nt_json=$(printf '{"text":"%s: %s"}' "$_nt_title" "$_nt_body" | tr -d '\n')
        curl -fsS -m 10 -H 'Content-Type: application/json' -d "$_nt_json" \
            "$ALERT_WEBHOOK" >/dev/null 2>&1 && return 0
        log "WARN alert webhook post failed"
    fi

    if [ -n "${ALERT_NTFY_TOPIC:-}" ]; then
        curl -fsS -m 10 -d "$_nt_title: $_nt_body" \
            "https://ntfy.sh/$ALERT_NTFY_TOPIC" >/dev/null 2>&1 && return 0
        log "WARN ntfy.sh post failed"
    fi

    log "WARN no alert channel delivered this message"
    return 1
}
