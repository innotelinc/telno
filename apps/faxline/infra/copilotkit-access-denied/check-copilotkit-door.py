#!/usr/bin/env python3
"""Can somebody still sign in to CopilotKit, and is the door beside it still shut?

WHY THIS EXISTS
---------------
`cpk.lab.innotel.us` is the self-hosted CopilotKit dashboard, and its sign-in is
Authentik SSO (`cpk-dashboard` client, provider `CopilotKit Dashboard`). Between the
2026-11-14 morning and that afternoon the whole stack was reinstalled on a new host
(`192.168.1.114`, a fresh k3d cluster) and the edge was pointed at it; the fresh
CopilotKit CLI install had left its **own bootstrap** auth in place —

    AUTH_ISSUER=http://localhost:41313
    APP_FRONTEND_ORIGIN=http://cpk.localhost:36861

— so `/auth/providers` resolved against a local auth worker that was not running, every
sign-in ended at `/auth/error?error=Configuration`, and the page that was supposed to say
"you signed in but this account is not an evaluator" instead said the server was
misconfigured. Nothing in the estate noticed: the edge was up, the name answered 200, and
the app rendered its own front page perfectly. A second, quieter fault sat underneath it:
the frontend nginx forwarded `X-Forwarded-Proto $scheme` — always `http` behind the k3d
load balancer — so even correct config would have generated `http://` callback URLs.

So this check asks the two questions nothing else asks:

  * does the sign-in the page offers still lead to **our** identity provider, with an
    `https://` callback for the public name and our client id; and
  * is the access-denied door — the page a non-member of
    `copilotkit-local-evaluators` is redirected to by the Authentik flow — still
    serving its own branded page rather than an error?

WHAT IT ASSERTS
---------------
  1. PROVIDERS — `cpk.lab.innotel.us/auth/providers` answers 200 JSON with a provider
     whose `signinUrl` and `callbackUrl` are on `https://cpk.lab.innotel.us`. A URL on
     `localhost`, `cpk.localhost` or plain `http` is the CLI bootstrap config and is a
     failure, because it is exactly the state that broke sign-in. No provider at all is
     the other half of the same state.
  2. SIGN-IN STARTS — the app's own button: `GET /auth/csrf` for a token, then
     `POST /auth/signin/<provider>` with it. The answer has to be a redirect to
     `https://auth.innotel.us/application/o/authorize/` carrying `client_id` and an
     `https://cpk.lab.innotel.us/auth/callback/…` `redirect_uri`. A redirect to
     `/auth/error?error=…` is a failure and names the error the page would have shown.
     This is the assertion that would have caught 2026-11-14 within half an hour, and it
     needs no credential: it stops at the IdP's front door.
  3. DENY PAGE — `https://access.lab.innotel.us/` answers 200 and is the branded page
     (it names CopilotKit and says "No access"). A 5xx is the page's container or its
     proxy being down; a 200 that does not name the product is something else answering
     on that name. The page is served from `192.168.1.71:8099`, not from the app, so it
     fails and recovers independently of everything above.
  4. FRONT PAGE — `cpk.lab.innotel.us/login` answers 200 and names CopilotKit, so the
     edge → k3d → frontend hop is tested and not just the API's auth routes.

What this deliberately does not assert: whether the Authentik flow still redirects
non-members to the deny page. That is `infra/copilotkit-access-denied/apply-authentik.sh`
(a negated `copilotkit-group-access` policy binding on the provider-authorization flow plus
a static redirect stage), it lives in the IdP rather than on either host, and proving it
needs a real non-member credential. `check-sso-callbacks` covers the other half — that the
callback fits the proxy's header buffer.

Run it from a host that can reach the names the way a person does (the edge):

    ./scripts/check-copilotkit-door.py
    ./scripts/check-copilotkit-door.py --prom ${TEXTFILE_DIR}/estate-check-copilotkit-door.prom
    ./scripts/check-copilotkit-door.py --json

Exit codes: 0 = both doors behaved, 1 = one did not, 2 = the app could not be reached at
all (the name did not answer, which is not an answer about sign-in).
"""
from __future__ import annotations

import argparse
import http.cookiejar
import json
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))

from estate_check import Audit, Finding, write_prom  # noqa: E402

