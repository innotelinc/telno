"""Echo FastAPI application."""

from __future__ import annotations

import base64
import json
import logging
import math
import os
import re
import secrets
import shutil
import tempfile
import time
import uuid
import zipfile
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote

from fastapi import FastAPI, File, Form, HTTPException, Query, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from starlette.background import BackgroundTask

from . import __version__, audio, auth, config, db, oidc, providers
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
    ApiKeyCreate,
    GenerationCreate,
    GenerationSettings,
    LoginRequest,
    PasswordChange,
    PrepareRequest,
    ProviderUpdate,
    UserStatusUpdate,
    VoiceCreate,
    VoiceReferenceReplace,
    VoiceUpdate,
)
from .worker import job_queue, request_cancel

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("echo.app")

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
    auth.ensure_owner_account()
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
    title="Echo",
    version=__version__,
    description="Local-first voice cloning studio powered by Chatterbox.",
    lifespan=lifespan,
)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://127.0.0.1:5173", "http://localhost:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

_PUBLIC_API_PATHS = {
    "/api/health",
    "/api/auth/me",
    "/api/auth/login",
    "/api/auth/logout",
    "/api/auth/sso/login",
    "/api/auth/sso/callback",
}


def _request_api_key(request: Request) -> str:
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return header[7:].strip()
    return request.headers.get("x-api-key", "").strip()


@app.middleware("http")
async def auth_middleware(request: Request, call_next):
    if request.method == "OPTIONS":
        return await call_next(request)
    path = request.url.path
    user: dict[str, Any] | None = None
    method: str | None = None
    api_key_meta: dict[str, Any] | None = None
    raw_key = _request_api_key(request)
    if raw_key:
        found = auth.api_key_user(raw_key)
        if found:
            user = found
            method = "api_key"
            api_key_meta = found.get("api_key")
        elif path.startswith("/api/") and path not in _PUBLIC_API_PATHS:
            return JSONResponse(
                status_code=401,
                content={"detail": "That API key is not valid."},
                headers={"WWW-Authenticate": "Bearer"},
            )
    if user is None:
        token = request.cookies.get(auth.SESSION_COOKIE, "")
        if token:
            found = auth.session_user(token)
            if found:
                user = found
                method = "session"
    request.state.user = user
    request.state.auth_method = method
    request.state.api_key = api_key_meta
    if path.startswith("/api/") and path not in _PUBLIC_API_PATHS and user is None:
        return JSONResponse(
            status_code=401,
            content={"detail": "Sign in or use an API key."},
            headers={"WWW-Authenticate": "Bearer"},
        )
    return await call_next(request)


def _set_session_cookie(response: Response, token: str) -> None:
    response.set_cookie(
        auth.SESSION_COOKIE,
        token,
        max_age=config.SESSION_DAYS * 24 * 60 * 60,
        httponly=True,
        samesite="lax",
        secure=config.COOKIE_SECURE,
        path="/",
    )


def _require_session(request: Request, message: str = "Sign in to manage this setting.") -> dict[str, Any]:
    if getattr(request.state, "auth_method", None) != "session" or not getattr(request.state, "user", None):
        raise HTTPException(status_code=403, detail=message)
    return request.state.user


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
        "providers": providers.public_providers(),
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


# ------------------------------------------------------------------- auth


def _auth_payload(request: Request) -> dict[str, Any]:
    user = getattr(request.state, "user", None)
    return {
        "authenticated": bool(user),
        "user": auth.public_user(user) if user else None,
        "auth_method": getattr(request.state, "auth_method", None),
        "api_key": getattr(request.state, "api_key", None),
        "can_manage_users": bool(user and user.get("role") == "owner"),
        "can_change_password": bool(
            user and user.get("auth_source") == "local" and user.get("password_hash")
        ),
        "sso": {
            "enabled": config.SSO_ENABLED,
            "provider": config.SSO_PROVIDER,
            "login_url": "/api/auth/sso/login" if config.SSO_ENABLED else None,
        },
    }


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


def _retry_after(seconds: float) -> tuple[int, int]:
    wait_seconds = max(1, int(math.ceil(seconds)))
    return wait_seconds, max(1, int(math.ceil(wait_seconds / 60)))


@app.get("/api/auth/me")
def auth_me(request: Request) -> dict[str, Any]:
    return _auth_payload(request)


