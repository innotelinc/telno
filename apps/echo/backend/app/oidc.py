"""Small OpenID Connect client for Authentik sign-in (login only)."""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

from . import config


class OidcError(Exception):
    """A user-readable SSO failure."""


def pkce_pair() -> tuple[str, str]:
    verifier = secrets.token_urlsafe(48)
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest())
        .decode("ascii")
        .rstrip("=")
    )
    return verifier, challenge


def _request_json(
    url: str,
    *,
    method: str = "GET",
    form: dict[str, str] | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 10,
) -> dict[str, Any]:
    data = urllib.parse.urlencode(form).encode("utf-8") if form is not None else None
    request = urllib.request.Request(url, data=data, method=method)
    request.add_header("Accept", "application/json")
    if data is not None:
        request.add_header("Content-Type", "application/x-www-form-urlencoded")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            body = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", errors="replace")[:200]
        raise OidcError(f"Identity provider answered {exc.code}{': ' + detail if detail else ''}") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise OidcError(f"Identity provider could not be reached: {exc}") from exc
    try:
        payload = json.loads(body)
    except ValueError as exc:
        raise OidcError("Identity provider returned an invalid response") from exc
    if not isinstance(payload, dict):
        raise OidcError("Identity provider returned an invalid response")
    return payload


def endpoints() -> dict[str, str]:
    explicit = {
        "authorization_endpoint": config.SSO_AUTHORIZE_URL,
        "token_endpoint": config.SSO_TOKEN_URL,
        "userinfo_endpoint": config.SSO_USERINFO_URL,
    }
    if all(explicit.values()):
        return explicit  # type: ignore[return-value]
    issuer = config.SSO_ISSUER_URL.rstrip("/")
    if not issuer:
        raise OidcError("SSO is not configured: set AUTHENTIK_ISSUER_URL")
    try:
        document = _request_json(f"{issuer}/.well-known/openid-configuration")
    except OidcError:
        if all(explicit.values()):
            return explicit  # type: ignore[return-value]
        raise
    result: dict[str, str] = {}
    for key, value in explicit.items():
        chosen = value or document.get(key)
        if not isinstance(chosen, str) or not chosen:
            raise OidcError(f"Identity provider discovery has no {key}")
        result[key] = chosen
    return result


def authorization_url(state: str, nonce: str, code_verifier: str) -> str:
    config_doc = endpoints()
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(code_verifier.encode("ascii")).digest())
        .decode("ascii")
        .rstrip("=")
    )
    query = urllib.parse.urlencode(
        {
            "client_id": config.SSO_CLIENT_ID,
            "redirect_uri": config.SSO_REDIRECT_URI,
            "response_type": "code",
            "scope": config.SSO_SCOPES,
            "state": state,
            "nonce": nonce,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    return f"{config_doc['authorization_endpoint']}?{query}"


def _claims_from_id_token(token: str) -> dict[str, Any]:
    try:
        payload = token.split(".")[1]
        payload += "=" * (-len(payload) % 4)
        value = json.loads(base64.urlsafe_b64decode(payload).decode("utf-8"))
        return value if isinstance(value, dict) else {}
    except (IndexError, ValueError):
        return {}


def _clean_identity(claims: dict[str, Any]) -> dict[str, str]:
    email = str(
        claims.get("email") or claims.get("preferred_username") or claims.get("upn") or ""
    ).strip().lower()
    if "@" not in email or " " in email:
        raise OidcError("The identity provider did not return an email address")
    name = str(claims.get("name") or claims.get("given_name") or "").strip()
    return {"email": email, "name": name or email.split("@")[0], "sub": str(claims.get("sub") or "")}


def exchange_code(code: str, code_verifier: str) -> dict[str, str]:
    config_doc = endpoints()
    tokens = _request_json(
        config_doc["token_endpoint"],
        method="POST",
        form={
            "grant_type": "authorization_code",
            "code": code,
            "redirect_uri": config.SSO_REDIRECT_URI,
            "client_id": config.SSO_CLIENT_ID,
            "client_secret": config.SSO_CLIENT_SECRET,
            "code_verifier": code_verifier,
        },
    )
    claims: dict[str, Any] = {}
    access_token = str(tokens.get("access_token") or "")
    if access_token:
        try:
            claims.update(
                _request_json(
                    config_doc["userinfo_endpoint"],
                    headers={"Authorization": f"Bearer {access_token}"},
                )
            )
        except OidcError:
            # A token response can still identify the person in its ID token.
            pass
    if not claims.get("email"):
        claims.update(_claims_from_id_token(str(tokens.get("id_token") or "")))
    return _clean_identity(claims)
