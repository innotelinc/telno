#!/usr/bin/env python3
"""One readout for one DID call: carrier, switch and browser on a single timeline.

Pulls three sources that are otherwise read by eye:

  carrier  journalctl -u cantus-gateway  (invite, answered, CDR, BYE)
  switch   docker logs -t telno          (per-packet RTP timestamps)
  browser  the softphone's sampler, as JSON on stdin (optional)

and prints pickup -> first audio per leg.  The browser clock is anchored to the
wall clock by the sampler itself (`arm.epoch`), so its events sit on the same
timeline as the switch's.

Usage:
    python3 readout.py                     # carrier + switch only
    python3 readout.py < page.json         # ... plus the browser side
    python3 readout.py --call 493e493c     # a specific call instead of the last
"""

import argparse
import datetime as dt
import json
import re
import select
import subprocess
import sys

UTC = dt.timezone.utc


def run(cmd):
    """A list, never a shell string: docker's own output arrives on stderr."""
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    return p.stdout


def as_map(ts):
    return ts.astimezone(UTC)


def parse_iso(text):
    """2026-11-28T07:16:10.028123456Z -> aware datetime."""
    s = text.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    # python keeps microseconds only: trim nanoseconds.
    m = re.match(r"(.+?)\.(\d+)([+-]\d\d:\d\d)$", s)
    if m:
        s = "%s.%s%s" % (m.group(1), m.group(2)[:6].ljust(6, "0"), m.group(3))
    return dt.datetime.fromisoformat(s)


def seconds(a, b):
    return (b - a).total_seconds()


def fmt(delta):
    if delta is None:
        return "     --  "
    return "%+8.2fs" % delta


def wall(ts):
    return as_map(ts).strftime("%H:%M:%S.%f")[:-3] if ts else "--"


# ------------------------------------------------------------------ carrier --

def gateway(minutes, wanted):
    out = run(["journalctl", "-u", "cantus-gateway", "--utc", "-o", "short-iso-precise",
               "--since", "-%d min" % minutes, "--no-pager"])
    events = []
    for line in out.splitlines():
        brace = line.find("{")
        if brace < 0:
            continue
        stamp, payload = line[:brace].strip(), line[brace:]
        try:
            ev = json.loads(payload)
        except ValueError:
            continue
        if "kind" not in ev:
            continue
        try:
            ev["_at"] = parse_iso(stamp.split()[0])
        except ValueError:
            continue
        events.append(ev)

    trunks = [e for e in events if e.get("kind") == "trunk-invite"]
    if not trunks:
        return None, events
    invite = trunks[-1]
    if wanted:
        for e in reversed(trunks):
            if wanted in (e.get("call") or ""):
                invite = e
                break
    call = invite.get("call")
    window = [e for e in events if e.get("call") == call
              or (e.get("kind") == "cdr" and e.get("call") == call)]
    answered = next((e for e in window if e.get("kind") == "answered"), None)
    cdr = next((e for e in window if e.get("kind") == "cdr"), None)
    byes = [e for e in window if "bye" in (e.get("kind") or "")]
    return {
        "call": call,
        "invite": invite,
        "answered": answered,
        "cdr": cdr,
        "byes": byes,
        "peer_invite": next((e for e in events if e.get("kind") == "peer-invite"
                             and e.get("did") == invite.get("did")
                             and e["_at"] >= invite["_at"]), None),
    }, events


# ------------------------------------------------------------------- switch --

RTP = re.compile(r"^(\S+?)\s+(Got|Sent)\s+RTP packet\s+(from|to)\s+(\S+)(.*)$")


def switch(minutes, start, end):
    out = run(["docker", "logs", "-t", "--since", "%dm" % minutes, "telno"])
    packets = []
    answers = []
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
            packets.append({
                "at": at,
                "dir": m.group(2),
                "peer": m.group(4),
                "ice": "(via ICE)" in m.group(5),
                "line": line,
            })
            continue
        if "Transmitting SIP response" in line and "WSS" in line:
            try:
                answers.append(parse_iso(line.split()[0]))
            except (ValueError, IndexError):
                pass
    return packets, answers


