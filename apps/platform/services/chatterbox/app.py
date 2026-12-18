"""Local Chatterbox voice service for Telno.

Wraps Resemble AI's chatterbox-tts (MIT) behind a small HTTP + WebSocket API:

  GET  /health          service, model and device state
  POST /synthesize      speak text in the voice of a reference clip (zero-shot TTS)
  POST /convert         convert speech into the voice of a reference clip (ChatterboxVC)
  WS   /convert/stream  stream 16 kHz PCM chunks through ChatterboxVC and get
                        converted PCM chunks back as they are produced

Audio is JSON base64 in, 8 kHz mono 16-bit WAV out for the batch endpoints.
The streaming endpoint uses raw little-endian signed 16-bit mono PCM at 16 kHz
in both directions. The consent gate lives in the platform, not here: this
service only receives samples that were accepted against a recorded consent
statement and a live call.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import hashlib
import io
import json
import os
import tempfile
import threading
import wave
from pathlib import Path

import numpy as np
import torch
import torchaudio
from fastapi import FastAPI, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.responses import JSONResponse, Response

app = FastAPI(title="Telno Chatterbox voice service", version="1.1.1")

MODEL = os.environ.get("CHATTERBOX_MODEL", "nano").strip().lower()
CONFIGURED_DEVICE = os.environ.get("CHATTERBOX_DEVICE", "").strip()
API_KEY = os.environ.get("CHATTERBOX_API_KEY", "").strip()
PRELOAD = os.environ.get("CHATTERBOX_PRELOAD", "").strip().lower() in ("1", "true", "yes", "on")
THREADS = int(os.environ.get("CHATTERBOX_THREADS", "0") or "0")
STREAM_RATE = 16000
MAX_BYTES = 8 * 1024 * 1024
LOCK = threading.Lock()
# Reference embeddings persist under the cache volume: an embedding costs one
# model pass over the whole clip (tens of seconds on a busy CPU), so a stream
# must not pay for it again after a service restart.
REF_CACHE_DIR = Path(os.environ.get("CHATTERBOX_REF_CACHE", str(Path.home() / ".cache" / "chatterbox-vc")))
_tts_model = None
_vc_model = None
_vc_ref_cache: dict[str, dict] = {}
_vc_ref_order: list[str] = []


def pick_device() -> str:
    if CONFIGURED_DEVICE and CONFIGURED_DEVICE.lower() != "auto":
        return CONFIGURED_DEVICE
    if torch.cuda.is_available():
        return "cuda"
    mps = getattr(torch.backends, "mps", None)
    if mps and mps.is_available():
        return "mps"
    return "cpu"


DEVICE = pick_device()
if THREADS > 0:
    torch.set_num_threads(THREADS)


def _authorized(headers) -> bool:
    if not API_KEY:
        return True
    value = headers.get("authorization") or headers.get("Authorization") or ""
    return value == f"Bearer {API_KEY}"


@app.middleware("http")
async def require_api_key(request, call_next):
    # Health is readable on loopback/inside the deployment so a healthcheck can
    # ask whether the model is loaded without carrying the key.
    if request.url.path != "/health" and not _authorized(request.headers):
        return JSONResponse({"detail": "unauthorized"}, status_code=401)
    return await call_next(request)


def _get_tts():
    global _tts_model
    if _tts_model is not None:
        return _tts_model
    if MODEL in ("turbo", "nano"):
        from chatterbox.tts_turbo import ChatterboxTurboTTS

        _tts_model = ChatterboxTurboTTS.from_pretrained(device=DEVICE, nano=(MODEL == "nano"))
    elif MODEL in ("english", "original"):
        from chatterbox.tts import ChatterboxTTS

        _tts_model = ChatterboxTTS.from_pretrained(device=DEVICE)
    else:
        from chatterbox.mtl_tts import ChatterboxMultilingualTTS

        _tts_model = ChatterboxMultilingualTTS.from_pretrained(device=DEVICE, t3_model="v3")
    return _tts_model


def _get_vc():
    global _vc_model
    if _vc_model is not None:
        return _vc_model
    from chatterbox.vc import ChatterboxVC

    if MODEL in ("nano", "turbo"):
        # The base voice-conversion checkpoint uses the 10-step flow decoder.
        # Nano and Turbo ship a meanflow decoder (1-2 steps) that shares the
        # same S3Gen layout and reference embedding, so reuse it for live
        # conversion instead of paying the 10-step cost on every chunk.
        from huggingface_hub import snapshot_download
        from safetensors.torch import load_file
        from chatterbox.models.s3gen import S3Gen

        repo_id = "ResembleAI/chatterbox-nano" if MODEL == "nano" else "ResembleAI/chatterbox-turbo"
        local = snapshot_download(repo_id=repo_id, allow_patterns=["s3gen_meanflow.safetensors"])
        s3gen = S3Gen(meanflow=True)
        s3gen.load_state_dict(load_file(str(Path(local) / "s3gen_meanflow.safetensors")), strict=True)
        s3gen.to(DEVICE).eval()
        _vc_model = ChatterboxVC(s3gen, DEVICE)
    else:
        _vc_model = ChatterboxVC.from_pretrained(DEVICE)
    return _vc_model


def _preload() -> None:
    """Load models in the background so the first call does not wait for them."""
    try:
        with LOCK:
            _get_tts()
        print(f"[chatterbox] preloaded TTS model={MODEL} device={DEVICE}", flush=True)
    except Exception as exc:  # noqa: BLE001 - preload must not crash the service
        print(f"[chatterbox] TTS preload failed: {exc}", flush=True)
    try:
        with LOCK:
            _get_vc()
        print(f"[chatterbox] preloaded VC model device={DEVICE}", flush=True)
    except Exception as exc:  # noqa: BLE001 - preload must not crash the service
        print(f"[chatterbox] VC preload failed: {exc}", flush=True)


@app.on_event("startup")
def startup() -> None:
    if PRELOAD:
        threading.Thread(target=_preload, name="chatterbox-preload", daemon=True).start()


def _decode(value, name: str) -> bytes:
    text = str(value or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail=f"Missing {name}")
    if text.startswith("data:") and "," in text:
        text = text.split(",", 1)[1]
    try:
        data = base64.b64decode(text, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise HTTPException(status_code=400, detail=f"{name} is not valid base64 audio") from exc
    if not data:
        raise HTTPException(status_code=400, detail=f"{name} is empty")
    if len(data) > MAX_BYTES:
        raise HTTPException(status_code=413, detail=f"{name} is too large")
    return data


def _write_temp(data: bytes, directory: str, name: str) -> str:
    path = Path(directory) / f"{name}.wav"
    path.write_bytes(data)
    return str(path)


def _wav_bytes(pcm: bytes, sample_rate: int, channels: int = 1) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as file:
        file.setnchannels(channels)
        file.setsampwidth(2)
        file.setframerate(sample_rate)
        file.writeframes(pcm)
    return out.getvalue()


def _mono(wav, sample_rate: int, target_rate: int):
    if torch.is_tensor(wav):
        wav = wav.detach().cpu().float()
    else:
        wav = torch.from_numpy(np.asarray(wav)).float()
    if wav.dim() == 1:
        wav = wav.unsqueeze(0)
    if wav.shape[0] > 1:
        wav = wav.mean(dim=0, keepdim=True)
    if sample_rate != target_rate:
        wav = torchaudio.functional.resample(wav, sample_rate, target_rate)
    return wav.squeeze(0).clamp(-1.0, 1.0)


def _pcm16(wav, sample_rate: int, target_rate: int, fade_ms: int = 0) -> bytes:
    x = _mono(wav, sample_rate, target_rate)
    if fade_ms > 0 and x.numel() > 2:
        n = min(x.numel() // 2, max(1, int(target_rate * fade_ms / 1000)))
        ramp = torch.linspace(0.0, 1.0, n)
        x = x.clone()
        x[:n] *= ramp
        x[-n:] *= torch.flip(ramp, [0])
    return (x * 32767.0).to(torch.int16).numpy().tobytes()


def _wav8k(wav, sample_rate: int) -> bytes:
    """Convert a model tensor to 8 kHz mono 16-bit PCM WAV."""
    return _wav_bytes(_pcm16(wav, sample_rate, 8000), 8000)


def _remember_ref(key: str, ref) -> None:
    _vc_ref_cache[key] = ref
    if key in _vc_ref_order:
        _vc_ref_order.remove(key)
    _vc_ref_order.append(key)
    while len(_vc_ref_order) > 8:
        stale = _vc_ref_order.pop(0)
        _vc_ref_cache.pop(stale, None)


def _vc_ref(model, reference: bytes) -> str:
    """Embed one reference clip and keep it for every chunk of that stream."""
    key = hashlib.sha256(reference).hexdigest()
    if key in _vc_ref_cache:
        _remember_ref(key, _vc_ref_cache[key])
        return key
    cached = REF_CACHE_DIR / f"{key}.pt"
    if cached.exists():
        try:
            ref = torch.load(str(cached), map_location=DEVICE, weights_only=False)
            if isinstance(ref, dict) and "prompt_token" in ref:
                model.ref_dict = ref
                _remember_ref(key, ref)
                return key
        except Exception as exc:  # noqa: BLE001 - a damaged entry is re-embedded
            print(f"[chatterbox] reference cache read failed: {exc}", flush=True)
    with tempfile.TemporaryDirectory(prefix="chatterbox-vc-ref-") as tmp:
        reference_path = _write_temp(reference, tmp, "reference")
        with torch.inference_mode():
            model.set_target_voice(reference_path)
    _remember_ref(key, model.ref_dict)
    try:
        REF_CACHE_DIR.mkdir(parents=True, exist_ok=True)
        tmp_path = cached.with_suffix(".tmp")
        torch.save(
            {name: (value.detach().cpu() if torch.is_tensor(value) else value) for name, value in model.ref_dict.items()},
            str(tmp_path),
        )
        tmp_path.replace(cached)
    except Exception as exc:  # noqa: BLE001 - caching is best effort
        print(f"[chatterbox] reference cache write failed: {exc}", flush=True)
    return key


def _prepare_stream_voice(reference: bytes) -> str:
    with LOCK:
        model = _get_vc()
        return _vc_ref(model, reference)


def _convert_stream_chunk(ref_key: str, pcm: bytes) -> bytes:
    samples = np.frombuffer(pcm, dtype="<i2")
    if samples.size == 0:
        return b""
    floats = samples.astype(np.float32) / 32768.0
    rms = float(np.sqrt(np.mean(floats * floats)))
    # Silence should pass through as silence: sending it to the voice model
    # costs CPU and can invent a sound where the speaker made none.
    if rms < 0.004:
        return np.zeros(samples.size, dtype="<i2").tobytes()
    with LOCK:
        model = _get_vc()
        ref = _vc_ref_cache.get(ref_key)
        if ref is None:
            raise HTTPException(status_code=400, detail="the stream reference is no longer loaded")
        s3gen = model.s3gen
        # Straight into the model: no temp WAV, no librosa reload, no Perth
        # watermark. The batch endpoints keep the watermark; on a live call the
        # watermarker and the file round-trip cost more than the conversion
        # itself and every second of that is latency the caller hears.
        with torch.inference_mode():
            audio = torch.from_numpy(floats).float().to(model.device)[None, :]
            speech_tokens, _ = s3gen.tokenizer(audio)
            # One meanflow step: the nano/turbo flow decoder is trained for
            # one-step sampling, and the default of two costs twice the flow
            # time for no gain. Measured on the 4-core CPU this brings a 2 s
            # chunk to about real time instead of 1.5x slower.
            wav, _ = s3gen.inference(speech_tokens=speech_tokens, ref_dict=ref, n_cfm_timesteps=1)
            wav = wav.squeeze(0).detach().cpu().numpy()
    return _pcm16(torch.from_numpy(wav).unsqueeze(0), model.sr, STREAM_RATE, fade_ms=5)


async def _safe_send_json(ws: WebSocket, payload: dict) -> None:
    try:
        await ws.send_json(payload)
    except Exception:  # noqa: BLE001 - the peer may already be gone
        pass


@app.get("/health")
def health():
    return {
        "ok": True,
        "service": "chatterbox",
        "version": "1.1.1",
        "model": MODEL,
        "device": DEVICE,
        "ttsLoaded": _tts_model is not None,
        "vcLoaded": _vc_model is not None,
        "streaming": True,
        "streamSampleRate": STREAM_RATE,
        "apiKeyRequired": bool(API_KEY),
        "preload": PRELOAD,
    }


@app.post("/synthesize")
def synthesize(payload: dict):
    text = str(payload.get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="text is required")
    reference = _decode(payload.get("reference_base64"), "reference_base64")
    language_id = str(payload.get("language_id") or "en").strip()[:16] or "en"

    with LOCK:
        model = _get_tts()
        with tempfile.TemporaryDirectory(prefix="chatterbox-tts-") as tmp:
            reference_path = _write_temp(reference, tmp, "reference")
            try:
                with torch.inference_mode():
                    options = {"audio_prompt_path": reference_path}
                    if MODEL not in ("turbo", "nano", "english", "original"):
                        options["language_id"] = language_id
                    wav = model.generate(text[:2000], **options)
            except Exception as exc:  # noqa: BLE001 - the provider error belongs in the response
                raise HTTPException(status_code=500, detail=f"speech generation failed: {exc}") from exc
            return Response(content=_wav8k(wav, model.sr), media_type="audio/wav")


@app.post("/convert")
def convert(payload: dict):
    source = _decode(payload.get("audio_base64"), "audio_base64")
    reference = _decode(payload.get("reference_base64"), "reference_base64")

    with LOCK:
        model = _get_vc()
        with tempfile.TemporaryDirectory(prefix="chatterbox-vc-") as tmp:
            source_path = _write_temp(source, tmp, "source")
            reference_path = _write_temp(reference, tmp, "reference")
            try:
                with torch.inference_mode():
                    wav = model.generate(audio=source_path, target_voice_path=reference_path)
            except Exception as exc:  # noqa: BLE001 - the provider error belongs in the response
                raise HTTPException(status_code=500, detail=f"voice conversion failed: {exc}") from exc
            return Response(content=_wav8k(wav, model.sr), media_type="audio/wav")


@app.websocket("/convert/stream")
async def convert_stream(ws: WebSocket):
    """Bidirectional chunked conversion for a live call.

    The browser/platform sends raw 16 kHz mono int16 PCM frames. This endpoint
    slices them into ~1 second chunks, runs ChatterboxVC on each chunk in a
    worker thread, and sends converted 16 kHz PCM back as each chunk finishes.
    A small bounded queue drops the oldest chunk if the CPU falls behind, so
    latency stays bounded instead of growing with the call.
    """
    if not _authorized(ws.headers):
        await ws.close(code=4401)
        return
    await ws.accept()
    embed_task = None
    try:
        first = await asyncio.wait_for(ws.receive_text(), timeout=15)
        start = json.loads(first)
        if start.get("type") != "start":
            raise ValueError("the first message must be start")
        reference = _decode(start.get("reference_base64"), "reference_base64")
        try:
            chunk_seconds = float(start.get("chunk_seconds") or 1.0)
        except (TypeError, ValueError):
            chunk_seconds = 1.0
        chunk_seconds = max(0.3, min(3.0, chunk_seconds))
        # Answer ready before the reference is embedded. Embedding is a model
        # pass over the whole clip, and on a busy CPU host it can take far
        # longer than a client's ready timeout (measured from 2 s to over 140 s
        # for the same 15 s clip). Audio that arrives while it runs waits in the
        # inbox; the first converted chunk goes out as soon as embedding ends.
        embed_task = asyncio.create_task(asyncio.to_thread(_prepare_stream_voice, reference))
        await ws.send_json(
            {
                "type": "ready",
                "sampleRate": STREAM_RATE,
                "chunkSeconds": chunk_seconds,
                "device": DEVICE,
            }
        )
    except Exception as exc:  # noqa: BLE001 - report a clean error to the caller
        if embed_task is not None and not embed_task.done():
            embed_task.cancel()
        detail = getattr(exc, "detail", None) or str(exc)
        await _safe_send_json(ws, {"type": "error", "message": str(detail)})
        try:
            await ws.close(code=1008)
        except Exception:  # noqa: BLE001
            pass
        return

    chunk_bytes = max(2, int(STREAM_RATE * 2 * chunk_seconds))
    inbox: asyncio.Queue[bytes | None] = asyncio.Queue(maxsize=3)
    dropped = 0

    async def receiver() -> None:
        nonlocal dropped
        pending = bytearray()
        try:
            while True:
                message = await ws.receive()
                if message.get("type") == "websocket.disconnect":
                    break
                data = message.get("bytes")
                if data is not None:
                    pending.extend(data)
                    while len(pending) >= chunk_bytes:
                        chunk = bytes(pending[:chunk_bytes])
                        del pending[:chunk_bytes]
                        if inbox.full():
                            try:
                                inbox.get_nowait()
                                dropped += 1
                            except asyncio.QueueEmpty:
                                pass
                        await inbox.put(chunk)
                    continue
                text = message.get("text")
                if text is not None:
                    try:
                        command = json.loads(text)
                    except (TypeError, ValueError):
                        continue
                    if isinstance(command, dict) and command.get("type") == "stop":
                        break
        except WebSocketDisconnect:
            pass
        except Exception:  # noqa: BLE001 - closed socket ends the stream
            pass
        finally:
            try:
                inbox.put_nowait(None)
            except asyncio.QueueFull:
                pass

    async def processor() -> None:
        nonlocal dropped
        try:
            try:
                ref_key = await embed_task
            except Exception as exc:  # noqa: BLE001 - the reference could not be embedded
                await _safe_send_json(ws, {"type": "error", "message": f"conversion failed: {exc}"})
                return
            while True:
                chunk = await inbox.get()
                if chunk is None:
                    break
                if dropped:
                    count, dropped = dropped, 0
                    await ws.send_json(
                        {"type": "warning", "message": f"{count} audio chunk(s) dropped to keep the stream live"}
                    )
                try:
                    converted = await asyncio.to_thread(_convert_stream_chunk, ref_key, chunk)
                except Exception as exc:  # noqa: BLE001 - send the failure to the caller
                    await _safe_send_json(ws, {"type": "error", "message": f"conversion failed: {exc}"})
                    break
                if converted:
                    await ws.send_bytes(converted)
        except Exception:  # noqa: BLE001 - closed socket ends the stream
            pass

    tasks = [asyncio.create_task(receiver()), asyncio.create_task(processor())]
    _, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for task in pending:
        task.cancel()
    if embed_task is not None and not embed_task.done():
        embed_task.cancel()
    await asyncio.gather(*pending, return_exceptions=True)
    try:
        await ws.close()
    except Exception:  # noqa: BLE001
        pass
