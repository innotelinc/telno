import { useEffect, useState } from 'react';
import { useAuth } from '../auth.jsx';
import { BrandMark, useBrand } from '../brand.jsx';
import { navigate } from '../router.jsx';
import { Button, Icon, Input } from '../ui.jsx';
import { productName } from '../product.js';
import { nativeSso } from '../native.js';

// Hosts whose door is the edge's sign-in, and the one that is simply the
// customer's own front door.
const SSO_HOSTS = ['my.telno.services', 'one.telno.services', 'estate.telno.services'];

const POINTS = [
  ['shield', 'One identity'],
  ['numbers', 'Every number'],
  ['globe', 'You are in the registry'],
];

export default function Login() {
  const { login, loginWithSso } = useAuth();
  const brand = useBrand();
  const product = productName();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  // Inside the app there is no edge to bounce through: the WebView loads from
  // capacitor://localhost, so the Authentik sheet has to be the native one.
  const sso = nativeSso();
  const [ssoError, setSsoError] = useState('');
  const [ssoBusy, setSsoBusy] = useState(false);

  const submit = async (event) => {
    event.preventDefault();
    // Read the form itself, not React state. A password manager, or the
    // browser's own autofill, fills the fields without firing the input events
    // a controlled input listens for; the state would still be empty, and the
    // next render would blank the filled fields and post an empty login. The
    // form is the source of truth for what is on screen.
    const form = event.currentTarget;
    const email = String(form.elements.email?.value || '').trim();
    const password = String(form.elements.password?.value || '');
    setError('');
    setBusy(true);
    try {
      await login(email, password);
      navigate('/');
    } catch (err) {
      // A suspended account gets the real reason and the amount, not the
      // "wrong password" message that would send someone round in circles.
      if (err.status === 402) setError(err.message);
      else setError(err.status === 0 ? err.message : 'Email or password is incorrect.');
    } finally {
      setBusy(false);
    }
  };

  // The hosts behind the edge have no password form: the browser is handed to
  // Authentik and comes back signed in, and a second visit within a few seconds
  // means this identity has no account here, so say that instead of bouncing
  // forever. The public front door is not gated that way — telno.services keeps
  // the form below and signs in against this platform's own accounts.
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  const edgeSignIn = SSO_HOSTS.includes(host);
  // Empty means "nothing to say"; a sentence means "stop and tell them this".
  const [unprovisioned, setUnprovisioned] = useState('');

  useEffect(() => {
    if (!edgeSignIn) return;
    let cancelled = false;
    const decide = async () => {
      // Ask the platform who it sees. Landing back on this page twice only
      // means "no account" when the server agrees: the edge can bounce a
      // signed-in browser here, and telling somebody their account is missing
      // when it is not sends them to an administrator for nothing.
      let status = 0;
      let reason = '';
      try {
        const answer = await fetch('/api/auth/me', {
          credentials: 'include',
          headers: { accept: 'application/json' },
        });
        if (answer.ok) {
          if (!cancelled) navigate('/');
          return;
        }
        status = answer.status;
        // The server's own sentence names the address or the group, which is what
        // makes "ask an administrator" actionable instead of a wild goose chase.
        // Errors arrive as { error: { code, message } }, so reading `body.error`
        // as a string printed "[object Object]" where the reason should be.
        const body = await answer.json().catch(() => null);
        reason = String(body?.error?.message || body?.message || '').trim();
      } catch {
        /* the platform did not answer: fall through to the edge's sign-in */
      }
      if (cancelled) return;
      let last = 0;
      try {
        last = Number(window.sessionStorage.getItem('telno-sso-bounce') || 0);
        window.sessionStorage.setItem('telno-sso-bounce', String(Date.now()));
      } catch {
        /* storage blocked: redirect once, no record needed */
      }
      if (Date.now() - last < 20000) {
        // Only a 403 is the platform saying this identity has no account here.
        // A 401 is the platform failing to see a session the edge accepted, and
        // telling that person to find an administrator sends them to the wrong
        // place: it is a second sign-in, not a new account, that fixes it. A 402
        // is an account that exists and is not paid for, which is a billing fix
        // rather than an administrator adding a row.
        setUnprovisioned(
          status === 403
            ? reason || 'You are signed in, but this account has no Telno account yet. Ask an administrator to add it.'
            : status === 402
              ? reason || 'This account is suspended for non-payment. Settling the balance restores access automatically.'
              : 'Your sign-in was accepted, but this console could not confirm it. Try again — if it keeps happening, tell an administrator.'
        );
        return;
      }
      window.location.replace(`/oauth2/start?rd=${encodeURIComponent('/')}`);
    };
    decide();
    return () => {
      cancelled = true;
    };
  }, [edgeSignIn]);

  if (unprovisioned) {
    return (
      <div className="auth-shell" style={{ placeItems: 'center', gap: 12 }}>
        <p className="tiny dim" style={{ maxWidth: 420, textAlign: 'center', margin: 0 }}>
          {unprovisioned}
        </p>
        <Button
          variant="secondary"
          onClick={() => window.location.replace(`/oauth2/start?rd=${encodeURIComponent('/')}`)}
        >
          Sign in again
        </Button>
      </div>
    );
  }

  if (edgeSignIn) {
    return (
      <div className="auth-shell" style={{ placeItems: 'center' }}>
        <p className="tiny dim">Signing you in…</p>
      </div>
    );
  }

  // Both doors in the app: the Cerulean sheet, and the platform account the
  // line was created with. Hiding the second one is how a phone that cannot
  // finish the Authentik round trip had no way in at all.
  const signInWithCerulean = async () => {
    setSsoError('');
    setSsoBusy(true);
    try {
      await loginWithSso();
      navigate('/');
    } catch (err) {
      setSsoError(err?.message || 'Sign-in did not complete.');
    } finally {
      setSsoBusy(false);
    }
  };

  return (
    <div className="auth-shell">
      <aside className="auth-art">
        <div className="row" style={{ gap: 10 }}>
          <span className="brand-mark" aria-hidden="true">
            <Icon name="phone" size={15} />
          </span>
          <BrandMark brand={brand} size={24} />
        </div>

        <div>
          <h1>{product ? product.name : 'Telephony, numbers and directory in one place.'}</h1>
          {product ? (
            <p className="tiny dim" style={{ marginTop: 4 }}>
              {product.tagline} · one sign-in
            </p>
          ) : null}
          <div className="auth-points">
            {POINTS.map(([icon, text]) => (
              <div key={text}>
                <Icon name={icon} size={16} />
                <span>{text}</span>
              </div>
            ))}
          </div>
        </div>

        <p className="tiny dim">
          Copyright © {new Date().getFullYear()} {brand.vendor}. All rights reserved.
        </p>
      </aside>

      <div className="auth-form-wrap">
        <form className="auth-form" onSubmit={submit} noValidate>
          <div>
            <h2>{product?.host === 'my.telno.services' ? 'Sign in to My Telno' : 'Sign in to Telno'}</h2>
          </div>

          {sso ? (
            <>
              <Button variant="primary" loading={ssoBusy} onClick={signInWithCerulean}>
                Sign in with Cerulean
              </Button>
              {ssoError ? (
                <p className="tiny" style={{ color: 'var(--danger, #f66)', margin: 0 }}>
                  {ssoError}
                </p>
              ) : null}
              <p className="tiny dim" style={{ margin: 0 }}>
                Or use the platform account this line was created with.
              </p>
            </>
          ) : null}

          {/* Uncontrolled on purpose: see submit() above. defaultValue keeps
              the field whatever the browser or a password manager put there. */}
          <Input
            label="Email"
            name="email"
            type="email"
            autoComplete="username"
            inputMode="email"
            required
            defaultValue=""
            placeholder="you@example.com"
          />
          <Input
            label="Password"
            name="password"
            type="password"
            autoComplete="current-password"
            required
            defaultValue=""
            placeholder="••••••••••"
            error={error || undefined}
          />

          <Button type="submit" variant="primary" loading={busy} style={{ marginTop: 4 }}>
            Sign in
          </Button>

        </form>
      </div>
    </div>
  );
}
