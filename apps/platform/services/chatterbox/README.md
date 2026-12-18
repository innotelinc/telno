# Chatterbox voice service

Optional local voice-cloning service for Telno. It wraps
[resemble-ai/chatterbox](https://github.com/resemble-ai/chatterbox) (MIT) and
serves:

| Endpoint | Purpose |
|---|---|
| `GET /health` | service, model and device state |
| `POST /synthesize` | zero-shot TTS in a reference voice (8 kHz WAV) |
| `POST /convert` | batch voice conversion with `ChatterboxVC` (8 kHz WAV) |
| `WS /convert/stream` | live chunked voice conversion (16 kHz PCM in and out) |

## Start it

With the platform on the same host (loopback only):

```bash
docker compose --profile voice-clone up -d telno-chatterbox
```

On a separate host, use the standalone compose file in this directory and set
`CHATTERBOX_IMAGE`, `CHATTERBOX_API_KEY` and `CHATTERBOX_HOST=0.0.0.0` in its
`.env`:

```bash
cd apps/platform/services/chatterbox
docker compose up -d
```

Then set these in `.env` and restart the platform:

```bash
CHATTERBOX_URL=http://127.0.0.1:8060
VOICE_CLONE_PROVIDER=chatterbox
CHATTERBOX_MODEL=nano
CHATTERBOX_DEVICE=auto
CHATTERBOX_PRELOAD=true
CHATTERBOX_THREADS=0
```

`nano` is the CPU-friendly TTS model. Use `turbo` or `multilingual` on a GPU
host, or set `CHATTERBOX_DEVICE=cpu` to force CPU. The service fetches model
weights on first use; the compose profile keeps them in the `chatterbox-cache`
volume. With `CHATTERBOX_PRELOAD=true` it loads the TTS and voice-conversion
models in the background at startup, so the first call does not wait for them.
`CHATTERBOX_THREADS=0` lets PyTorch use all CPU cores.

The image installs the upstream Chatterbox commit that added Nano support
(`ChatterboxTurboTTS.from_pretrained(..., nano=True)`), because the 0.1.7 PyPI
release does not have it. For Nano and Turbo, voice conversion reuses the
model's meanflow S3Gen decoder instead of the base 10-step decoder, which is
much faster on CPU.

CPU performance still depends on the host. On a 4-core desktop CPU, a 1-second
chunk takes about 2 seconds to convert, and batch conversion runs at roughly
1.7x slower than real time. Live streaming stays bounded by skipping silent
chunks and dropping the oldest chunk when the queue is full. Use a GPU host
for continuous low-latency conversation.

When the platform runs on a different host, bind the service on the LAN and set
a shared key on both sides:

```bash
CHATTERBOX_HOST=0.0.0.0
CHATTERBOX_API_KEY=change-me-long-random
```

The platform sends `Authorization: Bearer <CHATTERBOX_API_KEY>` on HTTP and
WebSocket requests. `/health` stays readable without the key so a local
healthcheck can probe it. Do not expose the service to the public internet.

## Streaming protocol

`WS /convert/stream` accepts raw little-endian signed 16-bit mono PCM at 16 kHz.
The first text message starts a session:

```json
{
  "type": "start",
  "reference_base64": "<the accepted caller sample>",
  "sample_rate": 16000,
  "chunk_seconds": 1.0
}
```

The service answers immediately and embeds the reference in the background:

```json
{ "type": "ready", "sampleRate": 16000, "chunkSeconds": 1.0, "device": "cpu" }
```

Embedding a reference is a model pass over the whole clip and can take from a
couple of seconds to well over a minute on a busy CPU host, so `ready` does not
wait for it. Each binary message is a PCM frame. The service accumulates frames into
roughly `chunk_seconds` chunks (0.3–3 s), skips chunks below a silence
threshold, runs `ChatterboxVC` on each speech chunk in a worker thread, and
sends converted 16 kHz PCM binary frames back as they finish. A bounded queue
drops the oldest chunk if the CPU falls behind and sends a `warning` text
message, so latency stays bounded instead of growing with the call. Send
`{"type":"stop"}` or close the socket to end the session.

Consent is enforced by the platform, not here: the service only receives
samples that were accepted against a recorded consent statement and a live
call.

Batch audio is JSON base64 in and 8 kHz mono 16-bit WAV out. CPU performance
depends on the model and host; the streaming endpoint reports `ready` before
audio starts and does not claim a real-time factor.
