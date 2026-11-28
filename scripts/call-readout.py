#!/usr/bin/env python3
"""One readout for one DID call: carrier, switch and browser on a single timeline.

Three sources, otherwise read by eye:

  carrier  journalctl -u cantus-gateway  (invite, answered, BYE, CDR)
  switch   docker logs -t telno          (per-packet RTP timestamps)
  browser  the timeline the softphone exports at hangup (/data/timelines)

and it prints pickup -> first audio for each leg.

A page record and a carrier call are joined by the carrier's Call-ID, which the
switch stamps onto the browser leg as X-Telno-Call; the softphone records it, so
the match is by identifier and not by being the nearest thing in time. When a
record carries no identifier (an older build, or a call the switch never
stamped), the click has to fall inside one carrier call's window, and the page's
clock offset decides where that is -- measured from the moment the record was
sent and the moment the platform received it. A record that matches nothing is
reported as such and the switch's own answer time is used instead, because an
unmatched click is a plausible-looking wrong number.

    python3 scripts/call-readout.py                 # the last call
    python3 scripts/call-readout.py --call 7c97cdea # one call, by its Call-ID
    python3 scripts/call-readout.py --page rec.json # a record from a file
"""

import argparse
import datetime as dt
import json
import re
import select
import subprocess
import sys

UTC = dt.timezone.utc
TIMELINE_GLOB = "/data/timelines/*.json"


def run(cmd):
    """A list, never a shell string: docker's own output arrives on stderr."""
    out = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return out.stdout


def parse_iso(text):
    s = text.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    m = re.match(r"(.+?)\.(\d+)([+-]\d\d:\d\d)$", s)
    if m:
        s = "%s.%s%s" % (m.group(1), m.group(2)[:6].ljust(6, "0"), m.group(3))
    return dt.datetime.fromisoformat(s)


def secs(a, b):
    return (b - a).total_seconds()


def fmt(delta):
    return "     --  " if delta is None else "%+8.2fs" % delta


def wall(ts):
    return ts.astimezone(UTC).strftime("%H:%M:%S.%f")[:-3] if ts else "--"


def same_call(one, other):
    """Call-IDs travel with a host part; either may be the fuller form."""
    if not one or not other:
        return False
    return one == other or one in other or other in one


# ------------------------------------------------------------------ carrier --

def carrier(minutes):
    """Every carrier call in the window, oldest first."""
    out = run(["journalctl", "-u", "cantus-gateway", "--utc", "-o", "short-iso-precise",
               "--since", "-%d min" % minutes, "--no-pager"])
    events = []
    for line in out.splitlines():
        brace = line.find("{")
        if brace < 0:
            continue
        stamp, payload = line[:brace].strip(), line[brace:]
        try:
            event = json.loads(payload)
            event["_at"] = parse_iso(stamp.split()[0])
        except (ValueError, IndexError):
            continue
        if "kind" in event:
            events.append(event)

    calls = []
    for invite in (e for e in events if e.get("kind") == "trunk-invite"):
        call_id = invite.get("call")
        window = [e for e in events if e.get("call") == call_id]
        answered = next((e for e in window if e.get("kind") == "answered"), None)
        cdr = next((e for e in window if e.get("kind") == "cdr"), None)
        calls.append({
            "call": call_id,
            # The switch is invited on a second dialog with its own Call-ID, and
            # that is the one stamped onto the browser leg; the record names it,
            # so the carrier's call has to answer to both. That dialog's events
            # are keyed by its own id, not the carrier's, so it is found by the
            # time it was placed rather than by the call it belongs to.
            "peers": sorted({e.get("call") for e in events
                             if e.get("kind") == "peer-invite" and e.get("call")
                             and invite["_at"] - dt.timedelta(seconds=2) <= e["_at"]
                             <= (cdr["_at"] if cdr else invite["_at"] + dt.timedelta(minutes=3))}),
            "invite": invite,
            "answered": answered,
            "cdr": cdr,
            "byes": [e for e in window if "bye" in (e.get("kind") or "")],
            "start": invite["_at"],
            "end": (cdr["_at"] if cdr else invite["_at"] + dt.timedelta(minutes=3)),
        })
    return calls


