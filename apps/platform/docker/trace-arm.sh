#!/bin/sh
# Arm Asterisk's RTP packet trace at boot.
#
# `rtp set debug on` is a runtime flag: every Asterisk start clears it, so every
# deploy used to clear the packet timestamps `scripts/call-readout.py` needs, and
# a call made before somebody noticed had no leg timing to read. Arming it here
# means the trace is on from the first second after a restart.
#
# The CLI answers before the module that owns the command is loaded, so "the CLI
# replied" is not the same as "the trace is on": a boot that only waited for the
# CLI got `No such command 'rtp set debug on'` and left the trace off. This waits
# for the command itself to answer, and reports the switch's own words either
# way. A diagnostic that cannot be enabled must not take the switch down with
# it, so the budget is finite and this always exits 0.
set -u

i=0
reply=''
while [ "$i" -lt 90 ]; do
  reply=$(asterisk -rx 'rtp set debug on' 2>&1)
  case "$reply" in
    *"Debugging Enabled"*)
      echo "[trace-arm] $reply"
      exit 0
      ;;
  esac
  i=$((i + 1))
  sleep 2
done

echo "[trace-arm] not armed after 180s: $reply" >&2
exit 0
