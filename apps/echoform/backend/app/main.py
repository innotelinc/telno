"""Echoform FastAPI application."""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import secrets
import shutil
import time
import uuid
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response

from . import __version__, audio, db
from .chunking import strip_event_tags
from .config import (
    DATA_DIR,
    DRAFT_MAX_AGE_SECONDS,
    FRONTEND_DIST,
    GENERATIONS_DIR,
    MAX_REF_SECONDS,
    MAX_TEXT_CHARS,
    MAX_UPLOAD_BYTES,
    MAX_UPLOAD_SECONDS,
    MIN_REF_SECONDS,
    TMP_DIR,
    VOICES_DIR,
)
from .engine import ENGINE_IDS, ENGINE_SPECS, LANGUAGES, EngineError, engine_manager, memory_info
from .schemas import (
    GenerationCreate,
    GenerationSettings,
    PrepareRequest,
    VoiceCreate,
    VoiceReferenceReplace,
    VoiceUpdate,
)
from .worker import job_queue, request_cancel

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("echoform.app")

_DRAFT_RE = re.compile(r"^[a-f0-9]{32}$")
_ACTIVE = ("queued", "running")
_VOICE_DIR_GRACE_SECONDS = 30.0


def cleanup_stale_drafts() -> int:
    cutoff = time.time() - DRAFT_MAX_AGE_SECONDS
    removed = 0
    try:
        for path in TMP_DIR.iterdir():
            if path.is_file() and path.stat().st_mtime < cutoff:
                path.unlink(missing_ok=True)
                removed += 1
    except OSError:
        pass
    return removed


def _remove_voice_directory(directory: Path) -> bool:
    """Remove a voice folder, or leave it for a later cleanup if it is locked."""
    try:
        shutil.rmtree(directory)
        return True
    except FileNotFoundError:
        return True
    except OSError as exc:
        logger.info(
            "Could not remove voice folder %s (%s); it will be cleaned up later",
            directory.name,
            exc,
        )
        return False


def cleanup_orphan_voice_dirs(*, ignore_grace: bool = False) -> int:
    """Delete voice folders that no longer have a row in the database.

    Windows can keep reference.wav open while a browser still streams it, so a
    delete request may only be able to remove the database row at first. Later
    calls try again once the file is free.
    """
    known_ids = db.list_voice_ids()
    now = time.time()
    removed = 0
    try:
        entries = list(VOICES_DIR.iterdir())
    except OSError:
        return 0
    for entry in entries:
        if not entry.is_dir() or entry.name in known_ids:
            continue
        try:
            # A voice being saved has a folder for a moment before its
            # database row is inserted. Wait before treating it as an orphan.
            if not ignore_grace and now - entry.stat().st_mtime < _VOICE_DIR_GRACE_SECONDS:
                continue
        except OSError:
            continue
        if _remove_voice_directory(entry):
            removed += 1
    return removed


@asynccontextmanager
async def lifespan(app: FastAPI):
    db.init_db()
    recovered = db.recover_stale_jobs()
    if recovered:
        logger.warning("Marked %s interrupted job(s) as failed after restart", recovered)
    cleanup_stale_drafts()
    leftover_voices = cleanup_orphan_voice_dirs(ignore_grace=True)
    if leftover_voices:
        logger.info("Removed %s leftover voice folder(s)", leftover_voices)
    job_queue.start()
    yield
    job_queue.stop()