# ------------------------------------------------------------------- switch --

RTP = re.compile(r"^(\S+?)\s+(Got|Sent)\s+RTP packet\s+(from|to)\s+(\S+)(.*)$")


def switch(minutes, start, end):
    out = run(["docker", "logs", "-t", "--since", "%dm" % minutes, "telno"])
    packets = []
    for line in out.splitlines():
        m = RTP.match(line)
        if not m:
            continue
        try:
            at = parse_iso(m.group(1))
        except ValueError:
            continue
        if (start and at < start) or (end and at > end):
            continue
        packets.append({"at": at, "dir": m.group(2), "peer": m.group(4),
                        "ice": "(via ICE)" in m.group(5)})
    return packets


def on_browser(packets):
    """Whose address is the browser's: only our sends carry `(via ICE)`."""
    for packet in packets:
        if packet["ice"]:
            return packet["peer"]
    return None


def first(packets, direction, browser_side, peer):
    for packet in packets:
        if packet["dir"] != direction:
            continue
        # Received packets never say "via ICE", so the leg is decided by the
        # address once the browser's is known.
        here = (packet["peer"] == peer) if peer else packet["ice"]
        if bool(here) is browser_side:
            return packet
    return None


# ------------------------------------------------------------------ browser --

def timeline(raw):
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    arm = data.get("arm") or {}
    if not arm.get("epoch"):
        return None
    base = dt.datetime.fromtimestamp(arm["epoch"] / 1000.0, UTC)

    def stamp(rel):
        return base + dt.timedelta(milliseconds=rel)

    record = {
        "extension": data.get("extension"),
        "callId": (data.get("callId") or "").strip(),
        "sent": dt.datetime.fromtimestamp(data["sentAt"] / 1000.0, UTC) if data.get("sentAt") else None,
        "received": dt.datetime.fromtimestamp(data["receivedAt"] / 1000.0, UTC) if data.get("receivedAt") else None,
        "click": None, "playing": None, "track": None, "warm": None,
        "first_in": None, "first_out": None, "cleared": None,
        "gum_call": None, "gum_ok": None,
    }
    for event in data.get("ev") or []:
        kind, rel = event.get("kind"), event.get("t", 0)
        if kind == "answer-click":
            # The page marks the moment Answer was pressed itself; a labelled
            # click only exists when the click listener happened to catch it.
            record["click"] = record["click"] or stamp(rel)
        elif kind == "click" and re.search(r"answer", event.get("label", ""), re.I):
            record["click"] = record["click"] or stamp(rel)
        elif kind == "warm-state":
            record["warm"] = dict(event)
        elif kind == "playing":
            record["playing"] = record["playing"] or stamp(rel)
        elif kind in ("track", "audio", "video"):
            record["track"] = record["track"] or stamp(rel)
        elif kind == "gum-called":
            record["gum_call"] = record["gum_call"] or stamp(rel)
        elif kind == "gum-ok":
            record["gum_ok"] = record["gum_ok"] or stamp(rel)
        elif kind == "poll":
            if event.get("in") and record["first_in"] is None:
                record["first_in"] = stamp(rel)
            if event.get("out") and record["first_out"] is None:
                record["first_out"] = stamp(rel)
            if record["playing"] and event.get("paused") is True and record["cleared"] is None:
                record["cleared"] = stamp(rel)
    return record


def load_timeline(page_arg, stdin_arg):
    if page_arg and page_arg != "-":
        try:
            return open(page_arg).read()
        except OSError as error:
            print("cannot read %s: %s" % (page_arg, error))
            return ""
    if stdin_arg and not sys.stdin.isatty():
        # An unconditional read hangs a run started over ssh, where stdin is an
        # open pipe with nothing behind it.
        ready, _, _ = select.select([sys.stdin], [], [], 0.2)
        if ready:
            text = sys.stdin.read()
            # A script run over ssh has stdin attached and already at EOF: that
            # is an empty read, not a record, and it must not hide the one the
            # switch exported.
            if text.strip():
                return text
    return run(["docker", "exec", "telno", "sh", "-c",
                "ls -t %s 2>/dev/null | head -1 | xargs -r cat" % TIMELINE_GLOB])


