#!/usr/bin/env python3
"""Place a real call through the switch and measure how the audio arrives.

Why this exists: "the audio sounds choppy" is not something a dashboard can
answer. Choppiness has three different causes — the media socket timing out
while the agent thinks, the switch and the audio server disagreeing about the
codec, and the model simply taking too long to start talking — and they look
identical from outside. This probe places one genuine call over the real
dialplan and records the numbers that tell them apart:

  first_audio_ms  time from answer to the agent's first audio frame. A long
                  silence here is the model, not the network.
  turn_ms         time from the end of what the caller said to the agent's
                  next word. This is what a person calls "it is slow".
  gaps            audio frames that arrived late enough to be heard as a
                  stutter. One or two is the switch; a stream of them is the
                  media socket.
  frames/s        whether the stream ran at the telephone's own pace (50).

It is the scripted caller from the interview rehearsal without the interview:
one spoken line, then listening. It exits non-zero when the call fails or when
the audio is bad enough that a person would notice, so it can run unattended:

    python3 tools/voice-probe.py --json /var/log/telno/voice-probe.json

Needs the switch's AMI secret and the Deepgram key the agent already uses, so
run it on the host that runs the estate (root, no arguments required).
"""
import argparse
import asyncio
import json
import os
import socket
import struct
import subprocess
import sys
import time
import urllib.request
import uuid
from array import array

PROBE_NUMBER = os.environ.get("VOICE_PROBE_NUMBER", "15125550199")
FRAME = 320                  # 20 ms of 8 kHz linear16
SPEECH_RMS = 420             # above this a frame carries a voice
SILENCE_RMS = 120            # below this the line is quiet
GAP_MS = 150                 # a late frame is heard as a stutter at this point
FIRST_AUDIO_LIMIT_MS = 6000  # longer than this and the caller hears nothing
TURN_LIMIT_MS = 12000        # one turn is allowed to be this slow
MAX_GAPS = 6                 # more late frames than this is a bad stream
CALLER_LINE = "Yes, I agree to this call being recorded, and I'm in Texas."


def rms(pcm):
    """Level of one linear16 frame (audioop was removed in Python 3.13)."""
    samples = array("h")
    samples.frombytes(pcm[: len(pcm) - (len(pcm) % 2)])
    if not samples:
        return 0
    return int((sum(sample * sample for sample in samples) / len(samples)) ** 0.5)


def log(message):
    print(f"{time.strftime('%H:%M:%S')} {message}", file=sys.stderr, flush=True)


def deepgram_key():
    out = subprocess.check_output(
        [
            "docker", "exec", "dograh-postgres-1", "psql", "-U", "postgres",
            "-d", "postgres", "-tAc",
            "select credentials::jsonb->>'api_key' from provider_connections where id=2",
        ]
    )
    key = out.decode().strip()
    if not key:
        raise SystemExit("no Deepgram key in provider_connections")
    return key


def speak(text, key):
    """The caller's one line, as 8 kHz linear PCM, whole frames only."""
    url = ("https://api.deepgram.com/v1/speak?model=aura-asteria-en"
           "&encoding=linear16&sample_rate=8000&container=none")
    request = urllib.request.Request(url, data=json.dumps({"text": text}).encode(), method="POST")
    request.add_header("Authorization", f"Token {key}")
    request.add_header("Content-Type", "application/json")
    with urllib.request.urlopen(request, timeout=45) as response:
        pcm = response.read()
    return pcm[: len(pcm) - (len(pcm) % FRAME)]


def ami_originate(did, context, port, token):
    secret = open("/var/lib/docker/volumes/telno_telno-data/_data/ami.secret").read().strip()
    sock = socket.create_connection(("127.0.0.1", 5038), timeout=15)
    stream = sock.makefile("rwb")

    def send(fields):
        for key, value in fields.items():
            stream.write(f"{key}: {value}\r\n".encode())
        stream.write(b"\r\n")
        stream.flush()

    def read_until(pattern):
        seen = []
        deadline = time.time() + 20
        while time.time() < deadline:
            line = stream.readline().decode(errors="replace").strip()
            if not line:
                continue
            seen.append(line)
            if pattern in line:
                return seen
        return seen

    send({"Action": "Login", "Username": "telno", "Secret": secret, "Events": "off"})
    if not any("Authentication accepted" in line for line in read_until("Authentication accepted")):
        raise SystemExit("AMI login failed")
    send({
        "Action": "Originate",
        "Channel": f"Local/{did}@{context}",
        "Application": "AudioSocket",
        "Data": f"{token},127.0.0.1:{port}",
        # The number the platform's grader ignores: a probe's run is a health
        # check, not an interview, and must not appear on the reports page.
        "CallerID": f'"Voice Probe" <{PROBE_NUMBER}>',
        "Timeout": "30000",
        "Async": "true",
        "ActionID": f"voice-probe-{int(time.time())}",
    })
    log("originate: " + " | ".join(read_until("Response:")))
    return sock