app = FastAPI(
    title="Echoform",
    version=__version__,
    description="Local-first voice cloning studio powered by Chatterbox.",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173", "http://localhost:5173"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(RequestValidationError)
async def validation_error_handler(request: Request, exc: RequestValidationError):
    first = exc.errors()[0] if exc.errors() else None
    if first:
        location = ".".join(str(part) for part in first.get("loc", []) if part not in ("body", "query"))
        message = first.get("msg", "Invalid value.")
        detail = f"{location}: {message}" if location else message
    else:
        detail = "Some fields are missing or invalid."
    return JSONResponse(status_code=422, content={"detail": detail})


# ------------------------------------------------------------------ helpers


def _system_payload() -> dict[str, Any]:
    status = engine_manager.status()
    device = status["device"]
    try:
        cores = os.cpu_count() or 0
    except Exception:
        cores = 0
    recommended = "nano" if device == "cpu" else "turbo"
    engines = []
    for engine_id in ENGINE_IDS:
        spec = ENGINE_SPECS[engine_id]
        engines.append(
            {
                "id": spec["id"],
                "label": spec["label"],
                "short": spec["short"],
                "tagline": spec["tagline"],
                "description": spec["description"],
                "languages": spec["languages"],
                "language_label": spec["language_label"],
                "tags": spec["tags"],
                "cpu_friendly": spec["cpu_friendly"],
                "repo": spec["repo"],
                "cached": engine_manager.model_cached(engine_id),
                "loaded": status["loaded_engine"] == engine_id,
                "preparing": status["preparing_engine"] == engine_id,
                "recommended": engine_id == recommended,
                "supports": spec["supports"],
            }
        )
    return {
        "version": __version__,
        "installed": status["installed"],
        "device": device,
        "device_label": {"cuda": "NVIDIA CUDA", "mps": "Apple Silicon", "cpu": "CPU"}.get(device, device),
        "loaded_engine": status["loaded_engine"],
        "preparing_engine": status["preparing_engine"],
        "last_error": status["last_error"],
        "load_hint": status["load_hint"],
        "hardware": {
            "cores": cores,
            "memory": memory_info(),
            "recommended_engine": recommended,
        },
        "engines": engines,
        "languages": [{"code": code, "name": name} for code, name in LANGUAGES.items()],
        "limits": {
            "max_upload_mb": MAX_UPLOAD_BYTES // (1024 * 1024),
            "max_upload_seconds": MAX_UPLOAD_SECONDS,
            "min_ref_seconds": MIN_REF_SECONDS,
            "max_ref_seconds": MAX_REF_SECONDS,
            "max_text_chars": MAX_TEXT_CHARS,
        },
        "data_dir": str(DATA_DIR),
        "frontend_built": (FRONTEND_DIST / "index.html").is_file(),
        "stats": db.stats(),
        "watermark": "Every WAV includes Chatterbox's Perth neural watermark.",
    }


def _clamp(value: float, low: float, high: float) -> float:
    return max(low, min(high, float(value)))


def _effective_settings(engine_id: str, incoming: GenerationSettings) -> dict[str, Any]:
    requested_seed = incoming.seed
    if not requested_seed:
        effective_seed = secrets.randbelow(2_147_483_646) + 1
    else:
        effective_seed = int(_clamp(requested_seed, 1, 2_147_483_646))

    settings: dict[str, Any] = {
        "temperature": round(_clamp(incoming.temperature, 0.2, 1.5), 3),
        "top_p": round(_clamp(incoming.top_p, 0.5, 1.0), 3),
        "repetition_penalty": round(_clamp(incoming.repetition_penalty, 1.0, 2.0), 3),
        "seed": effective_seed,
    }
    if engine_id == "multilingual":
        settings.update(
            {
                "exaggeration": round(_clamp(incoming.exaggeration, 0.25, 1.5), 3),
                "cfg_weight": round(_clamp(incoming.cfg_weight, 0.0, 1.0), 3),
                "min_p": round(_clamp(incoming.min_p, 0.0, 0.5), 3),
                "norm_loudness": False,
                "top_k": 0,
            }
        )
    else:
        settings.update(
            {
                "top_k": int(round(_clamp(incoming.top_k, 0, 2048))),
                "norm_loudness": bool(incoming.norm_loudness),
                "exaggeration": 0.0,
                "cfg_weight": 0.0,
                "min_p": 0.0,
            }
        )
    return settings


# -------------------------------------------------------------------- API


@app.get("/api/health")
def health() -> dict[str, Any]:
    return {"status": "ok", "version": __version__, "time": db.now_iso()}


@app.get("/api/system")
def system() -> dict[str, Any]:
    return _system_payload()


@app.post("/api/system/prepare")
def prepare_engine(payload: PrepareRequest) -> dict[str, Any]:
    if not engine_manager.installed():
        payload_system = _system_payload()
        payload_system["last_error"] = (
            "Chatterbox is not installed yet. Run `bun run setup` in the project folder, then restart the app."
        )
        return payload_system
    try:
        engine_manager.prepare_async(payload.engine)
    except EngineError as exc:
        raise HTTPException(status_code=409, detail=exc.user_message()) from exc
    return _system_payload()


# ----------------------------------------------------------------- voices


@app.get("/api/voices")
def list_voices() -> list[dict[str, Any]]:
    cleanup_orphan_voice_dirs()
    return db.list_voices()


@app.post("/api/voices/analyze")
async def analyze_voice(
    file: UploadFile = File(...),
    trim_silence: bool = Form(True),
    normalize: bool = Form(True),
) -> dict[str, Any]:
    cleanup_stale_drafts()
    data = await file.read(MAX_UPLOAD_BYTES + 1)
    if not data:
        raise HTTPException(status_code=422, detail="No audio was received. Choose a recording and try again.")
    if len(data) > MAX_UPLOAD_BYTES:
        raise HTTPException(status_code=413, detail="This file is too large. Use a clip under 40 MB.")

    try:
        wav_bytes, analysis, peaks = audio.analyze_reference(
            data, trim_silence=trim_silence, normalize=normalize
        )
    except audio.AudioError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:  # keep unexpected decoder errors readable
        logger.exception("Reference analysis failed")
        raise HTTPException(
            status_code=422, detail="Could not analyze this audio. Try a different WAV, MP3, M4A or OGG file."
        ) from exc

    draft_id = uuid.uuid4().hex
    (TMP_DIR / f"{draft_id}.wav").write_bytes(wav_bytes)
    meta = {
        "draft_id": draft_id,
        "filename": (file.filename or "reference")[:120],
        "created_at": time.time(),
        "analysis": analysis,
        "waveform": peaks,
    }
    (TMP_DIR / f"{draft_id}.json").write_text(json.dumps(meta), encoding="utf-8")
    return {
        "draft_id": draft_id,
        "filename": "reference.wav",
        "analysis": analysis,
        "waveform": peaks,
        "preview_url": f"/api/voices/drafts/{draft_id}/preview",
    }


@app.get("/api/voices/drafts/{draft_id}/preview")
def preview_draft(draft_id: str) -> Response:
    if not _DRAFT_RE.fullmatch(draft_id):
        raise HTTPException(status_code=404, detail="Draft not found. Analyze the reference again.")
    path = TMP_DIR / f"{draft_id}.wav"
    try:
        payload = path.read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="This draft expired. Analyze the reference again.") from exc
    # Serve from memory so Windows never keeps a handle on the draft file.
    return Response(content=payload, media_type="audio/wav")