def offset_of(record):
    """The page's clock offset from the platform, or zero when it is unmeasurable."""
    if record and record["sent"] and record["received"]:
        return record["received"] - record["sent"]
    return dt.timedelta(0)


def pin(record, calls, wanted):
    """Which carrier call does this record belong to?

    The identifier decides when both sides carry one. Failing that, the click
    -- shifted by the measured clock offset -- has to fall inside exactly one
    call's window. `wanted` is the call the operator asked for: the record still
    has to agree with it, or the readout says the record is somebody else's.
    """
    offset = offset_of(record)
    if not record:
        return wanted, offset, "no page record", False

    call_id = record["callId"]

    def named_by(call):
        return any(same_call(call_id, one) for one in [call["call"]] + call.get("peers", []))

    if call_id and wanted and not named_by(wanted):
        return wanted, offset, "record names another call (%s)" % call_id, False
    if call_id:
        hits = [c for c in calls if named_by(c)]
        if len(hits) == 1:
            return hits[0], offset, "matched by SIP Call-ID", True
        if not hits and wanted:
            return wanted, offset, "record's Call-ID is not in this window", False

    if not record["click"]:
        return wanted, offset, "record has no answer click", False
    click = record["click"] + offset

    if wanted:
        if wanted["start"] <= click <= wanted["end"]:
            return wanted, offset, "click falls inside this call", True
        if wanted["answered"] and abs(secs(click, wanted["answered"]["_at"])) < 120:
            return wanted, offset, "click is %+.1fs from the answer" % secs(click, wanted["answered"]["_at"]), True
        return wanted, offset, "click is outside this call", False

    inside = [c for c in calls if c["start"] <= click <= c["end"]]
    if len(inside) == 1:
        return inside[0], offset, "click falls inside this call", True
    if len(inside) > 1:
        best = min(inside, key=lambda c: abs(secs(click, c["answered"]["_at"])) if c["answered"] else 1e9)
        return best, offset, "click falls inside %d calls, nearest answer chosen" % len(inside), True
    return None, offset, "click matches no call in the window", False


def describe_warm(warm):
    """What the ringing-time device request did, in the words that decide next steps."""
    if not warm.get("asked"):
        return "never asked while ringing"
    if warm.get("failed"):
        return "the warm-up failed" + (" after %.1fs" % (warm["waitedMs"] / 1000.0) if warm.get("waitedMs") else "")
    if warm.get("openMs") is not None:
        parts = ["held, opened in %.1fs" % (warm["openMs"] / 1000.0)]
        if warm.get("ringMs"):
            parts.append("after %.1fs of ringing" % (warm["ringMs"] / 1000.0))
        return ", ".join(parts)
    waited = "still opening"
    if warm.get("waitedMs"):
        waited += " after %.1fs" % (warm["waitedMs"] / 1000.0)
    if warm.get("ringMs"):
        waited += " (ring %.1fs)" % (warm["ringMs"] / 1000.0)
    return waited


# ------------------------------------------------------------------- report --

