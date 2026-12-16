"""Encrypted provider API keys and connection checks."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import secrets
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import config
from .db import connect, now_iso

logger = logging.getLogger("echo.providers")

PROVIDERS: dict[str, dict[str, str]] = {
    "nvidia": {
        "label": "NVIDIA NIM",
        "env_key": "NVIDIA_API_KEY",
        "env_url": "NVIDIA_BASE_URL",
        "default_url": "https://integrate.api.nvidia.com/v1",
        "auth_scheme": "Bearer",
        "test_path": "/models",
    },
    "deepgram": {
        "label": "Deepgram",
        "env_key": "DEEPGRAM_API_KEY",
        "env_url": "DEEPGRAM_BASE_URL",
        "default_url": "https://api.deepgram.com",
        "auth_scheme": "Token",
        "test_path": "/v1/projects",
    },
    "omniroute": {
        "label": "OmniRoute gateway",
        "env_key": "OMNIROUTE_API_KEY",
        "env_url": "OMNIROUTE_BASE_URL",
        "default_url": "https://gateway.innotel.us/v1",
        "auth_scheme": "Bearer",
        "test_path": "/models",
    },
}


class ProviderError(Exception):
    """A clear user-facing provider key problem."""


def _derive_keys() -> tuple[bytes, bytes]:
    base = hashlib.sha256(f"echo-provider:{config.secret_key()}".encode("utf-8")).digest()
    enc = hmac.new(base, b"encrypt", hashlib.sha256).digest()
    mac = hmac.new(base, b"authenticate", hashlib.sha256).digest()
    return enc, mac


def _stream_xor(key: bytes, nonce: bytes, data: bytes) -> bytes:
    output = bytearray()
    counter = 0
    while len(output) < len(data):
        block = hmac.new(key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        chunk = data[len(output) : len(output) + len(block)]
        output.extend(a ^ b for a, b in zip(chunk, block))
        counter += 1
    return bytes(output)


def encrypt_secret(value: str) -> str:
    enc_key, mac_key = _derive_keys()
    nonce = secrets.token_bytes(16)
    encrypted = _stream_xor(enc_key, nonce, value.encode("utf-8"))
    tag = hmac.new(mac_key, b"v1" + nonce + encrypted, hashlib.sha256).digest()
    return "v1:" + base64.urlsafe_b64encode(nonce + encrypted + tag).decode("ascii")


def decrypt_secret(token: str) -> str:
    if not token:
        return ""
    try:
        if not token.startswith("v1:"):
            return ""
        raw = base64.urlsafe_b64decode(token[3:])
        if len(raw) < 48:
            return ""
        nonce, encrypted, tag = raw[:16], raw[16:-32], raw[-32:]
        enc_key, mac_key = _derive_keys()
        expected = hmac.new(mac_key, b"v1" + nonce + encrypted, hashlib.sha256).digest()
        if not hmac.compare_digest(tag, expected):
            return ""
        return _stream_xor(enc_key, nonce, encrypted).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return ""


def _spec(provider_id: str) -> dict[str, str]:
    spec = PROVIDERS.get(provider_id)
    if spec is None:
        raise ProviderError("Unknown API provider")
    return spec


def _stored_rows() -> dict[str, dict[str, Any]]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM provider_settings").fetchall()
    return {row["provider"]: dict(row) for row in rows}


def _hint(key: str) -> str:
    return f"••••{key[-4:]}" if key else ""


def _view(provider_id: str, row: dict[str, Any] | None = None) -> dict[str, Any]:
    spec = _spec(provider_id)
    stored_key = decrypt_secret(row.get("enc_key", "")) if row else ""
    env_key = os.getenv(spec["env_key"], "")
    key = stored_key or env_key
    source = "vault" if stored_key else "environment" if env_key else "none"
    hint = row.get("key_hint", "") if stored_key else _hint(env_key)
    base_url = (
        (row.get("base_url", "") if row else "")
        or os.getenv(spec["env_url"], "")
        or spec["default_url"]
    ).rstrip("/")
    return {
        "id": provider_id,
        "label": spec["label"],
        "env_key": spec["env_key"],
        "env_url": spec["env_url"],
        "configured": bool(key),
        "source": source,
        "hint": hint,
        "base_url": base_url,
        "default_base_url": spec["default_url"],
        "updated_at": row.get("updated_at") if row else None,
        "updated_by": row.get("updated_by", "") if row else "",
    }


def public_providers() -> list[dict[str, Any]]:
    rows = _stored_rows()
    return [_view(provider_id, rows.get(provider_id)) for provider_id in PROVIDERS]


def _resolve_key(provider_id: str) -> tuple[str, str]:
    spec = _spec(provider_id)
    row = _stored_rows().get(provider_id)
    key = (decrypt_secret(row.get("enc_key", "")) if row else "") or os.getenv(spec["env_key"], "")
    base_url = (
        (row.get("base_url", "") if row else "")
        or os.getenv(spec["env_url"], "")
        or spec["default_url"]
    ).rstrip("/")
    return key, base_url


def save_provider(
    provider_id: str,
    *,
    api_key: str | None,
    base_url: str | None,
    actor: str,
) -> dict[str, Any]:
    spec = _spec(provider_id)
    rows = _stored_rows()
    existing = rows.get(provider_id, {})
    enc_key = existing.get("enc_key", "")
    key_hint = existing.get("key_hint", "")
    stored_url = existing.get("base_url", "")
    if api_key is not None:
        cleaned_key = api_key.strip()
        if cleaned_key:
            enc_key = encrypt_secret(cleaned_key)
            key_hint = _hint(cleaned_key)
        else:
            enc_key = ""
            key_hint = ""
    if base_url is not None:
        cleaned_url = base_url.strip().rstrip("/")
        if cleaned_url:
            parsed = urllib.parse.urlparse(cleaned_url)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                raise ProviderError("Enter a base URL that starts with http:// or https://")
        if cleaned_url in ("", spec["default_url"]):
            stored_url = ""
        else:
            stored_url = cleaned_url
    with connect() as conn:
        conn.execute(
            """
            INSERT INTO provider_settings (provider, enc_key, key_hint, base_url, updated_at, updated_by)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider) DO UPDATE SET
                enc_key = excluded.enc_key,
                key_hint = excluded.key_hint,
                base_url = excluded.base_url,
                updated_at = excluded.updated_at,
                updated_by = excluded.updated_by
            """,
            (provider_id, enc_key, key_hint, stored_url, now_iso(), actor[:120]),
        )
    return _view(provider_id, _stored_rows().get(provider_id))


def delete_provider(provider_id: str) -> dict[str, Any]:
    _spec(provider_id)
    with connect() as conn:
        conn.execute("DELETE FROM provider_settings WHERE provider = ?", (provider_id,))
    return _view(provider_id, None)


def _request_provider(url: str, headers: dict[str, str], timeout: int = 8) -> tuple[int, str]:
    request = urllib.request.Request(url, method="GET")
    for key, value in headers.items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return response.status, response.read(400).decode("utf-8", errors="replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(400).decode("utf-8", errors="replace")
    except (urllib.error.URLError, OSError) as exc:
        raise ProviderError(f"Could not reach {url}: {exc}") from exc


def test_provider(provider_id: str) -> dict[str, Any]:
    spec = _spec(provider_id)
    key, base_url = _resolve_key(provider_id)
    if not key:
        raise ProviderError(f"{spec['label']} has no API key yet")
    headers = {
        "Accept": "application/json",
        "Authorization": f"{spec['auth_scheme']} {key}",
    }
    url = base_url + spec["test_path"]
    status, body = _request_provider(url, headers)
    if 200 <= status < 300:
        return {"ok": True, "status": status, "message": f"{spec['label']} accepted the API key."}
    detail = ""
    try:
        parsed = json.loads(body)
        detail = str(parsed.get("error") or parsed.get("message") or parsed.get("detail") or "")
    except ValueError:
        detail = body.strip()
    detail = detail[:200]
    message = f"{spec['label']} answered {status}{': ' + detail if detail else ''}"
    if status in (401, 403):
        message = f"{spec['label']} rejected the API key ({status})."
    return {"ok": False, "status": status, "message": message}