def browser_peer(packets):
    """Whose address is the browser's: only our sends carry `(via ICE)`."""
    for p in packets:
        if p["ice"]:
            return p["peer"]
    return None


def first(packets, direction, on_browser, peer):
    for p in packets:
        if p["dir"] != direction:
            continue
        # Received packets never say "via ICE", so the leg is decided by the
        # address once the browser's is known.
        here = (p["peer"] == peer) if peer else p["ice"]
        if bool(here) is on_browser:
            return p
    return None


# ------------------------------------------------------------------ browser --

def browser(raw):
    try:
        data = json.loads(raw)
    except ValueError:
        return None
    arm = data.get("arm") or {}
    epoch = arm.get("epoch")
    perf = arm.get("perf") or 0
    if not epoch:
        return None
    base = dt.datetime.fromtimestamp(epoch / 1000.0, UTC)

    def at(rel):
        return base + dt.timedelta(milliseconds=rel - (perf - perf))

    evs = data.get("ev") or []
    out = {"events": [], "click": None, "playing": None, "track": None, "first_in": None,
           "first_out": None, "cleared": None, "gum_call": None, "gum_ok": None}

    def stamp(rel):
        return base + dt.timedelta(milliseconds=rel)

    for e in evs:
        kind = e.get("kind")
        rel = e.get("t", 0)
        if kind == "click" and re.search(r"answer", e.get("label", ""), re.I):
            if out["click"] is None:
                out["click"] = stamp(rel)
        elif kind == "playing" and out["playing"] is None:
            out["playing"] = stamp(rel)
        elif kind in ("track", "audio", "video") and out["track"] is None:
            # The sampler's track event carried the track's kind in the same key
            # as the event name, so both spellings mean "tracks arrived".
            out["track"] = stamp(rel)
        elif kind == "gum-called":
            if out["gum_call"] is None:
                out["gum_call"] = stamp(rel)
        elif kind == "gum-ok":
            if out["gum_ok"] is None:
                out["gum_ok"] = stamp(rel)
        elif kind == "poll":
            if e.get("in") and out["first_in"] is None and e["in"] > 0:
                out["first_in"] = stamp(rel)
            if e.get("out") and out["first_out"] is None and e["out"] > 0:
                out["first_out"] = stamp(rel)
            if out["playing"] and e.get("paused") is True:
                if out["cleared"] is None:
                    out["cleared"] = stamp(rel)
        out["events"].append(e)
    return out