@app.post("/api/auth/login")
def auth_login(payload: LoginRequest, request: Request, response: Response) -> dict[str, Any]:
    email = payload.email.strip().lower()
    client_ip = _client_ip(request)
    wait = auth.login_limiter.check(email, client_ip)
    if wait:
        seconds, minutes = _retry_after(wait)
        raise HTTPException(
            status_code=429,
            detail=f"Too many sign-in attempts. Try again in {minutes} minute{'s' if minutes != 1 else ''}.",
            headers={"Retry-After": str(seconds)},
        )
    user = auth.get_user_by_email(email)
    valid = bool(
        user
        and not user.get("disabled")
        and user.get("auth_source") == "local"
        and auth.verify_password(payload.password, user.get("password_hash", ""))
    )
    if not valid:
        auth.login_limiter.record_failure(email, client_ip)
        raise HTTPException(status_code=401, detail="Email or password is incorrect.")
    auth.login_limiter.clear(email)
    token = auth.create_session(user["id"])
    auth.touch_login(user["id"])
    _set_session_cookie(response, token)
    fresh = auth.get_user_by_id(user["id"])
    logger.info("Password login: %s", email)
    return {
        "authenticated": True,
        "user": auth.public_user(fresh),
        "auth_method": "session",
        "api_key": None,
        "can_manage_users": bool(fresh and fresh.get("role") == "owner"),
        "can_change_password": bool(fresh and fresh.get("auth_source") == "local"),
        "sso": {
            "enabled": config.SSO_ENABLED,
            "provider": config.SSO_PROVIDER,
            "login_url": "/api/auth/sso/login" if config.SSO_ENABLED else None,
        },
    }


@app.post("/api/auth/logout")
def auth_logout(request: Request, response: Response) -> dict[str, Any]:
    token = request.cookies.get(auth.SESSION_COOKIE, "")
    if token:
        auth.delete_session(token)
    response.delete_cookie(auth.SESSION_COOKIE, path="/")
    return {"ok": True}


@app.post("/api/auth/password")
def change_password(payload: PasswordChange, request: Request, response: Response) -> dict[str, Any]:
    user = _require_session(request, "Sign in with your password to change it.")
    if user.get("auth_source") != "local" or not user.get("password_hash"):
        raise HTTPException(
            status_code=400,
            detail="This account signs in with single sign-on. It has no Echo password.",
        )
    limiter_key = f"user:{user['id']}"
    wait = auth.password_change_limiter.check(limiter_key)
    if wait:
        seconds, minutes = _retry_after(wait)
        raise HTTPException(
            status_code=429,
            detail=f"Too many password attempts. Try again in {minutes} minute{'s' if minutes != 1 else ''}.",
            headers={"Retry-After": str(seconds)},
        )
    if not auth.verify_password(payload.current_password, user.get("password_hash", "")):
        auth.password_change_limiter.record_failure(limiter_key)
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    if payload.new_password == payload.current_password:
        raise HTTPException(status_code=400, detail="Choose a new password that is different from the current one.")
    auth.password_change_limiter.clear(limiter_key)
    auth.update_password(user["id"], payload.new_password)
    auth.delete_user_sessions(user["id"])
    token = auth.create_session(user["id"])
    _set_session_cookie(response, token)
    fresh = auth.get_user_by_id(user["id"])
    logger.info("Password changed: %s", user["email"])
    return {"ok": True, "user": auth.public_user(fresh)}


@app.get("/api/auth/api-keys")
def list_api_keys(request: Request) -> dict[str, Any]:
    user = _require_session(request, "Sign in with your password to manage API keys.")
    return {"items": auth.list_api_keys(user["id"])}


@app.post("/api/auth/api-keys", status_code=201)
def create_api_key(payload: ApiKeyCreate, request: Request) -> dict[str, Any]:
    user = _require_session(request, "Sign in with your password to manage API keys.")
    record, raw_key = auth.create_api_key(user["id"], payload.name)
    logger.info("Created API key %s for %s", record["id"], user["email"])
    return {"api_key": record, "key": raw_key}


@app.delete("/api/auth/api-keys/{key_id}", status_code=204)
def delete_api_key(key_id: str, request: Request) -> Response:
    user = _require_session(request, "Sign in with your password to manage API keys.")
    if not auth.delete_api_key(user["id"], key_id):
        raise HTTPException(status_code=404, detail="API key not found.")
    return Response(status_code=204)


