import { useEffect, useState, type FormEvent } from "react";
import { AlertCircle, Loader2, LogIn, ShieldCheck } from "lucide-react";
import { api, errorMessage } from "../api";
import type { AuthState } from "../types";
import { LogoMark } from "./Brand";

interface LoginScreenProps {
  sso: AuthState["sso"] | null;
  onAuthenticated: (state: AuthState) => void;
}

export function LoginScreen({ sso, onAuthenticated }: LoginScreenProps) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(() => {
    try {
      return new URLSearchParams(window.location.search).get("sso_error");
    } catch {
      return null;
    }
  });

  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.has("sso_error")) {
        url.searchParams.delete("sso_error");
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
      }
    } catch {
      // Ignore URL cleanup failures.
    }
  }, []);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const state = await api.login(email.trim(), password);
      onAuthenticated(state);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const provider = sso?.provider || "Authentik";

  return (
    <div className="boot-screen">
      <div className="boot-card login-card">
        <LogoMark size={54} />
        <span className="eyebrow eyebrow--accent">Protected voice studio</span>
        <h1>{sso?.enabled ? `Sign in to ${provider}` : "Sign in to Echo"}</h1>
        <p className="boot-text">
          {sso?.enabled
            ? `Use your ${provider} account to continue.`
            : "Sign in with your Echo account."}
        </p>

        {sso?.enabled && sso.login_url && (
          <a className="btn btn--accent btn--wide login-sso" href={sso.login_url}>
            <ShieldCheck size={16} aria-hidden="true" />
            Sign in with {provider}
          </a>
        )}

        {sso?.enabled && sso.login_url && (
          <div className="login-divider">
            <span>or use an Echo password</span>
          </div>
        )}

        <form className="login-form" onSubmit={(event) => void handleSubmit(event)}>
          <label className="field">
            <span className="field__label">Email</span>
            <input
              type="email"
              value={email}
              autoComplete="username"
              placeholder="you@innotel.us"
              onChange={(event) => {
                setEmail(event.target.value);
                setError(null);
              }}
              disabled={busy}
              autoFocus
            />
          </label>
          <label className="field">
            <span className="field__label">Password</span>
            <input
              type="password"
              value={password}
              autoComplete="current-password"
              placeholder="Your password"
              onChange={(event) => {
                setPassword(event.target.value);
                setError(null);
              }}
              disabled={busy}
            />
          </label>

          {error && (
            <div className="inline-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <button
            type="submit"
            className={sso?.enabled ? "btn btn--dark btn--wide" : "btn btn--accent btn--wide"}
            disabled={busy}
          >
            {busy ? <Loader2 size={16} className="spin" aria-hidden="true" /> : <LogIn size={16} aria-hidden="true" />}
            {busy ? "Signing in…" : "Sign in with password"}
          </button>
        </form>

        {sso?.enabled && sso.login_url && (
          <p className="boot-note">
            {provider} manages this sign-in. Echo never sees your {provider} password. Use the Echo password
            only for the local owner account.
          </p>
        )}
      </div>
    </div>
  );
}
