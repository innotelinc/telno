import { useState } from 'react';
import { useAuth } from '../auth.jsx';
import { BrandMark, useBrand } from '../brand.jsx';
import { navigate } from '../router.jsx';
import { Button, Icon, Input } from '../ui.jsx';
import { nativeSso } from '../native.js';

const POINTS = [
  ['shield', 'One identity across PBX, numbers and directory'],
  ['numbers', 'Every number normalized to E.164 and de-duplicated'],
  ['globe', 'Six public hostnames served by the same registry'],
];

export default function Login() {
  const { login, loginWithSso } = useAuth();
  const brand = useBrand();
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
          <h1>Telephony, numbers and directory in one place.</h1>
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
          {brand.vendor}: switch, control API and the worldwide phonebook registry in one database and one
          container.
        </p>
      </aside>

      <div className="auth-form-wrap">
        <form className="auth-form" onSubmit={submit} noValidate>
          <div>
            <h2>Sign in</h2>
            <p className="tiny dim" style={{ marginTop: 2 }}>
              Operator access to the control plane.
            </p>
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

          <p className="tiny dim" style={{ marginTop: 6 }}>
            First boot creates an owner account — its password is written to the data volume, or set with
            <span className="mono"> ADMIN_PASSWORD</span>. Change it under <span className="mono">Account</span>
            once you are in.
          </p>
        </form>
      </div>
    </div>
  );
}
