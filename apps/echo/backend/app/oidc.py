"""OpenID Connect client for Authentik sign-in (login only).

ID tokens are verified against the provider's JWKS, issuer, audience, expiry
and the nonce from the sign-in request before an Echo session is created.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import secrets
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

import jwt
from jwt.exceptions import InvalidTokenError, PyJWKError

from . import config

_ALLOWED_ALGORITHMS = {
    "RS256",
    "RS384",
    "RS512",
    "ES256",
    "ES384",
    "ES512",
    "PS256",
    "PS384",
    "PS512",
}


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
    issuer = config.SSO_ISSUER_URL.rstrip("/")
    if not issuer:
        raise OidcError("SSO is not configured: set AUTHENTIK_ISSUER_URL")
    explicit = {
        "authorization_endpoint": config.SSO_AUTHORIZE_URL,
        "token_endpoint": config.SSO_TOKEN_URL,
        "userinfo_endpoint": config.SSO_USERINFO_URL,
        "jwks_uri": config.SSO_JWKS_URL,
    }
    if all(explicit.values()):
        return {**explicit, "issuer": issuer}  # type: ignore[return-value]
    document = _request_json(f"{issuer}/.well-known/openid-configuration")
    discovered_issuer = str(document.get("issuer") or "").strip()
    if discovered_issuer and discovered_issuer.rstrip("/") != issuer:
        raise OidcError("Identity provider discovery issuer does not match AUTHENTIK_ISSUER_URL")
    result: dict[str, str] = {}
    for key, value in explicit.items():
        chosen = value or document.get(key)
        if not isinstance(chosen, str) or not chosen:
            raise OidcError(f"Identity provider discovery has no {key}")
        result[key] = chosen
    result["issuer"] = discovered_issuer.rstrip("/") if discovered_issuer else issuer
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


def _fetch_jwks(jwks_uri: str) -> list[dict[str, Any]]:
    document = _request_json(jwks_uri)
    keys = document.get("keys")
    if not isinstance(keys, list) or not keys:
        raise OidcError("Identity provider returned an invalid signing key list")
    return [key for key in keys if isinstance(key, dict)]


def verify_id_token(id_token: str, expected_nonce: str, config_doc: dict[str, str]) -> dict[str, Any]:
    """Verify signature, issuer, audience, expiry and nonce of an ID token."""
    if not id_token or not expected_nonce:
        raise OidcError("The identity provider's ID token is missing.")
    try:
        header = jwt.get_unverified_header(id_token)
    except InvalidTokenError as exc:
        raise OidcError("The identity provider's ID token is not valid.") from exc
    algorithm = str(header.get("alg") or "")
    if algorithm not in _ALLOWED_ALGORITHMS:
        raise OidcError("The identity provider signed the ID token with an unsupported algorithm.")
    key_id = str(header.get("kid") or "")
    candidates = []
    for key in _fetch_jwks(config_doc["jwks_uri"]):
        if str(key.get("use") or "sig") != "sig":
            continue
        key_algorithm = key.get("alg")
        if key_algorithm and str(key_algorithm) != algorithm:
            continue
        if key_id and str(key.get("kid") or "") != key_id:
            continue
        candidates.append(key)
    if not candidates:
        raise OidcError("The identity provider signing key for this token was not found.")

    decoded: dict[str, Any] | None = None
    for jwk in candidates:
        try:
            key = jwt.PyJWK(jwk).key
            decoded = jwt.decode(
                id_token,
                key=key,
                algorithms=[algorithm],
                audience=config.SSO_CLIENT_ID,
                leeway=max(0, config.SSO_CLOCK_SKEW_SECONDS),
                options={
                    "verify_iss": False,
                    "require": ["exp", "iat", "iss", "aud", "sub"],
                },
            )
            break
        except (InvalidTokenError, PyJWKError, ValueError, TypeError):
            continue
    if decoded is None:
        raise OidcError("The identity provider's ID token could not be verified.")

    expected_issuer = str(config_doc.get("issuer") or config.SSO_ISSUER_URL).rstrip("/")
    actual_issuer = str(decoded.get("iss") or "").rstrip("/")
    if not expected_issuer or actual_issuer != expected_issuer:
        raise OidcError("The identity provider's ID token has a wrong issuer.")
    nonce = str(decoded.get("nonce") or "")
    if not nonce or not hmac.compare_digest(nonce, expected_nonce):
        raise OidcError("The identity provider's ID token has a wrong nonce.")
    return decoded


def _clean_identity(claims: dict[str, Any]) -> dict[str, str]:
    email = str(
        claims.get("email") or claims.get("preferred_username") or claims.get("upn") or ""
    ).strip().lower()
    if "@" not in email or " " in email:
        raise OidcError("The identity provider did not return an email address")
    subject = str(claims.get("sub") or "").strip()
    if not subject:
        raise OidcError("The identity provider did not return an account id")
    name = str(claims.get("name") or claims.get("given_name") or "").strip()
    return {"email": email, "name": name or email.split("@")[0], "sub": subject}


def exchange_code(code: str, code_verifier: str, expected_nonce: str) -> dict[str, str]:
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
    id_token = str(tokens.get("id_token") or "").strip()
    if not id_token:
        raise OidcError("The identity provider did not return an ID token")
    claims: dict[str, Any] = dict(verify_id_token(id_token, expected_nonce, config_doc))

    access_token = str(tokens.get("access_token") or "")
    if not claims.get("email") and access_token:
        try:
            info = _request_json(
                config_doc["userinfo_endpoint"],
                headers={"Authorization": f"Bearer {access_token}"},
            )
        except OidcError:
            info = {}
        if info:
            info_sub = str(info.get("sub") or "").strip()
            if info_sub and info_sub != str(claims.get("sub") or ""):
                raise OidcError("The identity provider returned inconsistent account details")
            for field in ("email", "name", "given_name", "preferred_username", "upn"):
                if not claims.get(field) and info.get(field):
                    claims[field] = info[field]
    return _clean_identity(claims)
