import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { getServerBackendUrl } from '@/lib/apiClient';
import { OSS_TOKEN_COOKIE, OSS_USER_COOKIE, sessionCookieOptions } from '@/lib/auth/cookies';

// Paths that don't require authentication in OSS mode.
// `/embed` serves the public website widget (e.g. /embed/dograh-widget.js),
// which must be fetchable without a session cookie so third-party sites can
// embed it — otherwise the middleware 307-redirects the asset to /auth/login.
const PUBLIC_PATHS = ['/auth/login', '/auth/signup', '/embed', '/connect'];

let cachedAuthProvider: string | null = null;

async function fetchAuthProvider(): Promise<string> {
  if (cachedAuthProvider) {
    return cachedAuthProvider;
  }

  try {
    const backendUrl = getServerBackendUrl();
    const res = await fetch(`${backendUrl}/api/v1/health`);
    if (res.ok) {
      const data = await res.json();
      // Only cache a DEFINITIVE answer from the backend. Never cache a failure:
      // this is a module-scoped cache with no TTL, so a single early request
      // during container startup (before the api service is reachable) would
      // otherwise poison it to 'local' for the life of the worker — redirecting
      // every Stack user to the local /auth/login form even though the backend
      // reports `stack`.
      cachedAuthProvider = (data.auth_provider as string) || 'local';
      return cachedAuthProvider;
    }
  } catch {
    // Backend not reachable — fall through without caching so we retry next request.
  }

  // Provider unknown (backend unreachable). Return a non-'local' sentinel so the
  // middleware does NOT guard/redirect: assuming 'local' here would bounce Stack
  // users to /auth/login. Deliberately not cached — the next request retries.
  return 'unknown';
}

const SESSION_MAX_AGE = 60 * 60 * 24 * 30;

/**
 * Turn the identity the edge already proved into this deployment's own session.
 *
 * Telno publishes this deployment behind Authentik: the edge answers 202 for a
 * signed-in session and forwards the account's email. There is no login form to
 * show and no password to check — the cookie minted here carries that identity
 * to the API, which trusts the same header.
 */
async function authentikSession(request: NextRequest): Promise<NextResponse> {
  try {
    // The API asks Authentik about this very cookie, so the identity never
    // travels as a header anybody here could set.
    const response = await fetch(`${getServerBackendUrl()}/api/v1/auth/sso`, {
      method: 'POST',
      headers: { cookie: request.headers.get('cookie') ?? '' },
    });
    if (response.ok) {
      const { token, user } = await response.json();
      const next = NextResponse.next();
      const options = sessionCookieOptions(request, SESSION_MAX_AGE);
      next.cookies.set(OSS_TOKEN_COOKIE, token, options);
      next.cookies.set(OSS_USER_COOKIE, JSON.stringify(user), options);
      return next;
    }
  } catch {
    // The API is unreachable: answer below rather than pretend to be signed in.
  }
  return new NextResponse(
    '<!doctype html><html><head><meta charset="utf-8"><title>Telno</title></head>'
      + '<body style="font:15px system-ui;padding:48px;background:#08080d;color:#e9e9f2">'
      + '<h1 style="font-size:18px">Sign in to Telno</h1>'
      + '<p>This app opens from <a style="color:#9b8cff" href="https://telno.services">telno.services</a>. '
      + 'Use the sign-in there, then come back to this page.</p></body></html>',
    { status: 401, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
}

export async function middleware(request: NextRequest) {
  const authProvider = await fetchAuthProvider();

  // Authentik: the edge proved the session. Mint this app's cookie from that
  // identity and never show a login form — no username, no password.
  if (authProvider === 'authentik') {
    if (request.cookies.get(OSS_TOKEN_COOKIE)?.value) {
      return NextResponse.next();
    }
    return authentikSession(request);
  }

  // Only handle OSS mode
  if (authProvider !== 'local') {
    return NextResponse.next();
  }

  const token = request.cookies.get(OSS_TOKEN_COOKIE)?.value;
  const { pathname } = request.nextUrl;

  // Allow public paths without auth. Match on a path-segment boundary (exact
  // match or a `/`-delimited subpath) rather than a bare prefix, so a public
  // entry like `/embed` exempts `/embed` and `/embed/...` but NOT sibling
  // routes such as `/embed-admin` — a bare startsWith would let those bypass
  // authentication.
  if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(`${p}/`))) {
    return NextResponse.next();
  }

  // If no token, redirect to login
  if (!token) {
    const loginUrl = new URL('/auth/login', request.url);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

// Configure which routes the middleware runs on
export const config = {
  matcher: [
    /*
     * Match all request paths except:
     * - api routes
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - public static assets (anything with a file extension, e.g. /dograh-logo.png)
     */
    '/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf)).*)',
  ],
};