def report(call, record, offset, reason, matched, minutes):
    print("=" * 78)
    if not call:
        print("no carrier call to report")
    else:
        print("CALL   %s" % call["call"])
        print("       %s -> %s   invite %s" % (call["invite"].get("to"), call["invite"].get("did"),
                                              wall(call["start"])))
        if call["answered"]:
            print("RING   %s  (invite -> answered)" % fmt(secs(call["start"], call["answered"]["_at"])).strip())
        else:
            print("RING   never answered")

    packets = switch(minutes, call["start"], call["end"]) if call else []
    peer = on_browser(packets)

    # An unmatched click is not evidence: it belongs to some other call, so the
    # switch's own answer time is the honest start for these deltas.
    clicked = bool(matched and record and record["click"])
    pickup = (record["click"] + offset) if clicked else (call["answered"]["_at"] if call and call["answered"] else None)

    if record:
        label = "extension " + record["extension"] if record["extension"] else "record"
        print("PAGE   %s  ·  %s" % (label, reason))
        if offset:
            print("       page clock vs switch: %+.2fs" % offset.total_seconds())
        if record["callId"]:
            print("       record Call-ID: %s" % record["callId"])
        if record["warm"] is not None:
            print("       microphone at Answer: %s" % describe_warm(record["warm"]))

    print("-" * 78)
    if clicked:
        print("PICKUP %s  (browser Answer, pinned)" % wall(pickup))
    else:
        print("PICKUP %s  (switch answered%s)" % (wall(pickup), "" if record else "; no page record"))
    print()
    for name, direction, browser_side in (
        ("carrier -> switch ", "Got", False),
        ("switch  -> carrier", "Sent", False),
        ("switch  -> browser", "Sent", True),
        ("browser -> switch ", "Got", True),
    ):
        packet = first(packets, direction, browser_side, peer)
        if not packet:
            print("  %s   no RTP in the window" % name)
            continue
        print("  %s   %s  %s  %s" % (name, wall(packet["at"]),
                                     fmt(secs(pickup, packet["at"])) if pickup else "     --  ",
                                     packet["peer"]))

    if clicked:
        print()
        for name, key in (("mic opened         ", "gum_ok"),
                          ("browser track added ", "track"),
                          ("browser element play", "playing"),
                          ("browser 1st packet ", "first_in"),
                          ("browser 1st sent   ", "first_out")):
            moment = record[key]
            shifted = moment + offset if moment else None
            print("  %s   %s  %s" % (name, wall(shifted),
                                     fmt(secs(pickup, shifted)) if (shifted and pickup) else "     --  "))
        if record["cleared"]:
            print("  element cleared on hangup  %s" % wall(record["cleared"] + offset))

        print()
        if record["click"] and record["playing"]:
            # Both ends of this delta are on the page's clock, so skew cancels.
            print("RESULT pickup -> audible in the browser: %.2f s"
                  % secs(record["click"], record["playing"]))
            if record["gum_ok"]:
                print("       of which mic acquisition: %.2f s" % secs(record["click"], record["gum_ok"]))
            if record["track"]:
                print("       click -> SDP applied:    %.2f s" % secs(record["click"], record["track"]))
        leaving = first(packets, "Sent", True, peer)
        if pickup and leaving:
            print("       pickup -> first RTP leaving for the browser: %.2f s" % secs(pickup, leaving["at"]))
        if record["first_in"] and record["playing"]:
            print("       decoded packet -> element playing: %.2f s"
                  % secs(record["first_in"], record["playing"]))
    elif record:
        print()
        print("SKIP   the page record does not belong to this call, so its times are not used")

    if call:
        print("-" * 78)
        cdr = call["cdr"] or {}
        if cdr:
            print("MEDIA  %ss  rx %s  tx %s  (%s)" % (cdr.get("seconds"), cdr.get("rx_frames"),
                                                      cdr.get("tx_frames"), cdr.get("result")))
        for bye in call["byes"]:
            note = " code %s" % bye["code"] if bye.get("code") else ""
            if bye.get("why"):
                note += " " + bye["why"]
            print("BYE    %s %s%s" % (wall(bye["_at"]), bye.get("kind"), note))
    print("=" * 78)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=int, default=40)
    ap.add_argument("--call", default=None)
    ap.add_argument("--stdin", default="-")
    ap.add_argument("--page", default=None,
                    help="the timeline JSON: a path, or '-' for stdin; default is the"
                         " newest one the softphone exported into the container")
    args = ap.parse_args()

    calls = carrier(args.minutes)
    record = timeline(load_timeline(args.page, args.stdin))

    wanted = None
    if args.call:
        hits = [c for c in calls if args.call in (c["call"] or "")]
        wanted = hits[-1] if hits else None
        if not wanted:
            print("no call matching %s in the last %d minutes" % (args.call, args.minutes))
            return

    chosen, offset, reason, matched = pin(record, calls, wanted)
    if not chosen and calls:
        chosen = calls[-1]
    report(chosen, record, offset, reason, matched, args.minutes)


if __name__ == "__main__":
    main()
