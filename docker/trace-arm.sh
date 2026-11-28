#!/bin/sh
# Arm Asterisk's RTP packet trace at boot.
#
# `rtp set debug on` is a runtime flag: every Asterisk start clears it, so every
# deploy used to clear the packet timestamps `scripts/call-readout.py` needs, and
# a call made before somebody noticed had no leg timing to read. Arming it here
# means the trace is on from the first second after a restart.
#
# Asterisk needs a moment to open its control socket, so the flag is retried
# rather than set once. A diagnostic that cannot be enabled must not take the
# switch down with it: this always exits 0.
set -u

i=0
while [ "$i" -lt 60 ]; do
  if asterisk -rx 'core show version' >/dev/null 2>&1; then
    # Asterisk's own reply goes to the log: "RTP Packet Debugging Enabled" is
    # the switch saying the trace is on, not this script claiming it.
    reply=$(asterisk -rx 'rtp set debug on' 2>&1)
    echo "[trace-arm] ${reply:-the CLI gave no reply}" 
    exit 0
  fi
  i=$((i + 1))
  sleep 2
done

echo "[trace-arm] Asterisk did not answer the CLI within 120s; trace not armed" >&2
exit 0
