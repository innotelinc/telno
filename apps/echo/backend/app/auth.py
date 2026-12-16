"""Password login, sessions, API keys, and signed SSO state."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any

from . import config
from .db import connect, now_iso

logger = logging.getLogger("echo.auth")

SESSION_COOKIE = "echo_session"
SSO_STATE_COOKIE = "echo_sso_state"
PBKDF2_ITERATIONS = 260_000


def _b64encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")


def _b64decode(value: str) -> bytes:
    padding = "=" * (-len(value) % 4)
    return base64.urlsafe_b64decode(value + padding)


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt, PBKDF2_ITERATIONS)
    return f"pbkdf2_sha256${PBKDF2_ITERATIONS}${_b64encode(salt)}${_b64encode(digest)}"


def verify_password(password: str, stored: str) -> bool:
    if not stored or not password:
        return False
    try:
        scheme, iterations, salt_b64, digest_b64 = stored.split("$", 3)
        if scheme != "pbkdf2_sha256":
            return False
        salt = _b64decode(salt_b64)
        expected = _b64decode(digest_b64)
        actual = hashlib.pbkdf2_hmac(
            "sha256", password.encode("utf-8"), salt, int(iterations)
        )
        return hmac.compare_digest(actual, expected)
    except (ValueError, TypeError):
        return False


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def public_user(row: Any) -> dict[str, Any]:
    data = dict(row)
    return {
        "id": data["id"],
        "email": data["email"],
        "name": data.get("name", ""),
        "auth_source": data.get("auth_source", "local"),
        "role": data.get("role", "member"),
        "created_at": data.get("created_at"),
        "last_login_at": data.get("last_login_at"),
    }


# ------------------------------------------------------------------ users


def get_user_by_email(email: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM users WHERE email = ?", (email.strip().lower(),)
        ).fetchone()
    return dict(row) if row else None


def get_user_by_id(user_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
    return dict(row) if row else None


def _user_count() -> int:
    with connect() as conn:
        return int(conn.execute("SELECT COUNT(*) AS n FROM users").fetchone()["n"])


def create_user(
    email: str,
    name: str = "",
    *,
    password_hash: str = "",
    auth_source: str = "local",
    role: str = "member",
) -> dict[str, Any]:
    user_id = "usr_" + secrets.token_hex(8)
    email = email.strip().lower()
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO users (id, email, name, password_hash, auth_source, role, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
            """,
            (user_id, email, name.strip(), password_hash, auth_source, role, now_iso()),
        )
    return get_user_by_id(user_id)  # type: ignore[return-value]


def ensure_owner_account() -> dict[str, Any] | None:
    """Create or sync the configured local owner account for password login."""
    email = config.ADMIN_EMAIL
    if not email:
        return None
    existing = get_user_by_email(email)
    password = config.ADMIN_PASSWORD
    if existing is None:
        if _user_count() > 0 and not password:
            return None
        generated = not password
        password = password or secrets.token_urlsafe(18)
        user = create_user(
            email,
            "Owner",
            password_hash=hash_password(password),
            auth_source="local",
            role="owner",
        )
        if generated:
            path = config.DATA_DIR / "admin-password.txt"
            try:
                path.write_text(f"email: {email}\npassword: {password}\n", encoding="utf-8")
                try:
                    path.chmod(0o600)
                except OSError:
                    pass
                logger.warning("Created the owner account. The first password is in %s", path)
            except OSError:
                logger.warning("Created the owner account, but could not write %s", path)
        else:
            logger.info("Created owner account %s from ECHO_ADMIN_PASSWORD", email)
        return user
    if password and existing.get("auth_source") == "local":
        if not verify_password(password, existing.get("password_hash", "")):
            with connect() as conn:
                conn.execute(
                    "UPDATE users SET password_hash = ? WHERE id = ?",
                    (hash_password(password), existing["id"]),
                )
            existing = get_user_by_id(existing["id"])
    return existing


def upsert_sso_user(email: str, name: str = "") -> dict[str, Any]:
    email = email.strip().lower()
    existing = get_user_by_email(email)
    if existing:
        if name and name != existing.get("name"):
            with connect() as conn:
                conn.execute("UPDATE users SET name = ? WHERE id = ?", (name, existing["id"]))
            existing = get_user_by_id(existing["id"])
        return existing  # type: ignore[return-value]
    return create_user(email, name or email.split("@")[0], auth_source="authentik", role="member")


def touch_login(user_id: str) -> None:
    with connect() as conn:
        conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?", (now_iso(), user_id))


# --------------------------------------------------------------- sessions