@app.delete("/api/voices/drafts/{draft_id}", status_code=204)
def delete_draft(draft_id: str) -> Response:
    if _DRAFT_RE.fullmatch(draft_id):
        for suffix in (".wav", ".json"):
            try:
                (TMP_DIR / f"{draft_id}{suffix}").unlink(missing_ok=True)
            except OSError:
                logger.warning("Could not remove draft %s%s; it will expire later", draft_id, suffix)
    return Response(status_code=204)


def _read_reference_draft(draft_id: str) -> tuple[Path, Path, dict[str, Any], list[Any], bytes]:
    if not _DRAFT_RE.fullmatch(draft_id):
        raise HTTPException(status_code=404, detail="This reference draft expired. Analyze the reference again.")
    wav_path = TMP_DIR / f"{draft_id}.wav"
    meta_path = TMP_DIR / f"{draft_id}.json"
    if not wav_path.is_file() or not meta_path.is_file():
        raise HTTPException(status_code=404, detail="This reference draft expired. Analyze the reference again.")
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        analysis = meta["analysis"]
        waveform = meta["waveform"]
        wav_bytes = wav_path.read_bytes()
    except (OSError, ValueError, KeyError) as exc:
        raise HTTPException(status_code=409, detail="This reference draft is damaged. Analyze the reference again.") from exc
    return wav_path, meta_path, analysis, waveform, wav_bytes