@app.get("/api/auth/sso/login")
def sso_login():
    if not config.SSO_ENABLED:
        raise HTTPException(status_code=404, detail="Single sign-on is not configured.")
    try:
        verifier, _ = oidc.pkce_pair()
        state = secrets.token_urlsafe(24)
        nonce = secrets.token_urlsafe(24)
        target = oidc.authorization_url(state, nonce, verifier)
    except oidc.OidcError as exc:
        raise HTTPException(status_code=502, detail=str(exc)) from exc
    response = RedirectResponse(target, status_code=302)
    response.set_cookie(
        auth.SSO_STATE_COOKIE,
        auth.make_sso_state({"state": state, "nonce": nonce, "verifier": verifier}),
        max_age=600,
        httponly=True,
        samesite="lax",
        secure=config.COOKIE_SECURE,
        path="/",
    )
    return response


@app.get("/api/auth/sso/callback")
def sso_callback(
    request: Request,
    code: str = Query(default=""),
    state: str = Query(default=""),
    error: str = Query(default=""),
    error_description: str = Query(default=""),
):
    def fail(message: str) -> RedirectResponse:
        response = RedirectResponse("/?sso_error=" + quote(message), status_code=302)
        response.delete_cookie(auth.SSO_STATE_COOKIE, path="/")
        return response

    if error:
        return fail(error_description or f"Sign-in failed ({error}).")
    if not config.SSO_ENABLED:
        return fail("Single sign-on is not configured.")
    saved = auth.read_sso_state(request.cookies.get(auth.SSO_STATE_COOKIE, ""))
    if not saved or not state or saved.get("state") != state or not code:
        return fail("The sign-in request expired. Try again.")
    nonce = str(saved.get("nonce") or "")
    if not nonce:
        return fail("The sign-in request expired. Try again.")
    try:
        identity = oidc.exchange_code(code, str(saved.get("verifier") or ""), nonce)
    except oidc.OidcError as exc:
        return fail(str(exc))
    user = auth.upsert_sso_user(identity["email"], identity.get("name", ""))
    if user.get("disabled"):
        return fail("This Echo account is disabled. Ask the Echo owner to enable it.")
    token = auth.create_session(user["id"])
    auth.touch_login(user["id"])
    response = RedirectResponse("/", status_code=302)
    _set_session_cookie(response, token)
    response.delete_cookie(auth.SSO_STATE_COOKIE, path="/")
    logger.info("SSO login: %s", user["email"])
    return response


# ------------------------------------------------------------- admin users


def _require_owner(request: Request) -> dict[str, Any]:
    user = _require_session(request, "Sign in as the Echo owner to manage users.")
    if user.get("role") != "owner":
        raise HTTPException(status_code=403, detail="Only the Echo owner can manage users.")
    return user


@app.get("/api/admin/users")
def admin_list_users(request: Request) -> dict[str, Any]:
    _require_owner(request)
    return {"items": auth.list_users()}


@app.patch("/api/admin/users/{user_id}")
def admin_update_user(user_id: str, payload: UserStatusUpdate, request: Request) -> dict[str, Any]:
    owner = _require_owner(request)
    target = auth.get_user_by_id(user_id)
    if not target:
        raise HTTPException(status_code=404, detail="User not found.")
    if payload.disabled and user_id == owner["id"]:
        raise HTTPException(status_code=400, detail="You cannot disable your own account.")
    if payload.disabled and target.get("role") == "owner":
        if auth.count_active_owners(exclude_id=user_id) == 0:
            raise HTTPException(status_code=400, detail="Keep at least one active owner account.")
    updated = auth.set_user_disabled(user_id, payload.disabled)
    if not updated:
        raise HTTPException(status_code=404, detail="User not found.")
    logger.info(
        "%s user %s (%s)",
        "Disabled" if payload.disabled else "Enabled",
        target["email"],
        owner["email"],
    )
    return {"user": auth.public_user(updated)}


# ------------------------------------------------------- provider settings


@app.get("/api/settings/providers")
def list_provider_settings(request: Request) -> dict[str, Any]:
    _require_session(request, "Sign in with your password to manage API keys for providers.")
    return {"items": providers.public_providers()}


@app.put("/api/settings/providers/{provider_id}")
def update_provider_settings(
    provider_id: str, payload: ProviderUpdate, request: Request
) -> dict[str, Any]:
    user = _require_session(request, "Sign in with your password to manage API keys for providers.")
    try:
        item = providers.save_provider(
            provider_id,
            api_key=payload.api_key,
            base_url=payload.base_url,
            actor=user["email"],
        )
    except providers.ProviderError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    logger.info("Updated provider settings for %s by %s", provider_id, user["email"])
    return {"provider": item}


