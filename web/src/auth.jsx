import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { api } from './api.js';
import { nativeSso } from './native.js';

const AuthContext = createContext(null);

export const useAuth = () => useContext(AuthContext);

/**
 * Session state, in three flavors rather than two:
 *
 *   ready  a session that can use the console
 *   unpaid a real session whose subscription is not in force — it can see the
 *          plans and buy one, and nothing else
 *   anon   no session
 *
 * Collapsing `unpaid` into `anon` would show a customer the login form while
 * their cookie is perfectly valid, which is how a paying customer concludes the
 * platform is broken.
 *
 * Alongside the flavor travels `onboarding`: whether the account has finished
 * the first-login steps, and which one it stopped at. It comes from the same
 * answer as the session, because a screen full of panels that the API then
 * refuses is not what "required" is supposed to look like.
 */
export function AuthProvider({ children }) {
  const [state, setState] = useState({ status: 'loading', user: null, reason: '', onboarding: null, portal: null });

  const probe = useCallback(async () => {
    try {
      const data = await api.get('/auth/me');
      setState({ status: 'ready', user: data.user, onboarding: data.onboarding, reason: '', portal: null });
      return 'ready';
    } catch (err) {
      if (err.status === 402) {
        try {
          const portal = await api.get('/portal/status');
          setState({
            status: 'unpaid',
            user: portal.user,
            reason: err.message,
            portal,
            onboarding: portal.onboarding || null,
          });
          return 'unpaid';
        } catch {
          /* fall through to anon */
        }
      }
      setState({ status: 'anon', user: null, reason: '', onboarding: null, portal: null });
      return 'anon';
    }
  }, []);

  useEffect(() => {
    probe();
  }, [probe]);

  const login = useCallback(
    async (email, password) => {
      const data = await api.post('/auth/login', { email, password });
      setState({ status: 'ready', user: data.user, onboarding: null, reason: '', portal: null });
      // A session that exists is not the same as a session that may use the
      // console: the paid gate and the first-login steps both answer that, and
      // only the server knows. Ask it before deciding which screen to show.
      await probe();
      return data.user;
    },
    [probe]
  );

  /**
   * Sign in through Authentik from inside the app. The sheet (ScifSso) has no
   * idea what the platform is: it opens the authorize URL and hands the callback
   * back. The code is worth nothing until the server exchanges it, which is why
   * the session is minted there and not here.
   */
  const loginWithSso = useCallback(async () => {
    const sso = nativeSso();
    if (!sso) throw Object.assign(new Error('This build has no native sign-in.'), { status: 0 });
    const start = await api.post('/auth/sso/start', {});
    let callback = '';
    try {
      const result = await sso.signIn({ url: start.authorizeUrl, callbackScheme: start.redirectUri.split(':')[0] });
      callback = String(result?.url || '');
    } catch (err) {
      throw Object.assign(new Error(err?.message || 'Sign-in did not complete.'), { status: 0 });
    }
    let code = '';
    let state = '';
    let refusal = '';
    try {
      const returned = new URL(callback);
      code = returned.searchParams.get('code') || '';
      state = returned.searchParams.get('state') || '';
      refusal = returned.searchParams.get('error_description') || returned.searchParams.get('error') || '';
    } catch {
      /* a callback that is not a URL is handled by the refusal below */
    }
    if (!code) throw Object.assign(new Error(refusal || 'Cerulean did not return a code.'), { status: 0 });
    const data = await api.post('/auth/sso/finish', { code, state });
    setState({ status: 'ready', user: data.user, onboarding: null, reason: '', portal: null });
    await probe();
    return data.user;
  }, [probe]);

  /**
   * Sign out, as a page.
   *
   * The browser cannot clear the edge's sessions from here: they are cookies on
   * hosts this app does not own. Doing it with a fetch() and then a redirect
   * also lost a race with this console's own render — the sign-in page appeared
   * the moment the session was dropped and bounced the browser through
   * Authentik, which still knew the person, so the click ended back in the
   * console. One document navigation removes both problems: the server drops
   * this session and answers with the walk through every gate, which ends at
   * Authentik's invalidation flow and its landing page, telno.services.
   *
   * The app is the exception. Its WebView loads from capacitor://localhost, has
   * no edge in front of it, and must not be navigated off the bundled build.
   */
  const logout = useCallback(async () => {
    if (!nativeSso()) {
      window.location.assign('/api/auth/signout');
      return;
    }
    try {
      await api.post('/auth/logout', {});
    } finally {
      setState({ status: 'anon', user: null, reason: '', onboarding: null, portal: null });
    }
  }, []);

  const value = useMemo(
    () => ({
      ...state,
      login,
      loginWithSso,
      logout,
      refresh: probe,
      setUser: (user) => setState((current) => ({ ...current, status: 'ready', user, reason: '' })),
    }),
    [state, login, loginWithSso, logout, probe]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