class Call:
    """What one call looked like from the audio side."""

    def __init__(self, clip):
        self.clip = clip
        self.buffer = b""
        self.connected_at = None
        self.frames = 0
        self.agent_frames = 0
        self.first_audio_ms = None
        self.last_frame_at = None
        self.gaps = 0
        self.max_gap_ms = 0
        self.caller_started = None
        self.caller_ended = None
        self.turn_ms = None
        self.agent_spoke_since_caller = False
        self.done = asyncio.Event()
        self.quiet_since = None

    def on_audio(self, pcm, now):
        self.frames += 1
        if self.last_frame_at is not None:
            gap = (now - self.last_frame_at) * 1000
            if gap > GAP_MS:
                self.gaps += 1
                self.max_gap_ms = max(self.max_gap_ms, int(gap))
        self.last_frame_at = now
        level = rms(pcm)
        if level >= SPEECH_RMS:
            self.agent_frames += 1
            if self.first_audio_ms is None:
                self.first_audio_ms = int((now - self.connected_at) * 1000)
            if self.caller_ended and self.turn_ms is None:
                self.turn_ms = int((time.monotonic() - self.caller_ended) * 1000)
            self.agent_spoke_since_caller = True
            self.quiet_since = None
            return
        if level <= SILENCE_RMS:
            if self.quiet_since is None:
                self.quiet_since = now
            # The call is done when the agent has answered, said something and
            # then gone quiet: waiting longer only spends minutes.
            elif self.turn_ms is not None and self.agent_spoke_since_caller and now - self.quiet_since > 5:
                self.done.set()

    def report(self, seconds):
        frames_per_second = self.frames / seconds if seconds else 0
        checks = {
            "answered": self.frames > 0,
            "agent_audio": self.agent_frames > 0,
            "first_audio": (self.first_audio_ms or 0) < FIRST_AUDIO_LIMIT_MS,
            "turn": (self.turn_ms or 0) < TURN_LIMIT_MS,
            "gaps": self.gaps <= MAX_GAPS,
            "pacing": 40 <= frames_per_second <= 60,
        }
        return {
            "ok": all(checks.values()),
            "checks": checks,
            "first_audio_ms": self.first_audio_ms,
            "turn_ms": self.turn_ms,
            "gaps": self.gaps,
            "max_gap_ms": self.max_gap_ms,
            "frames": self.frames,
            "agent_frames": self.agent_frames,
            "frames_per_second": round(frames_per_second, 1),
            "seconds": round(seconds, 1),
        }


async def run(args):
    token = str(uuid.uuid4())
    clip = speak(CALLER_LINE, deepgram_key())
    call = Call(clip)
    log(f"caller line is {len(clip) / 16000:.1f}s of speech")

    async def handle(reader, writer):
        call.connected_at = time.monotonic()

        async def reader_loop():
            while True:
                header = await reader.readexactly(3)
                kind, length = struct.unpack(">BH", header)
                payload = await reader.readexactly(length) if length else b""
                if kind == 0x10:
                    call.on_audio(payload, time.monotonic())
                elif kind == 0x00:
                    call.done.set()
                    return

        async def writer_loop():
            started = time.monotonic()
            sent = 0
            # The caller says its line after a beat, then holds the line open.
            while not call.done.is_set() and time.monotonic() - started < args.timeout:
                if call.buffer:
                    frame, call.buffer = call.buffer[:FRAME], call.buffer[FRAME:]
                elif call.caller_started is None and time.monotonic() - started > 2:
                    call.caller_started = time.monotonic()
                    call.buffer = call.clip
                    log("speaking the caller's line")
                    frame, call.buffer = call.buffer[:FRAME], call.buffer[FRAME:]
                else:
                    if call.caller_started and call.caller_ended is None:
                        call.caller_ended = time.monotonic()
                        log("caller line finished, listening")
                    frame = b"\x00" * FRAME
                writer.write(struct.pack(">BH", 0x10, len(frame)) + frame)
                await writer.drain()
                sent += 1
                target = started + sent * 0.02
                delay = target - time.monotonic()
                if delay > 0:
                    await asyncio.sleep(delay)

        tasks = [asyncio.create_task(reader_loop()), asyncio.create_task(writer_loop())]
        await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        for task in tasks:
            task.cancel()
        try:
            writer.close()
            await writer.wait_closed()
        except Exception:
            pass

    server = await asyncio.start_server(handle, "127.0.0.1", args.port)
    connection = ami_originate(args.did, args.context, args.port, token)
    started = time.monotonic()
    try:
        await asyncio.wait_for(call.done.wait(), timeout=args.timeout + 20)
    except asyncio.TimeoutError:
        log("no completed exchange before the deadline")
    finally:
        server.close()
        connection.close()
    report = call.report(time.monotonic() - started)
    report["at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    report["did"] = args.did
    return report


def main():
    parser = argparse.ArgumentParser(description="Measure the audio of one real call.")
    parser.add_argument("--did", default=os.environ.get("VOICE_PROBE_DID", "14132643964"))
    parser.add_argument("--context", default="registry")
    parser.add_argument("--port", type=int, default=9099)
    parser.add_argument("--timeout", type=int, default=75)
    parser.add_argument("--json", default="", help="also write the report here")
    args = parser.parse_args()
    report = asyncio.run(run(args))
    text = json.dumps(report, indent=2)
    print(text)
    if args.json:
        os.makedirs(os.path.dirname(args.json) or ".", exist_ok=True)
        with open(args.json, "w") as handle:
            handle.write(text + "\n")
    sys.exit(0 if report["ok"] else 1)


if __name__ == "__main__":
    main()