@app.delete("/api/settings/providers/{provider_id}")
def remove_provider_settings(provider_id: str, request: Request) -> dict[str, Any]:
    _require_session(request, "Sign in with your password to manage API keys for providers.")
    try:
        item = providers.delete_provider(provider_id)
    except providers.ProviderError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    return {"provider": item}


@app.post("/api/settings/providers/{provider_id}/test")
def test_provider_settings(provider_id: str, request: Request) -> dict[str, Any]:
    _require_session(request, "Sign in with your password to test provider API keys.")
    try:
        return providers.test_provider(provider_id)
    except providers.ProviderError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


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


@app.post("/api/voices/consent-audio")
async def upload_consent_audio(file: UploadFile = File(...)) -> dict[str, Any]:
    cleanup_stale_drafts()
    data = await file.read(20 * 1024 * 1024 + 1)
    if not data:
        raise HTTPException(status_code=422, detail="No consent recording was received. Choose a recording and try again.")
    if len(data) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="The consent recording is too large. Use a clip under 20 MB.")
    try:
        wav_bytes = audio.prepare_consent_audio(data)
    except audio.AudioError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Consent recording conversion failed")
        raise HTTPException(
            status_code=422,
            detail="Could not read this consent recording. Use a WAV, MP3, M4A, OGG or FLAC file.",
        ) from exc
    consent_id = uuid.uuid4().hex
    (TMP_DIR / f"consent-{consent_id}.wav").write_bytes(wav_bytes)
    return {
        "consent_draft_id": consent_id,
        "filename": "consent.wav",
        "mime": "audio/wav",
        "size_bytes": len(wav_bytes),
        "preview_url": f"/api/voices/consent-drafts/{consent_id}/preview",
    }


@app.get("/api/voices/consent-drafts/{consent_id}/preview")
def preview_consent_draft(consent_id: str) -> Response:
    if not _DRAFT_RE.fullmatch(consent_id):
        raise HTTPException(status_code=404, detail="Consent draft not found. Upload the recording again.")
    try:
        payload = (TMP_DIR / f"consent-{consent_id}.wav").read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="This consent draft expired. Upload the recording again.") from exc
    return Response(content=payload, media_type="audio/wav", headers={"Cache-Control": "no-store"})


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

    consent_draft_path: Path | None = None
    consent_bytes: bytes | None = None
    if payload.consent_audio_draft_id:
        if not _DRAFT_RE.fullmatch(payload.consent_audio_draft_id):
            raise HTTPException(
                status_code=404,
                detail="This consent recording expired. Upload the consent recording again.",
            )
        consent_draft_path = TMP_DIR / f"consent-{payload.consent_audio_draft_id}.wav"
        if not consent_draft_path.is_file():
            raise HTTPException(
                status_code=404,
                detail="This consent recording expired. Upload the consent recording again.",
            )
        try:
            consent_bytes = consent_draft_path.read_bytes()
        except OSError as exc:
            raise HTTPException(
                status_code=409,
                detail="This consent recording is damaged. Upload the consent recording again.",
            ) from exc
        if not consent_bytes:
            raise HTTPException(
                status_code=404,
                detail="This consent recording expired. Upload the consent recording again.",
            )

    voice_id = uuid.uuid4().hex
    voice_dir = VOICES_DIR / voice_id
    final_wav = voice_dir / "reference.wav"
    consent_rel = ""
    try:
        voice_dir.mkdir(parents=True, exist_ok=True)
        # Copy bytes, then replace atomically. This works on Windows even while
        # another process still has the draft open (for example, a preview player).
        audio_bytes = wav_path.read_bytes()
        staged = voice_dir / "reference.wav.tmp"
        staged.write_bytes(audio_bytes)
        os.replace(staged, final_wav)
        wav_size = len(audio_bytes)
        if consent_bytes is not None:
            consent_staged = voice_dir / "consent.wav.tmp"
            consent_staged.write_bytes(consent_bytes)
            os.replace(consent_staged, voice_dir / "consent.wav")
            consent_rel = f"voices/{voice_id}/consent.wav"
    except Exception:
        shutil.rmtree(voice_dir, ignore_errors=True)
        logger.exception("Could not save audio files for draft %s", payload.draft_id)
        raise HTTPException(
            status_code=500,
            detail="Could not save the audio files to disk. Check that the data folder is writable, then try again.",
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
        "consent_audio_file": consent_rel,
        "size_bytes": int(wav_size),
    }
    try:
        voice = db.insert_voice(record)
    except Exception as exc:
        shutil.rmtree(voice_dir, ignore_errors=True)
        logger.exception("Could not save voice profile")
        raise HTTPException(status_code=500, detail="Could not save the voice profile.") from exc
    leftovers = [wav_path, meta_path]
    if consent_draft_path is not None:
        leftovers.append(consent_draft_path)
    for leftover in leftovers:
        try:
            leftover.unlink(missing_ok=True)
        except OSError:
            # Usually a preview player still has the draft open on Windows.
            # Stale drafts expire automatically, so this is safe to skip.
            logger.info("Draft file %s is still open; it will expire later", leftover.name)
    return voice


