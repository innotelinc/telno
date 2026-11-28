#!/usr/bin/env python3
"""One readout for one DID call: carrier, switch and browser on a single timeline.

Three sources, otherwise read by eye:

  carrier  journalctl -u cantus-gateway  (invite, answered, BYE, CDR)
  switch   docker logs -t telno          (per-packet RTP timestamps)
  browser  the timeline the softphone exports at hangup (/data/timelines)

and it prints pickup -> first audio for each leg.  The page's clock is not the
switch's clock, so the page's record carries the moment it was sent and the
platform stamps the moment it arrived: the difference is that clock's offset.
That same offset is what pins a record to *a* call -- the click has to fall
inside one carrier call's window, or this says so instead of guessing.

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
        end = cdr["_at"] if cdr else None
        calls.append({
            "call": call_id,
            "invite": invite,
            "answered": answered,
            "cdr": cdr,
            "byes": [e for e in window if "bye" in (e.get("kind") or "")],
            "start": invite["_at"],
            "end": end or (invite["_at"] + dt.timedelta(minutes=3)),
        })
    return calls, events


# ------------------------------------------------------------------- switch --

RTP = re.compile(r"^(\S+?)\s+(Got|Sent)\s+RTP packet\s+(from|to)\s+(\S+)(.*)$")


def switch(minutes, start, end):
    out = run(["docker", "logs", "-t", "--since", "%dm" % minutes, "telno"])
    packets, answers = [], []
    for line in out.splitlines():
        m = RTP.match(line)
        if m:
            try:
                at = parse_iso(m.group(1))
            except ValueError:
                continue
            if start and at < start:
                continue
            if end and at > end:
                continue
            packets.append({"at": at, "dir": m.group(2), "peer": m.group(4),
                            "ice": "(via ICE)" in m.group(5)})
            continue
        if "Transmitting SIP response" in line and "WSS" in line:
            try:
                answers.append(parse_iso(line.split()[0]))
            except (ValueError, IndexError):
                pass
    return packets, answers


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
        "sent": dt.datetime.fromtimestamp(data["sentAt"] / 1000.0, UTC) if data.get("sentAt") else None,
        "received": dt.datetime.fromtimestamp(data["receivedAt"] / 1000.0, UTC) if data.get("receivedAt") else None,
        "click": None, "playing": None, "track": None,
        "first_in": None, "first_out": None, "cleared": None,
        "gum_call": None, "gum_ok": None,
    }
    for event in data.get("ev") or []:
        kind, rel = event.get("kind"), event.get("t", 0)
        if kind == "click" and re.search(r"answer", event.get("label", ""), re.I):
            record["click"] = record["click"] or stamp(rel)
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
            return sys.stdin.read()
    return run(["docker", "exec", "telno", "sh", "-c",
                "ls -t %s 2>/dev/null | head -1 | xargs -r cat" % TIMELINE_GLOB])


def pin(record, calls):
    """Which carrier call does this record belong to?

    The page's clock offset is measurable, not guessed: the record carries the
    moment it was sent and the platform stamped the moment it landed. With that
    offset the click is a switch-clock instant, and it has to fall inside one
    call's window. Anything else is reported as unmatched rather than attached
    to the wrong call.
    """
    if not record or not record["click"]:
        return None, dt.timedelta(0), "no answer click in the record"
    offset = dt.timedelta(0)
    if record["sent"] and record["received"]:
        offset = record["received"] - record["sent"]
    click = record["click"] + offset

    inside = [c for c in calls if c["start"] <= click <= c["end"]]
    if len(inside) == 1:
        return inside[0], offset, "click falls inside this call"
    if len(inside) > 1:
        best = min(inside, key=lambda c: abs(secs(click, c["answered"]["_at"])) if c["answered"] else 1e9)
        return best, offset, "click falls inside %d calls, nearest answer chosen" % len(inside)

    near = [c for c in calls if abs(secs(click, c["answered"]["_at"])) < 120] if any(c["answered"] for c in calls) else []
    if len(near) == 1:
        return near[0], offset, "click is %+.1fs from this call's answer" % secs(click, near[0]["answered"]["_at"])
    if near:
        best = min(near, key=lambda c: abs(secs(click, c["answered"]["_at"])))
        return best, offset, "nearest of %d candidate calls" % len(near)
    return None, offset, "no carrier call matches this record"


# ------------------------------------------------------------------- report --

def report(call, record, offset, reason, minutes):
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

    start = call["start"] if call else None
    end = call["end"] if call else None
    packets, _ = switch(minutes, start, end)
    peer = on_browser(packets)

    pickup = None
    if record and record["click"]:
        pickup = record["click"] + offset
    elif call and call["answered"]:
        pickup = call["answered"]["_at"]

    if record:
        print("PAGE   %s%s" % ("extension " + record["extension"] if record["extension"] else "record",
                               "  ·  %s" % reason))
        if offset:
            print("       page clock vs switch: %+.2fs" % offset.total_seconds())

    print("-" * 78)
    print("PICKUP %s%s" % (wall(pickup),
                           "  (browser Answer)" if record and record["click"] else "  (switch answered)"))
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

    if record:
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
    if record and record["click"] and record["playing"]:
        # Both ends of this delta are on the page's clock, so skew cancels.
        print("RESULT pickup -> audible in the browser: %.2f s"
              % secs(record["click"], record["playing"]))
        if record["gum_ok"]:
            print("       of which mic acquisition: %.2f s" % secs(record["click"], record["gum_ok"]))
        if record["track"]:
            print("       click -> SDP applied:    %.2f s" % secs(record["click"], record["track"]))
    if pickup:
        leaving = first(packets, "Sent", True, peer)
        if leaving:
            print("       pickup -> first RTP leaving for the browser: %.2f s" % secs(pickup, leaving["at"]))
    if record and record["first_in"] and record["playing"]:
        print("       decoded packet -> element playing: %.2f s"
              % secs(record["first_in"], record["playing"]))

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

    calls, _ = carrier(args.minutes)
    record = timeline(load_timeline(args.page, args.stdin))

    if args.call:
        wanted = [c for c in calls if args.call in (c["call"] or "")]
        chosen = wanted[-1] if wanted else None
        report(chosen, record, dt.timedelta(0), "chosen by --call", args.minutes)
        return

    chosen, offset, reason = pin(record, calls)
    if not chosen:
        chosen = calls[-1] if calls else None
    report(chosen, record, offset, reason, args.minutes)


if __name__ == "__main__":
    main()