APP = "https://cpk.lab.innotel.us"
ACCESS = "https://access.lab.innotel.us/"
IDP = "https://auth.innotel.us/application/o/authorize/"
CLIENT_ID = "cpk-dashboard"
PLACEHOLDER_HOSTS = ("localhost", "127.0.0.1", "cpk.localhost")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Report a redirect instead of following it — the Location *is* the finding."""

    def redirect_request(self, *args, **kwargs):  # noqa: D102
        return None


def fetch(url: str, timeout: float, data: bytes | None = None,
          headers: dict[str, str] | None = None,
          jar: http.cookiejar.CookieJar | None = None):
    """Return (status, headers, body). A redirect comes back as its own status."""
    handlers = [NoRedirect()]
    if jar is not None:
        handlers.insert(0, urllib.request.HTTPCookieProcessor(jar))
    opener = urllib.request.build_opener(*handlers)
    request = urllib.request.Request(url, data=data, headers=headers or {},
                                     method="POST" if data is not None else "GET")
    try:
        with opener.open(request, timeout=timeout) as response:
            return response.status, dict(response.headers), response.read()
    except urllib.error.HTTPError as error:
        return error.code, dict(error.headers or {}), error.read()
    except (urllib.error.URLError, OSError):
        return None, {}, b""


def check_providers(app: str, timeout: float) -> tuple[Audit, str | None, bool]:
    """Assertion 1. Returns the audit, the provider id, and whether anything answered."""
    result = Audit()
    status, _, body = fetch(app + "/auth/providers", timeout)
    if status is None:
        return result, None, False
    if status != 200:
        result.findings.append(Finding(
            "providers-status", "fail",
            f"{app}/auth/providers answered {status} — the auth routes are not up"))
        return result, None, True
    try:
        providers = json.loads(body.decode("utf-8", "replace"))
    except ValueError:
        result.findings.append(Finding(
            "providers-unreadable", "fail",
            f"{app}/auth/providers answered 200 but not JSON — the proxy may be serving "
            "the SPA shell in place of the API"))
        return result, None, True
    if not isinstance(providers, dict) or not providers:
        result.findings.append(Finding(
            "provider-missing", "fail",
            f"{app}/auth/providers lists no provider — the dashboard is signed out "
            "everywhere, because there is nothing to sign in with"))
        return result, None, True

    host = urlsplit(app).hostname or ""
    chosen = None
    for pid, provider in providers.items():
        if not isinstance(provider, dict):
            continue
        if chosen is None or pid == "enterprise-sso":
            chosen = (pid, provider)
    assert chosen is not None
    pid, provider = chosen

    for field in ("signinUrl", "callbackUrl"):
        value = str(provider.get(field) or "")
        parts = urlsplit(value)
        if parts.scheme != "https" or parts.hostname != host:
            result.findings.append(Finding(
                f"provider-{field}", "fail",
                f"provider {pid} has {field}={value or '(empty)'} — not https on {host}. "
                "This is the CLI bootstrap config (AUTH_ISSUER/APP_FRONTEND_ORIGIN), which "
                "makes every sign-in end at /auth/error?error=Configuration"))
        elif any(bad in value for bad in PLACEHOLDER_HOSTS):
            result.findings.append(Finding(
                f"provider-{field}-placeholder", "fail",
                f"provider {pid} has {field}={value} — a placeholder host"))

    if not str(provider.get("name") or "").strip():
        result.findings.append(Finding(
            "provider-name", "warn",
            f"provider {pid} has no display name — the sign-in button will read blank"))
    return result, pid, True


def check_signin(app: str, provider_id: str, timeout: float) -> Audit:
    """Assertion 2 — the exact path the page's button takes, up to the IdP's door."""
    result = Audit()
    jar = http.cookiejar.CookieJar()
    status, _, body = fetch(app + "/auth/csrf", timeout,
                            headers={"Accept": "application/json"}, jar=jar)
    token = ""
    if status == 200:
        try:
            token = str(json.loads(body.decode("utf-8", "replace")).get("csrfToken") or "")
        except ValueError:
            token = ""
    if not token:
        result.findings.append(Finding(
            "signin-csrf", "fail",
            f"{app}/auth/csrf did not return a token (status {status}) — the sign-in "
            "button cannot start a flow"))
        return result

    form = urllib.parse.urlencode({"csrfToken": token, "callbackUrl": "/"}).encode()
    status, headers, _ = fetch(
        f"{app}/auth/signin/{urllib.parse.quote(provider_id)}", timeout, data=form,
        headers={"Content-Type": "application/x-www-form-urlencoded", "Accept": "text/html"},
        jar=jar)
    location = headers.get("Location") or headers.get("location") or ""
    if status is None:
        result.findings.append(Finding(
            "signin-unreachable", "fail",
            f"{app}/auth/signin/{provider_id} did not answer"))
        return result
    if "error=" in location:
        error = urllib.parse.parse_qs(urlsplit(location).query).get("error", [""])[0]
        result.findings.append(Finding(
            "signin-error", "fail",
            f"sign-in fails with error={error or '(unnamed)'} at {location} — this is what "
            "the person sees as a server configuration problem"))
        return result
    if status not in (302, 303, 307):
        result.findings.append(Finding(
            "signin-status", "fail",
            f"{app}/auth/signin/{provider_id} answered {status} instead of a redirect to "
            f"the IdP (Location: {location or 'none'})"))
        return result
    if not location.startswith(IDP):
        result.findings.append(Finding(
            "signin-not-idp", "fail",
            f"sign-in redirects to {location} — not {IDP}"))
        return result
    query = urllib.parse.parse_qs(urlsplit(location).query)
    if query.get("client_id", [""])[0] != CLIENT_ID:
        result.findings.append(Finding(
            "signin-client", "fail",
            f"sign-in asks for client_id="
            f"{query.get('client_id', ['(none)'])[0]}, not {CLIENT_ID} — the app is not "
            "using the Authentik provider created for it"))
    redirect_uri = query.get("redirect_uri", [""])[0]
    expected = f"{app}/auth/callback/"
    if not redirect_uri.startswith(expected):
        result.findings.append(Finding(
            "signin-redirect-uri", "fail",
            f"sign-in returns to {redirect_uri or '(none)'}, not {expected}… — Authentik "
            "will refuse it or the session lands on the wrong host"))
    return result


def check_deny_page(access: str, timeout: float) -> Audit:
    """Assertion 3."""
    result = Audit()
    status, _, body = fetch(access, timeout)
    text = body[:64_000].decode("utf-8", "replace")
    if status is None:
        result.findings.append(Finding(
            "deny-unreachable", "fail",
            f"{access} did not answer — a non-member now lands on a dead page"))
    elif status != 200:
        result.findings.append(Finding(
            "deny-status", "fail",
            f"{access} answered {status} — the access-denied page is down, so a "
            "non-member's sign-in ends at an error instead of an explanation"))
    elif "copilotkit" not in text.lower():
        result.findings.append(Finding(
            "deny-not-branded", "fail",
            f"{access} answered 200 but does not name CopilotKit — something else is "
            "answering on that name"))
    elif "no access" not in text.lower():
        result.findings.append(Finding(
            "deny-not-deny", "warn",
            f"{access} answered 200 and names CopilotKit but not the expected 'No access' "
            "heading — the page may have been replaced"))
    return result


def check_front_page(app: str, timeout: float) -> tuple[Audit, bool]:
    """Assertion 4. Returns the audit and whether anything answered."""
    result = Audit()
    status, _, body = fetch(app + "/login", timeout)
    if status is None:
        return result, False
    text = body[:64_000].decode("utf-8", "replace")
    if status != 200:
        result.findings.append(Finding(
            "front-status", "fail",
            f"{app}/login answered {status} — the edge, k3d or the frontend is down"))
    elif "copilotkit" not in text.lower():
        result.findings.append(Finding(
            "front-not-app", "fail",
            f"{app}/login answered 200 but does not name CopilotKit — a proxy error page "
            "or a parked host"))
    return result, True


def audit(app: str, access: str, timeout: float = 20.0) -> tuple[Audit, bool]:
    """All four assertions. `ran` is False when the app answered nothing at all."""
    total = Audit()
    providers, provider_id, providers_ok = check_providers(app, timeout)
    total.findings.extend(providers.findings)
    if provider_id:
        total.findings.extend(check_signin(app, provider_id, timeout).findings)
    total.findings.extend(check_deny_page(access, timeout).findings)
    front, front_ok = check_front_page(app, timeout)
    total.findings.extend(front.findings)
    return total, bool(providers_ok or front_ok)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--app", default=APP, help="the dashboard's public name")
    parser.add_argument("--access", default=ACCESS, help="the access-denied page")
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--prom", metavar="PATH", help="write a Prometheus textfile here")
    parser.add_argument("--json", action="store_true", help="machine-readable result")
    args = parser.parse_args(argv)

    def emit(result: Audit | None, ran: bool) -> None:
        if not args.prom:
            return
        try:
            write_prom(args.prom, "copilotkit-door", result, ran_ok=ran)
        except OSError as error:
            print(f"check-copilotkit-door: could not write {args.prom}: {error}",
                  file=sys.stderr)

    result, ran = audit(args.app.rstrip("/"), args.access, timeout=args.timeout)

    if not ran:
        emit(None, ran=False)
        print("check-copilotkit-door: the app did not answer — this host cannot see the name",
              file=sys.stderr)
        return 2

    emit(result, ran=True)
    if args.json:
        print(json.dumps({
            "findings": [{"code": f.code, "level": f.level, "message": f.message}
                         for f in result.findings],
            "failures": len(result.failures), "warnings": len(result.warnings),
        }, indent=2, sort_keys=True))
        return 0 if result.ok else 1

    print(f"  {args.app:<34} dashboard sign-in (Authentik SSO, client {CLIENT_ID})")
    print(f"  {args.access:<34} access-denied page")
    for finding in result.findings:
        print(f"{finding.level.upper():4} {finding.message}")
    print(f"check-copilotkit-door: {len(result.failures)} failure(s), "
          f"{len(result.warnings)} warning(s)")
    return 0 if result.ok else 1


if __name__ == "__main__":
    sys.exit(main())