@app.post("/api/voices", status_code=201)
def create_voice(payload: VoiceCreate) -> dict[str, Any]:
    if not payload.consent_accepted:
        raise HTTPException(
            status_code=400,
            detail="Confirm that you have permission to clone this voice before saving it.",
        )
    if payload.consent_type == "permission" and len(payload.consent_note) < 3:
        raise HTTPException(
            status_code=422,
            detail="Describe how you got permission (for example: 'Signed release, 16 Dec 2026').",
        )
    if not _DRAFT_RE.fullmatch(payload.draft_id):
        raise HTTPException(status_code=404, detail="This reference draft expired. Analyze the reference again.")

    wav_path = TMP_DIR / f"{payload.draft_id}.wav"
    meta_path = TMP_DIR / f"{payload.draft_id}.json"
    if not wav_path.is_file() or not meta_path.is_file():
        raise HTTPException(status_code=404, detail="This reference draft expired. Analyze the reference again.")
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        analysis = meta["analysis"]
        waveform = meta["waveform"]
        wav_size = wav_path.stat().st_size
    except (OSError, ValueError, KeyError) as exc:
        raise HTTPException(status_code=409, detail="This reference draft is damaged. Analyze the reference again.") from exc

    voice_id = uuid.uuid4().hex
    voice_dir = VOICES_DIR / voice_id
    final_wav = voice_dir / "reference.wav"
    try:
        voice_dir.mkdir(parents=True, exist_ok=True)
        # Copy bytes, then replace atomically. This works on Windows even while
        # another process still has the draft open (for example, a preview player).
        audio_bytes = wav_path.read_bytes()
        staged = voice_dir / "reference.wav.tmp"
        staged.write_bytes(audio_bytes)
        os.replace(staged, final_wav)
        wav_size = len(audio_bytes)
    except Exception:
        shutil.rmtree(voice_dir, ignore_errors=True)
        logger.exception("Could not save reference audio for draft %s", payload.draft_id)
        raise HTTPException(
            status_code=500,
            detail="Could not save the reference audio to disk. Check that the data folder is writable, then try again.",
        )

    record = {
        "id": voice_id,
        "name": payload.name,
        "description": payload.description,
        "language": "en",
        "consent_type": payload.consent_type,
        "consent_note": payload.consent_note,
        "consent_at": db.now_iso(),
        "created_at": db.now_iso(),
        "duration_s": float(analysis["duration_s"]),
        "original_duration_s": float(analysis["original_duration_s"]),
        "sample_rate": int(analysis["sample_rate"]),
        "quality_score": int(analysis["quality_score"]),
        "quality_label": str(analysis["quality_label"]),
        "metrics": analysis,
        "waveform": waveform,
        "reference_file": f"voices/{voice_id}/reference.wav",
        "size_bytes": int(wav_size),
    }
    try:
        voice = db.insert_voice(record)
    except Exception as exc:
        shutil.rmtree(voice_dir, ignore_errors=True)
        logger.exception("Could not save voice profile")
        raise HTTPException(status_code=500, detail="Could not save the voice profile.") from exc
    for leftover in (wav_path, meta_path):
        try:
            leftover.unlink(missing_ok=True)
        except OSError:
            # Usually a preview player still has the draft open on Windows.
            # Stale drafts expire automatically, so this is safe to skip.
            logger.info("Draft file %s is still open; it will expire later", leftover.name)
    return voice


@app.patch("/api/voices/{voice_id}")
def update_voice(voice_id: str, payload: VoiceUpdate) -> dict[str, Any]:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    name = payload.name if payload.name is not None else raw["name"]
    description = payload.description if payload.description is not None else raw["description"]
    consent_note = payload.consent_note if payload.consent_note is not None else raw["consent_note"]
    if raw["consent_type"] == "permission" and len(consent_note) < 3:
        raise HTTPException(
            status_code=422,
            detail="Describe how you got permission (for example: 'Signed release, 16 Dec 2026').",
        )
    updated = db.update_voice_profile(
        voice_id, name=name, description=description, consent_note=consent_note
    )
    if not updated:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    logger.info("Updated voice profile %s", voice_id)
    return updated


@app.get("/api/voices/{voice_id}/export")
def export_voice(voice_id: str) -> Response:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    path = (DATA_DIR / raw["reference_file"]).resolve()
    if DATA_DIR.resolve() not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="The reference audio for this voice is missing.")
    try:
        wav_bytes = path.read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="The reference audio for this voice is missing.") from exc
    payload = {
        "format": "echoform.voice.v1",
        "exported_at": db.now_iso(),
        "voice": {
            "name": raw["name"],
            "description": raw["description"],
            "language": raw["language"],
            "consent_type": raw["consent_type"],
            "consent_note": raw["consent_note"],
            "duration_s": raw["duration_s"],
            "sample_rate": raw["sample_rate"],
            "quality_score": raw["quality_score"],
            "quality_label": raw["quality_label"],
        },
        "sample": {
            "filename": "reference.wav",
            "mime": "audio/wav",
            "duration_s": raw["duration_s"],
            "sample_rate": raw["sample_rate"],
            "base64": base64.b64encode(wav_bytes).decode("ascii"),
        },
    }
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", raw["name"]).strip("-")[:60] or "voice"
    return Response(
        content=json.dumps(payload),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="{safe}.echoform.json"',
            "Cache-Control": "no-store",
        },
    )


