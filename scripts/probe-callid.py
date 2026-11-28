#!/usr/bin/env python3
"""Prove the switch stamps the carrier's Call-ID on the browser's INVITE.

The stamp is the only thing that lets a page record name its call, and the only
honest way to check it used to be a real DID call: chan_pjsip builds the INVITE
to the browser itself, so nothing outside the switch can see those headers.

This originates a call that never touches the carrier -- Local/<extension> at
`[telno-probe]`, a context the generator emits for exactly this -- with the
PJSIP logger on, and reads the INVITE back out of the switch log. The probe
context sets its own marker (`probe-<epoch>`), so the value in the header can be
tied to this run rather than to whatever the last call left behind.

    python3 scripts/probe-callid.py            # extension 101
    python3 scripts/probe-callid.py --extension 103 --keep

Exit status is 0 when the header arrived with this run's marker, 1 when it did
not. It leaves the dialplan untouched: no context is added or removed, so there
is nothing to clean up and nothing to forget.
"""

import argparse
import re
import subprocess
import sys
import time

CONTAINER = "telno"
MARKER = re.compile(r"X-Telno-Call:\s*probe-(\d+)")
INVITE = re.compile(r"INVITE sip:[^\s]*transport=ws")
GOSUB = re.compile(r"gosub|non-existent destination", re.I)


def run(cmd):
    out = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return out.stdout


def cli(command):
    return run(["docker", "exec", CONTAINER, "asterisk", "-rx", command])


def invites(log):
    """Every INVITE to a WebSocket contact, as a block of log lines."""
    blocks, current = [], None
    for line in log.splitlines():
        if INVITE.search(line):
            current = [line]
        elif current is not None:
            current.append(line)
            if line.startswith("Content-Length"):
                blocks.append(current)
                current = None
    return blocks


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--extension", default="101")
    ap.add_argument("--wait", type=int, default=8, help="seconds to hold the probe call open")
    ap.add_argument("--keep", action="store_true", help="leave the PJSIP logger on")
    args = ap.parse_args()

    started = int(time.time())

    contact = run(["docker", "exec", CONTAINER, "asterisk", "-rx", "pjsip show contacts"])
    if "webrtc-%s" % args.extension not in contact:
        print("no registered contact for webrtc-%s: nothing to invite" % args.extension)
        print("open the softphone for that extension and let it register, then run this again")
        return 1

    cli("pjsip set logger on")
    try:
        cli("channel originate Local/%s@telno-probe application Wait %d" % (args.extension, args.wait))
        # The INVITE goes out as soon as the dial starts; a few seconds is enough
        # for the logger to have the whole message, and the call is held open so
        # the trace is not cut short.
        time.sleep(4)
        log = run(["docker", "logs", CONTAINER, "--since", "%ds" % (args.wait + 30)])
    finally:
        if not args.keep:
            cli("pjsip set logger off")

    blocks = invites(log)
    if not blocks:
        print("FAIL  no INVITE to a websocket contact in the last %ds" % (args.wait + 30))
        print("      the extension rang nowhere: check that the browser is registered")
        return 1

    newest = blocks[-1]
    text = "\n".join(newest)
    found = MARKER.search(text)
    errors = GOSUB.search(log)

    print("=" * 78)
    print("\n".join(line.rstrip("\r") for line in newest))
    print("=" * 78)

    if errors:
        print("FAIL  the switch logged a dialplan error, so the handler did not run:")
        for line in log.splitlines():
            if GOSUB.search(line):
                print("      " + line.split("] ", 1)[-1])
        return 1

    if not found:
        print("FAIL  the INVITE carries no X-Telno-Call: the pre-dial handler is not stamping")
        return 1

    marked = int(found.group(1))
    if marked < started - 10 or marked > started + args.wait + 30:
        print("FAIL  the header says probe-%d, which is not this run (started %d)" % (marked, started))
        return 1

    print("OK    X-Telno-Call: probe-%d arrived on the browser's INVITE from this run" % marked)
    return 0


if __name__ == "__main__":
    sys.exit(main())
