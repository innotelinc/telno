"""Central configuration and local data paths for Echo."""

from __future__ import annotations

import os
import secrets
from pathlib import Path

VERSION = "1.0.0"

APP_DIR = Path(__file__).resolve().parent
ROOT_DIR = APP_DIR.parent.parent
FRONTEND_DIST = ROOT_DIR / "frontend" / "dist"

DATA_DIR = Path(os.getenv("ECHO_DATA_DIR", str(ROOT_DIR / "data"))).resolve()
VOICES_DIR = DATA_DIR / "voices"
GENERATIONS_DIR = DATA_DIR / "generations"
TMP_DIR = DATA_DIR / "tmp"
DB_PATH = DATA_DIR / "echo.db"


def _env_bool(name: str, default: bool) -> bool:
    raw = os.getenv(name)
    if raw is None:
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off", "")


PUBLIC_URL = os.getenv("ECHO_PUBLIC_URL", os.getenv("PUBLIC_URL", "http://127.0.0.1:8787")).rstrip("/")
COOKIE_SECURE = PUBLIC_URL.startswith("https://")
ADMIN_EMAIL = os.getenv("ECHO_ADMIN_EMAIL", "admin@echo.local").strip().lower()
ADMIN_PASSWORD = os.getenv("ECHO_ADMIN_PASSWORD", "")
SESSION_DAYS = int(os.getenv("ECHO_SESSION_DAYS", "7"))
LOGIN_MAX_ATTEMPTS = int(os.getenv("ECHO_LOGIN_MAX_ATTEMPTS", "5"))
LOGIN_WINDOW_SECONDS = int(os.getenv("ECHO_LOGIN_WINDOW_SECONDS", "900"))
LOGIN_IP_MAX_ATTEMPTS = int(os.getenv("ECHO_LOGIN_IP_MAX_ATTEMPTS", "20"))
SECRET_FILE = DATA_DIR / ".echo_secret"
SECRET_KEY_ENV = os.getenv("ECHO_SECRET_KEY", os.getenv("ECHO_SESSION_SECRET", ""))

SSO_PROVIDER = os.getenv("SSO_PROVIDER", "Authentik")
SSO_ISSUER_URL = os.getenv("AUTHENTIK_ISSUER_URL", "").rstrip("/")
SSO_CLIENT_ID = os.getenv("AUTHENTIK_CLIENT_ID", "")
SSO_CLIENT_SECRET = os.getenv("AUTHENTIK_CLIENT_SECRET", "")
SSO_REDIRECT_URI = os.getenv("AUTHENTIK_REDIRECT_URI", f"{PUBLIC_URL}/api/auth/sso/callback")
SSO_SCOPES = os.getenv("AUTHENTIK_SCOPES", "openid email profile")
SSO_AUTHORIZE_URL = os.getenv("AUTHENTIK_AUTHORIZE_URL", "")
SSO_TOKEN_URL = os.getenv("AUTHENTIK_TOKEN_URL", "")
SSO_USERINFO_URL = os.getenv("AUTHENTIK_USERINFO_URL", "")
SSO_JWKS_URL = os.getenv("AUTHENTIK_JWKS_URL", "")
SSO_CLOCK_SKEW_SECONDS = int(os.getenv("AUTHENTIK_CLOCK_SKEW_SECONDS", "30"))
SSO_ENABLED = _env_bool(
    "ECHO_SSO_ENABLED",
    bool(SSO_ISSUER_URL and SSO_CLIENT_ID and SSO_CLIENT_SECRET),
)


def secret_key() -> str:
    """Stable key for signed SSO state and provider-key encryption."""
    if SECRET_KEY_ENV:
        return SECRET_KEY_ENV
    try:
        existing = SECRET_FILE.read_text(encoding="utf-8").strip()
        if existing:
            return existing
    except OSError:
        pass
    value = secrets.token_urlsafe(48)
    try:
        ensure_dirs()
        SECRET_FILE.write_text(value, encoding="utf-8")
        try:
            SECRET_FILE.chmod(0o600)
        except OSError:
            pass
    except OSError:
        pass
    return value

MODEL_SR = 24_000
MAX_UPLOAD_BYTES = 40 * 1024 * 1024
MAX_UPLOAD_SECONDS = 120.0
MIN_REF_SECONDS = 5.05
MAX_REF_SECONDS = 15.0
MAX_TEXT_CHARS = 5_000
MAX_CHUNK_CHARS = 200

DRAFT_MAX_AGE_SECONDS = 24 * 60 * 60
HOST = os.getenv("ECHO_HOST", "127.0.0.1")
PORT = int(os.getenv("ECHO_PORT", "8787"))


def ensure_dirs() -> None:
    for path in (DATA_DIR, VOICES_DIR, GENERATIONS_DIR, TMP_DIR):
        path.mkdir(parents=True, exist_ok=True)


ensure_dirs()