def create_session(user_id: str) -> str:
    token = secrets.token_urlsafe(32)
    created = datetime.now(timezone.utc)
    expires = created + timedelta(days=max(1, config.SESSION_DAYS))
    with connect() as conn:
        conn.execute(
            "INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
            (
                _token_hash(token),
                user_id,
                created.isoformat(timespec="seconds").replace("+00:00", "Z"),
                expires.isoformat(timespec="seconds").replace("+00:00", "Z"),
            ),
        )
        conn.execute(
            "DELETE FROM sessions WHERE expires_at <= ?",
            (now_iso(),),
        )
    return token


def session_user(token: str) -> dict[str, Any] | None:
    if not token:
        return None
    digest = _token_hash(token)
    with connect() as conn:
        row = conn.execute(
            """
            SELECT u.*, s.expires_at
            FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.token_hash = ?
            """,
            (digest,),
        ).fetchone()
        if not row:
            return None
        if str(row["expires_at"]) <= now_iso():
            conn.execute("DELETE FROM sessions WHERE token_hash = ?", (digest,))
            return None
    return dict(row)


def delete_session(token: str) -> None:
    if not token:
        return
    with connect() as conn:
        conn.execute("DELETE FROM sessions WHERE token_hash = ?", (_token_hash(token),))


# --------------------------------------------------------------- API keys


def create_api_key(user_id: str, name: str) -> tuple[dict[str, Any], str]:
    raw_key = "echo_" + secrets.token_urlsafe(32)
    key_id = "key_" + secrets.token_hex(8)
    prefix = raw_key[:12]
    clean_name = " ".join(name.split())[:80] or "API key"
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            (key_id, user_id, clean_name, prefix, _token_hash(raw_key), now_iso()),
        )
    row = get_api_key(key_id)
    return _public_api_key(row), raw_key


def get_api_key(key_id: str) -> dict[str, Any] | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM api_keys WHERE id = ?", (key_id,)).fetchone()
    return dict(row) if row else None


def _public_api_key(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "name": row["name"],
        "prefix": row["prefix"],
        "created_at": row["created_at"],
        "last_used_at": row.get("last_used_at"),
    }


def list_api_keys(user_id: str) -> list[dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM api_keys WHERE user_id = ? ORDER BY created_at DESC", (user_id,)
        ).fetchall()
    return [_public_api_key(dict(row)) for row in rows]


def delete_api_key(user_id: str, key_id: str) -> bool:
    with connect() as conn:
        cur = conn.execute(
            "DELETE FROM api_keys WHERE id = ? AND user_id = ?", (key_id, user_id)
        )
    return cur.rowcount > 0


def api_key_user(raw_key: str) -> dict[str, Any] | None:
    raw_key = raw_key.strip()
    if not raw_key.startswith("echo_") or len(raw_key) < 20:
        return None
    digest = _token_hash(raw_key)
    with connect() as conn:
        row = conn.execute(
            """
            SELECT u.*, k.id AS api_key_id, k.name AS api_key_name,
                   k.prefix AS api_key_prefix
            FROM api_keys k JOIN users u ON u.id = k.user_id
            WHERE k.key_hash = ?
            """,
            (digest,),
        ).fetchone()
        if not row:
            return None
        conn.execute(
            "UPDATE api_keys SET last_used_at = ? WHERE id = ?",
            (now_iso(), row["api_key_id"]),
        )
    user = dict(row)
    user["api_key"] = {
        "id": user["api_key_id"],
        "name": user["api_key_name"],
        "prefix": user["api_key_prefix"],
    }
    return user


# ------------------------------------------------------------- SSO state


def make_sso_state(data: dict[str, Any], max_age_seconds: int = 600) -> str:
    payload = {
        **data,
        "exp": int(datetime.now(timezone.utc).timestamp()) + max_age_seconds,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    signature = hmac.new(
        config.secret_key().encode("utf-8"), b"sso:" + raw, hashlib.sha256
    ).digest()
    return _b64encode(raw) + "." + _b64encode(signature)


def read_sso_state(token: str) -> dict[str, Any] | None:
    if not token or "." not in token:
        return None
    raw_b64, sig_b64 = token.split(".", 1)
    try:
        raw = _b64decode(raw_b64)
        signature = _b64decode(sig_b64)
    except (ValueError, TypeError):
        return None
    expected = hmac.new(
        config.secret_key().encode("utf-8"), b"sso:" + raw, hashlib.sha256
    ).digest()
    if not hmac.compare_digest(signature, expected):
        return None
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return None
    if not isinstance(payload, dict) or int(payload.get("exp", 0)) < int(datetime.now(timezone.utc).timestamp()):
        return None
    return payload