def _consent_file_path(raw: dict[str, Any]) -> Path | None:
    rel = str(raw.get("consent_audio_file") or "")
    if not rel:
        return None
    path = (DATA_DIR / rel).resolve()
    if DATA_DIR.resolve() not in path.parents or not path.is_file():
        return None
    return path


def _bulk_voice_record(raw: dict[str, Any]) -> dict[str, Any]:
    path = (DATA_DIR / raw["reference_file"]).resolve()
    if DATA_DIR.resolve() not in path.parents or not path.is_file():
        raise HTTPException(status_code=404, detail=f"The reference audio for {raw['name']} is missing.")
    try:
        wav_bytes = path.read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail=f"The reference audio for {raw['name']} is missing.") from exc
    record: dict[str, Any] = {
        "id": raw["id"],
        "name": raw["name"],
        "description": raw.get("description", ""),
        "language": raw.get("language", "en"),
        "consent_type": raw["consent_type"],
        "consent_note": raw.get("consent_note", ""),
        "consent_at": raw.get("consent_at"),
        "created_at": raw.get("created_at"),
        "duration_s": raw["duration_s"],
        "original_duration_s": raw.get("original_duration_s", raw["duration_s"]),
        "sample_rate": raw["sample_rate"],
        "quality_score": raw.get("quality_score", 0),
        "quality_label": raw.get("quality_label", ""),
        "metrics": db._loads(raw.get("metrics_json"), {}),
        "waveform": db._loads(raw.get("waveform_json"), []),
        "reference": {
            "filename": "reference.wav",
            "mime": "audio/wav",
            "base64": base64.b64encode(wav_bytes).decode("ascii"),
        },
    }
    consent_path = _consent_file_path(raw)
    if consent_path is not None:
        try:
            consent_bytes = consent_path.read_bytes()
        except OSError:
            consent_bytes = b""
        if consent_bytes:
            record["consent_audio"] = {
                "filename": "consent.wav",
                "mime": "audio/wav",
                "base64": base64.b64encode(consent_bytes).decode("ascii"),
            }
    return record


@app.get("/api/voices/export")
def export_library() -> Response:
    cleanup_orphan_voice_dirs()
    records = [_bulk_voice_record(raw) for raw in db.list_voices_raw()]
    payload = {
        "format": "echo.library.v1",
        "exported_at": db.now_iso(),
        "voice_count": len(records),
        "voices": records,
    }
    stamp = time.strftime("%Y%m%d-%H%M%S")
    return Response(
        content=json.dumps(payload),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="echo-library-{stamp}.echo.library.json"',
            "Cache-Control": "no-store",
        },
    )


def _decode_embedded_audio(value: Any, label: str, *, max_bytes: int) -> bytes:
    if not isinstance(value, dict):
        raise HTTPException(status_code=400, detail=f"{label} audio is missing from the import file.")
    encoded = value.get("base64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise HTTPException(status_code=400, detail=f"{label} audio has no base64 data.")
    try:
        raw = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError) as exc:
        raise HTTPException(status_code=400, detail=f"{label} audio is not valid base64.") from exc
    if not raw:
        raise HTTPException(status_code=400, detail=f"{label} audio is empty.")
    if len(raw) > max_bytes:
        raise HTTPException(status_code=413, detail=f"{label} audio is too large for a bulk import.")
    return raw