# ------------------------------------------------------------------- report --

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--minutes", type=int, default=40)
    ap.add_argument("--call", default=None)
    ap.add_argument("--stdin", default="-")
    ap.add_argument("--page", default=None,
                    help="the timeline JSON: a path, or '-' for stdin; default is the"
                         " newest one the softphone exported into the container")
    args = ap.parse_args()

    # The page exports its own timeline at hangup, so the default source is the
    # container's copy -- no injected JavaScript, no open tab to ask.
    raw = ""
    if args.page and args.page != "-":
        try:
            raw = open(args.page).read()
        except OSError as error:
            print("cannot read %s: %s" % (args.page, error))
    elif args.stdin and not sys.stdin.isatty():
        # Reading stdin unconditionally hangs a run that was started over ssh,
        # where stdin is an open pipe with nothing behind it.
        ready, _, _ = select.select([sys.stdin], [], [], 0.2)
        if ready:
            raw = sys.stdin.read()
    if not raw.strip():
        raw = run(["docker", "exec", "telno", "sh", "-c",
                   "ls -t /data/timelines/*.json 2>/dev/null | head -1 | xargs -r cat"])

    gw, _ = gateway(args.minutes, args.call)
    page = browser(raw) if raw.strip() else None

    print("=" * 78)
    if not gw:
        print("no carrier call in the last %d min" % args.minutes)
        start = end = None
    else:
        inv = gw["invite"]
        start = inv["_at"]
        end = (gw["cdr"]["_at"] + dt.timedelta(seconds=5)) if gw["cdr"] else start + dt.timedelta(minutes=3)
        print("CALL   %s" % gw["call"])
        print("       %s -> %s   invite %s" % (inv.get("to"), inv.get("did"), wall(start)))

    packets, answers = switch(args.minutes, start, end)

    if gw:
        ans = gw["answered"]["_at"] if gw["answered"] else None
        if ans:
            print("RING   %s  (invite -> answered)" % fmt(seconds(start, ans)).strip())
        else:
            print("RING   never answered")

    # The browser PC's clock and the switch's are not the same clock. The track
    # event lands where the switch answers, so the difference between them is the
    # skew, and the page's absolute times are moved onto the switch's timeline.
    skew = dt.timedelta(0)
    if page and page.get("track") and gw and gw["answered"]:
        skew = gw["answered"]["_at"] - page["track"]

    def on_switch(ts):
        return ts + skew if ts else None

    # The moment the browser pressed Answer is the pickup we care about; without
    # the page, the switch answering is the closest honest stand-in.
    pickup = on_switch((page or {}).get("click")) or (gw["answered"]["_at"] if gw and gw["answered"] else None)

    print("-" * 78)
    print("PICKUP %s%s" % (wall(pickup), "  (browser Answer)" if page and page.get("click") else "  (switch answered)"))

    peer = browser_peer(packets)
    legs = [
        ("carrier -> switch ", first(packets, "Got", False, peer)),
        ("switch  -> carrier", first(packets, "Sent", False, peer)),
        ("switch  -> browser", first(packets, "Sent", True, peer)),
        ("browser -> switch ", first(packets, "Got", True, peer)),
    ]
    print()
    for name, p in legs:
        if not p:
            print("  %s   no RTP in the window" % name)
            continue
        print("  %s   %s  %s  %s" % (name, wall(p["at"]), fmt(seconds(pickup, p["at"])), p["peer"]))

    if page:
        print()
        if abs(skew) > dt.timedelta(seconds=1):
            print("  (page clock vs switch: %+.1fs, times below are on the switch's clock)"
                  % skew.total_seconds())
        for name, key in (("mic opened         ", "gum_ok"),
                          ("browser track added ", "track"),
                          ("browser element play", "playing"),
                          ("browser 1st packet ", "first_in"),
                          ("browser 1st sent   ", "first_out")):
            ts = on_switch(page.get(key))
            print("  %s   %s  %s" % (name, wall(ts), fmt(seconds(pickup, ts)) if ts else "     --  "))
        if page.get("cleared"):
            print("  element cleared on hangup  %s" % wall(on_switch(page["cleared"])))

    print()
    if page and page.get("playing") and page.get("click"):
        # Both ends of this delta are on the browser's clock, so skew cancels.
        print("RESULT pickup -> audible in the browser: %.2f s"
              % seconds(page["click"], page["playing"]))
        if page.get("gum_ok"):
            print("       of which mic acquisition: %.2f s" % seconds(page["click"], page["gum_ok"]))
        if page.get("track"):
            print("       click -> SDP applied:    %.2f s" % seconds(page["click"], page["track"]))
    to_browser = first(packets, "Sent", True, peer)
    if to_browser and pickup:
        print("       pickup -> first RTP leaving for the browser: %.2f s"
              % seconds(pickup, to_browser["at"]))
    if page and page.get("first_in") and page.get("playing"):
        print("       decoded packet -> element playing: %.2f s"
              % seconds(page["first_in"], page["playing"]))

    if gw:
        print("-" * 78)
        cdr = gw["cdr"] or {}
        if cdr:
            print("MEDIA  %ss  rx %s  tx %s  (%s)" % (
                cdr.get("seconds"), cdr.get("rx_frames"), cdr.get("tx_frames"), cdr.get("result")))
        for b in gw["byes"]:
            code = b.get("code")
            note = " code %s" % code if code else ""
            if b.get("what"):
                note += " " + b["what"]
            print("BYE    %s %s%s" % (wall(b["_at"]), b.get("kind"), note))
    print("=" * 78)


if __name__ == "__main__":
    main()