@app.get("/api/voices/{voice_id}/reference")
def voice_reference(voice_id: str) -> Response:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    path = (DATA_DIR / raw["reference_file"]).resolve()
    if DATA_DIR.resolve() not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="The reference audio for this voice is missing.")
    try:
        payload = path.read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="The reference audio for this voice is missing.") from exc
    # Serve from memory so Windows never keeps the file open while a browser plays it.
    return Response(content=payload, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.post("/api/voices/{voice_id}/reference")
def replace_voice_reference(voice_id: str, payload: VoiceReferenceReplace) -> dict[str, Any]:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    if db.active_jobs_for_voice(voice_id) > 0:
        raise HTTPException(
            status_code=409,
            detail="This voice is in use by a queued or running recording. Wait for it to finish or cancel it first.",
        )
    wav_path, meta_path, analysis, waveform, audio_bytes = _read_reference_draft(payload.draft_id)
    directory = (VOICES_DIR / voice_id).resolve()
    if VOICES_DIR.resolve() not in directory.parents:
        raise HTTPException(status_code=400, detail="Invalid voice path.")
    final_wav = directory / "reference.wav"
    staged = directory / "reference.wav.tmp"
    previous_bytes: bytes | None = None
    try:
        previous_bytes = final_wav.read_bytes() if final_wav.is_file() else None
        directory.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(audio_bytes)
        os.replace(staged, final_wav)
    except OSError as exc:
        try:
            staged.unlink(missing_ok=True)
        except OSError:
            pass
        logger.info("Could not replace reference for voice %s (%s)", voice_id, exc)
        raise HTTPException(
            status_code=409,
            detail="Could not replace the reference audio. Close any player that uses this voice, then try again.",
        ) from exc
    try:
        voice = db.replace_voice_reference(
            voice_id,
            analysis=analysis,
            waveform=waveform,
            size_bytes=len(audio_bytes),
        )
    except Exception as exc:
        logger.exception("Could not update voice %s after replacing its reference", voice_id)
        if previous_bytes is not None:
            try:
                restore = directory / "reference.wav.restore"
                restore.write_bytes(previous_bytes)
                os.replace(restore, final_wav)
            except OSError:
                logger.exception("Could not restore the previous reference for voice %s", voice_id)
        raise HTTPException(status_code=500, detail="Could not save the new reference clip.") from exc
    if not voice:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    for leftover in (wav_path, meta_path):
        try:
            leftover.unlink(missing_ok=True)
        except OSError:
            logger.info("Draft file %s is still open; it will expire later", leftover.name)
    logger.info("Replaced reference clip for voice %s", voice_id)
    return voice


@app.delete("/api/voices/{voice_id}", status_code=204)
def delete_voice(voice_id: str) -> Response:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    if db.active_jobs_for_voice(voice_id) > 0:
        raise HTTPException(
            status_code=409,
            detail="This voice is in use by a queued or running recording. Wait for it to finish or cancel it first.",
        )
    directory = (VOICES_DIR / voice_id).resolve()
    if VOICES_DIR.resolve() not in directory.parents:
        raise HTTPException(status_code=400, detail="Invalid voice path.")
    db.delete_voice(voice_id)
    _remove_voice_directory(directory)
    return Response(status_code=204)


# ------------------------------------------------------------ generations


@app.post("/api/generations", status_code=201)
def create_generation(payload: GenerationCreate) -> dict[str, Any]:
    voice = db.get_voice_raw(payload.voice_id)
    if not voice:
        raise HTTPException(status_code=404, detail="Select a voice profile first.")
    ref_path = DATA_DIR / voice["reference_file"]
    if not ref_path.is_file():
        raise HTTPException(status_code=409, detail="The reference audio for this voice is missing. Add the voice again.")

    engine_id = payload.engine
    spec = ENGINE_SPECS[engine_id]
    text = payload.text.replace("\r\n", "\n").replace("\r", "\n").strip()
    if not text:
        raise HTTPException(status_code=422, detail="Type some words to speak.")
    if len(text) > MAX_TEXT_CHARS:
        raise HTTPException(
            status_code=422,
            detail=f"This script is {len(text):,} characters. The limit is {MAX_TEXT_CHARS:,} characters; split it into parts.",
        )
    if engine_id == "multilingual":
        language = payload.language.strip().lower()
        if language not in LANGUAGES:
            raise HTTPException(status_code=422, detail="Choose one of the 23 supported languages for this engine.")
        text = strip_event_tags(text)
        if not text:
            raise HTTPException(status_code=422, detail="Add words to speak, not only sound tags.")
    else:
        language = "en"
        if not strip_event_tags(text):
            raise HTTPException(status_code=422, detail="Add words to speak, not only sound tags.")

    settings = _effective_settings(engine_id, payload.settings)
    generation_id = uuid.uuid4().hex
    record = {
        "id": generation_id,
        "voice_id": voice["id"],
        "voice_name": voice["name"],
        "engine": engine_id,
        "language": language,
        "text": text,
        "settings": settings,
        "seed": settings["seed"],
        "char_count": len(text),
        "created_at": db.now_iso(),
    }
    generation = db.insert_generation(record)
    job_queue.enqueue(generation_id)
    logger.info("Queued job %s (%s, %d chars, voice=%s)", generation_id, engine_id, len(text), voice["name"])
    return generation


@app.get("/api/generations")
def list_generations(limit: int = Query(default=60, ge=1, le=200)) -> list[dict[str, Any]]:
    return db.list_generations(limit)


@app.get("/api/generations/{generation_id}")
def get_generation(generation_id: str) -> dict[str, Any]:
    generation = db.get_generation(generation_id)
    if not generation:
        raise HTTPException(status_code=404, detail="Recording not found.")
    return generation


@app.post("/api/generations/{generation_id}/cancel")
def cancel_generation(generation_id: str) -> dict[str, Any]:
    current = db.get_generation(generation_id)
    if not current:
        raise HTTPException(status_code=404, detail="Recording not found.")
    if current["status"] in _ACTIVE:
        db.cancel_generation(generation_id)
        request_cancel(generation_id)
        logger.info("Cancellation requested for job %s", generation_id)
    return db.get_generation(generation_id)  # type: ignore[return-value]


@app.delete("/api/generations/{generation_id}", status_code=204)
def delete_generation(generation_id: str) -> Response:
    current = db.get_generation(generation_id)
    if not current:
        raise HTTPException(status_code=404, detail="Recording not found.")
    if current["status"] in _ACTIVE:
        raise HTTPException(status_code=409, detail="Cancel this recording before deleting it.")
    directory = (GENERATIONS_DIR / generation_id).resolve()
    if GENERATIONS_DIR.resolve() not in directory.parents:
        raise HTTPException(status_code=400, detail="Invalid recording path.")
    db.delete_generation(generation_id)
    shutil.rmtree(directory, ignore_errors=True)
    return Response(status_code=204)


@app.get("/api/generations/{generation_id}/audio")
def generation_audio(generation_id: str, download: bool = Query(default=False)) -> FileResponse:
    current = db.get_generation(generation_id)
    if not current:
        raise HTTPException(status_code=404, detail="Recording not found.")
    if current["status"] != "done" or not current["audio_url"]:
        raise HTTPException(status_code=409, detail="This recording is not ready yet.")
    record = db.get_generation_record(generation_id)
    if not record or not record.get("output_file"):
        raise HTTPException(status_code=404, detail="The audio file for this recording is missing.")
    path = (DATA_DIR / record["output_file"]).resolve()
    if DATA_DIR.resolve() not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail="The audio file for this recording is missing.")
    if download:
        return FileResponse(path, media_type="audio/wav", filename=f"echoform-{generation_id[:8]}.wav")
    return FileResponse(path, media_type="audio/wav")


# ------------------------------------------------------ frontend static app


@app.get("/{full_path:path}", include_in_schema=False)
def serve_frontend(full_path: str) -> Response:
    if full_path.startswith("api/"):
        raise HTTPException(status_code=404, detail="API route not found.")
    dist = FRONTEND_DIST.resolve()
    if full_path:
        candidate = (dist / full_path).resolve()
        if dist in candidate.parents and candidate.is_file():
            return FileResponse(candidate)
    index = dist / "index.html"
    if index.is_file():
        return FileResponse(index, media_type="text/html")
    return JSONResponse(
        status_code=503,
        content={
            "detail": "The Echoform interface is not built yet. Run `bun run dev` for development, or `bun run build` and restart."
        },
    )