@app.post("/api/voices/import")
async def import_library(request: Request) -> dict[str, Any]:
    try:
        payload = await request.json()
    except Exception as exc:
        raise HTTPException(status_code=400, detail="The import file is not valid JSON.") from exc
    if not isinstance(payload, dict) or payload.get("format") != "echo.library.v1":
        raise HTTPException(
            status_code=400,
            detail="This is not an Echo voice library file. Choose a file exported with 'Export all'.",
        )
    entries = payload.get("voices")
    if not isinstance(entries, list):
        raise HTTPException(status_code=400, detail="The import file has no voice list.")
    if len(entries) > 500:
        raise HTTPException(status_code=400, detail="This file has more than 500 voices. Split it into smaller files.")

    existing_ids = db.list_voice_ids()
    seen: set[str] = set()
    prepared: list[tuple[dict[str, Any], str, bytes, bytes | None]] = []
    skipped = 0
    for index, entry in enumerate(entries, start=1):
        if not isinstance(entry, dict):
            raise HTTPException(status_code=400, detail=f"Voice {index} in the import file is not an object.")
        voice_id = str(entry.get("id") or "").strip()
        if voice_id:
            if not re.fullmatch(r"[a-f0-9]{32}", voice_id):
                raise HTTPException(status_code=400, detail=f"Voice {index} has an invalid id.")
            if voice_id in existing_ids or voice_id in seen:
                skipped += 1
                continue
        else:
            voice_id = uuid.uuid4().hex
        name = " ".join(str(entry.get("name") or "").split())[:80]
        if not name:
            raise HTTPException(status_code=400, detail=f"Voice {index} has no name.")
        consent_type = str(entry.get("consent_type") or "self")
        if consent_type not in ("self", "permission", "synthetic"):
            consent_type = "self"
        consent_note = str(entry.get("consent_note") or "")[:200]
        if consent_type == "permission" and len(consent_note.strip()) < 3:
            raise HTTPException(
                status_code=400,
                detail=f"Voice {index} ({name}) says permission was given, but has no permission note.",
            )
        reference_bytes = _decode_embedded_audio(entry.get("reference"), f"Voice {index} ({name}) reference", max_bytes=MAX_UPLOAD_BYTES)
        if reference_bytes[:4] != b"RIFF" or reference_bytes[8:12] != b"WAVE":
            raise HTTPException(
                status_code=400,
                detail=f"Voice {index} ({name}) reference audio is not a WAV file.",
            )
        try:
            info = audio.wav_info(reference_bytes)
        except audio.AudioError as exc:
            raise HTTPException(status_code=400, detail=f"Voice {index} ({name}) reference audio cannot be read.") from exc
        consent_bytes: bytes | None = None
        if entry.get("consent_audio") is not None:
            raw_consent = _decode_embedded_audio(
                entry.get("consent_audio"), f"Voice {index} ({name}) consent", max_bytes=20 * 1024 * 1024
            )
            try:
                consent_bytes = audio.prepare_consent_audio(raw_consent)
            except audio.AudioError as exc:
                raise HTTPException(
                    status_code=400,
                    detail=f"Voice {index} ({name}) consent recording cannot be read: {exc}",
                ) from exc
        try:
            duration_s = float(entry.get("duration_s") or info["duration_s"])
            original_duration_s = float(entry.get("original_duration_s") or duration_s)
            sample_rate = int(entry.get("sample_rate") or info["sample_rate"])
            quality_score = max(0, min(100, int(entry.get("quality_score") or 70)))
        except (TypeError, ValueError) as exc:
            raise HTTPException(status_code=400, detail=f"Voice {index} ({name}) has invalid audio details.") from exc
        if duration_s <= 0 or sample_rate <= 0:
            raise HTTPException(status_code=400, detail=f"Voice {index} ({name}) has invalid audio details.")
        record = {
            "id": voice_id,
            "name": name,
            "description": str(entry.get("description") or "")[:240],
            "language": "en",
            "consent_type": consent_type,
            "consent_note": consent_note,
            "consent_at": str(entry.get("consent_at") or db.now_iso()),
            "created_at": str(entry.get("created_at") or db.now_iso()),
            "duration_s": duration_s,
            "original_duration_s": original_duration_s,
            "sample_rate": sample_rate,
            "quality_score": quality_score,
            "quality_label": str(entry.get("quality_label") or "Good")[:40],
            "metrics": entry.get("metrics") if isinstance(entry.get("metrics"), dict) else {},
            "waveform": entry.get("waveform") if isinstance(entry.get("waveform"), list) else [],
            "reference_file": f"voices/{voice_id}/reference.wav",
            "consent_audio_file": f"voices/{voice_id}/consent.wav" if consent_bytes else "",
            "size_bytes": len(reference_bytes),
        }
        seen.add(voice_id)
        prepared.append((record, voice_id, reference_bytes, consent_bytes))

    imported: list[dict[str, Any]] = []
    for record, voice_id, reference_bytes, consent_bytes in prepared:
        voice_dir = (VOICES_DIR / voice_id).resolve()
        if VOICES_DIR.resolve() not in voice_dir.parents:
            raise HTTPException(status_code=400, detail="Invalid voice path in the import file.")
        try:
            voice_dir.mkdir(parents=True, exist_ok=True)
            staged = voice_dir / "reference.wav.tmp"
            staged.write_bytes(reference_bytes)
            os.replace(staged, voice_dir / "reference.wav")
            if consent_bytes is not None:
                staged_consent = voice_dir / "consent.wav.tmp"
                staged_consent.write_bytes(consent_bytes)
                os.replace(staged_consent, voice_dir / "consent.wav")
            voice = db.insert_voice(record)
        except Exception as exc:
            shutil.rmtree(voice_dir, ignore_errors=True)
            logger.exception("Could not import voice %s", voice_id)
            raise HTTPException(status_code=500, detail="Could not save an imported voice profile.") from exc
        imported.append(voice)
    logger.info("Imported %d voices from a library file (%d skipped)", len(imported), skipped)
    return {"imported": len(imported), "skipped": skipped, "voices": imported}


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
        "format": "echo.voice.v1",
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
    consent_path = _consent_file_path(raw)
    if consent_path is not None:
        try:
            consent_bytes = consent_path.read_bytes()
        except OSError:
            consent_bytes = b""
        if consent_bytes:
            payload["consent"] = {
                "filename": "consent.wav",
                "mime": "audio/wav",
                "base64": base64.b64encode(consent_bytes).decode("ascii"),
            }
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", raw["name"]).strip("-")[:60] or "voice"
    return Response(
        content=json.dumps(payload),
        media_type="application/json",
        headers={
            "Content-Disposition": f'attachment; filename="{safe}.echo.json"',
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


@app.get("/api/voices/{voice_id}/consent-audio")
def voice_consent_audio(voice_id: str) -> Response:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    path = _consent_file_path(raw)
    if path is None:
        raise HTTPException(status_code=404, detail="No recorded consent is saved for this voice.")
    try:
        payload = path.read_bytes()
    except OSError as exc:
        raise HTTPException(status_code=404, detail="No recorded consent is saved for this voice.") from exc
    return Response(content=payload, media_type="audio/wav", headers={"Cache-Control": "no-store"})


@app.post("/api/voices/{voice_id}/consent-audio")
async def replace_voice_consent_audio(voice_id: str, file: UploadFile = File(...)) -> dict[str, Any]:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    data = await file.read(20 * 1024 * 1024 + 1)
    if not data:
        raise HTTPException(status_code=422, detail="No consent recording was received. Choose a recording and try again.")
    if len(data) > 20 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="The consent recording is too large. Use a clip under 20 MB.")
    try:
        wav_bytes = audio.prepare_consent_audio(data)
    except audio.AudioError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    except Exception as exc:
        logger.exception("Consent recording conversion failed for voice %s", voice_id)
        raise HTTPException(
            status_code=422,
            detail="Could not read this consent recording. Use a WAV, MP3, M4A, OGG or FLAC file.",
        ) from exc
    directory = (VOICES_DIR / voice_id).resolve()
    if VOICES_DIR.resolve() not in directory.parents:
        raise HTTPException(status_code=400, detail="Invalid voice path.")
    final_path = directory / "consent.wav"
    staged = directory / "consent.wav.tmp"
    previous = final_path.read_bytes() if final_path.is_file() else None
    try:
        directory.mkdir(parents=True, exist_ok=True)
        staged.write_bytes(wav_bytes)
        os.replace(staged, final_path)
    except OSError as exc:
        try:
            staged.unlink(missing_ok=True)
        except OSError:
            pass
        logger.info("Could not save consent recording for voice %s (%s)", voice_id, exc)
        raise HTTPException(status_code=409, detail="Could not save the consent recording. Try again.") from exc
    try:
        updated = db.update_voice_consent_audio(voice_id, f"voices/{voice_id}/consent.wav")
    except Exception as exc:
        logger.exception("Could not update consent recording for voice %s", voice_id)
        try:
            if previous is not None:
                restore = directory / "consent.wav.restore"
                restore.write_bytes(previous)
                os.replace(restore, final_path)
            else:
                final_path.unlink(missing_ok=True)
        except OSError:
            logger.exception("Could not restore the previous consent recording for voice %s", voice_id)
        raise HTTPException(status_code=500, detail="Could not save the consent recording.") from exc
    if not updated:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    logger.info("Updated consent recording for voice %s", voice_id)
    return updated


@app.delete("/api/voices/{voice_id}/consent-audio")
def delete_voice_consent_audio(voice_id: str) -> dict[str, Any]:
    raw = db.get_voice_raw(voice_id)
    if not raw:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    path = _consent_file_path(raw)
    if path is not None:
        try:
            path.unlink(missing_ok=True)
        except OSError as exc:
            logger.info("Could not remove consent recording for voice %s (%s)", voice_id, exc)
            raise HTTPException(
                status_code=409,
                detail="Could not remove the consent recording. Close any player that uses it, then try again.",
            ) from exc
    updated = db.update_voice_consent_audio(voice_id, "")
    if not updated:
        raise HTTPException(status_code=404, detail="Voice profile not found.")
    return updated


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
def list_generations(
    limit: int = Query(default=60, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> list[dict[str, Any]]:
    return db.list_generations(limit, offset)


@app.get("/api/generations/library")
def library_generations(
    status: Literal["all", "done", "active", "problem"] = Query(default="all"),
    voice: str = Query(default="", max_length=200),
    q: str = Query(default="", max_length=200),
    limit: int = Query(default=60, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict[str, Any]:
    return db.query_generations(
        status=status,
        voice=voice.strip(),
        query=q,
        limit=limit,
        offset=offset,
    )


def _safe_name_part(value: str, fallback: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "-", value).strip("-.")[:40]
    return cleaned or fallback


@app.get("/api/generations/export")
def export_generations() -> FileResponse:
    rows = db.list_done_generations_raw()
    if not rows:
        raise HTTPException(status_code=409, detail="No finished recordings to export yet.")

    stamp = time.strftime("%Y%m%d-%H%M%S")
    fd, temp_name = tempfile.mkstemp(prefix="echo-recordings-", suffix=".zip", dir=TMP_DIR)
    os.close(fd)
    temp_path = Path(temp_name)
    manifest: list[dict[str, Any]] = []
    try:
        with zipfile.ZipFile(temp_path, "w", compression=zipfile.ZIP_STORED) as archive:
            for row in rows:
                rel = str(row.get("output_file") or "")
                if not rel:
                    continue
                source = (DATA_DIR / rel).resolve()
                if DATA_DIR.resolve() not in source.parents or not source.is_file():
                    continue
                arcname = (
                    f"recordings/{_safe_name_part(str(row['voice_name']), 'voice')}-{row['id']}.wav"
                )
                archive.write(source, arcname)
                manifest.append(
                    {
                        "id": row["id"],
                        "file": arcname,
                        "voice_name": row["voice_name"],
                        "engine": row["engine"],
                        "language": row["language"],
                        "text": row["text"],
                        "settings": db._loads(row.get("settings_json"), {}),
                        "seed": row["seed"],
                        "duration_s": row.get("duration_s"),
                        "created_at": row["created_at"],
                        "completed_at": row.get("completed_at"),
                    }
                )
            if not manifest:
                raise HTTPException(
                    status_code=409,
                    detail="The audio files for your finished recordings are missing.",
                )
            archive.writestr(
                "recordings.json",
                json.dumps(
                    {
                        "format": "echo.recordings.v1",
                        "exported_at": db.now_iso(),
                        "recording_count": len(manifest),
                        "recordings": manifest,
                    },
                    indent=2,
                ),
            )
    except Exception:
        temp_path.unlink(missing_ok=True)
        raise
    logger.info("Exported %d recordings as a ZIP archive", len(manifest))
    return FileResponse(
        temp_path,
        media_type="application/zip",
        filename=f"echo-recordings-{stamp}.zip",
        background=BackgroundTask(temp_path.unlink, missing_ok=True),
    )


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
        return FileResponse(path, media_type="audio/wav", filename=f"echo-{generation_id[:8]}.wav")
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
            "detail": "The Echo interface is not built yet. Run `bun run dev` for development, or `bun run build` and restart."
        },
    )
