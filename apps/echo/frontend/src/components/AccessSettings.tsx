import { useCallback, useEffect, useState, type FormEvent } from "react";
import {
  AlertCircle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Lock,
  Plus,
  Trash2,
  UserCheck,
  Users,
  UserX,
} from "lucide-react";
import { api, errorMessage } from "../api";
import { cls, formatDate } from "../lib/format";
import type { ApiKeyRecord, AuthUser, ProviderInfo } from "../types";

interface AccessSettingsProps {
  canManage: boolean;
  canManageUsers: boolean;
  canChangePassword: boolean;
  authMethod: string | null;
  currentUserId: string | null;
}

interface ProviderDraft {
  api_key: string;
  base_url: string;
}

interface ProviderMessage {
  tone: "ok" | "error";
  text: string;
}

export function AccessSettings({
  canManage,
  canManageUsers,
  canChangePassword,
  authMethod,
  currentUserId,
}: AccessSettingsProps) {
  const [providers, setProviders] = useState<ProviderInfo[]>([]);
  const [keys, setKeys] = useState<ApiKeyRecord[]>([]);
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [keyName, setKeyName] = useState("");
  const [keyBusy, setKeyBusy] = useState(false);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ProviderDraft>>({});
  const [providerBusy, setProviderBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, ProviderMessage>>({});
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [passwordBusy, setPasswordBusy] = useState(false);
  const [passwordMessage, setPasswordMessage] = useState<ProviderMessage | null>(null);
  const [userBusy, setUserBusy] = useState<string | null>(null);
  const [userMessage, setUserMessage] = useState<ProviderMessage | null>(null);

  const load = useCallback(async () => {
    if (!canManage) return;
    setLoading(true);
    setError(null);
    try {
      const [providerResult, keyResult, userResult] = await Promise.all([
        api.providers(),
        api.apiKeys(),
        canManageUsers ? api.adminUsers() : Promise.resolve(null),
      ]);
      setProviders(providerResult.items);
      setKeys(keyResult.items);
      if (userResult) setUsers(userResult.items.filter((item): item is AuthUser => item !== null));
      setDrafts((previous) => {
        const next: Record<string, ProviderDraft> = {};
        for (const provider of providerResult.items) {
          next[provider.id] = previous[provider.id] ?? { api_key: "", base_url: provider.base_url };
        }
        return next;
      });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [canManage, canManageUsers]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyText = async (text: string, tag: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(tag);
      window.setTimeout(() => setCopied((current) => (current === tag ? null : current)), 1800);
    } catch {
      // Leave manual copying; the value stays visible.
    }
  };

  const createKey = async () => {
    if (keyBusy) return;
    setKeyBusy(true);
    setError(null);
    try {
      const result = await api.createApiKey(keyName.trim() || "API key");
      setCreatedKey(result.key);
      setKeyName("");
      setKeys((previous) => [result.api_key, ...previous]);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setKeyBusy(false);
    }
  };

  const deleteKey = async (keyId: string) => {
    setError(null);
    try {
      await api.deleteApiKey(keyId);
      setKeys((previous) => previous.filter((item) => item.id !== keyId));
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const submitPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (passwordBusy) return;
    setPasswordMessage(null);
    if (newPassword.length < 12) {
      setPasswordMessage({ tone: "error", text: "Use at least 12 characters for the new password." });
      return;
    }
    if (newPassword !== confirmPassword) {
      setPasswordMessage({ tone: "error", text: "The new passwords do not match." });
      return;
    }
    setPasswordBusy(true);
    try {
      await api.changePassword(currentPassword, newPassword);
      setCurrentPassword("");
      setNewPassword("");
      setConfirmPassword("");
      setPasswordMessage({
        tone: "ok",
        text: "Password changed. Your other sessions were signed out.",
      });
    } catch (err) {
      setPasswordMessage({ tone: "error", text: errorMessage(err) });
    } finally {
      setPasswordBusy(false);
    }
  };

  const toggleUser = async (user: AuthUser) => {
    if (userBusy) return;
    setUserBusy(user.id);
    setUserMessage(null);
    const nextDisabled = !user.disabled;
    try {
      const result = await api.updateUser(user.id, nextDisabled);
      setUsers((previous) =>
        previous.map((item) => (item.id === user.id ? (result.user ?? { ...item, disabled: nextDisabled }) : item)),
      );
      setUserMessage({
        tone: "ok",
        text: `${user.email} is now ${nextDisabled ? "disabled" : "active"}.`,
      });
    } catch (err) {
      setUserMessage({ tone: "error", text: errorMessage(err) });
    } finally {
      setUserBusy(null);
    }
  };

  const patchDraft = (providerId: string, patch: Partial<ProviderDraft>) => {
    setDrafts((previous) => {
      const base = previous[providerId] ?? { api_key: "", base_url: "" };
      return { ...previous, [providerId]: { ...base, ...patch } };
    });
  };

  const saveProvider = async (providerId: string) => {
    const draft = drafts[providerId];
    if (!draft) return;
    setProviderBusy(providerId);
    setError(null);
    setMessages((previous) => ({ ...previous, [providerId]: undefined as unknown as ProviderMessage }));
    try {
      const payload: { api_key?: string; base_url?: string } = { base_url: draft.base_url.trim() };
      if (draft.api_key.trim()) payload.api_key = draft.api_key.trim();
      const result = await api.saveProvider(providerId, payload);
      setProviders((previous) => previous.map((item) => (item.id === providerId ? result.provider : item)));
      setDrafts((previous) => ({
        ...previous,
        [providerId]: { api_key: "", base_url: result.provider.base_url },
      }));
      setMessages((previous) => ({ ...previous, [providerId]: { tone: "ok", text: "Saved." } }));
    } catch (err) {
      setMessages((previous) => ({
        ...previous,
        [providerId]: { tone: "error", text: errorMessage(err) },
      }));
    } finally {
      setProviderBusy(null);
    }
  };

  const testProvider = async (providerId: string) => {
    setProviderBusy(providerId);
    setMessages((previous) => ({ ...previous, [providerId]: undefined as unknown as ProviderMessage }));
    try {
      const result = await api.testProvider(providerId);
      setMessages((previous) => ({
        ...previous,
        [providerId]: { tone: result.ok ? "ok" : "error", text: result.message },
      }));
    } catch (err) {
      setMessages((previous) => ({
        ...previous,
        [providerId]: { tone: "error", text: errorMessage(err) },
      }));
    } finally {
      setProviderBusy(null);
    }
  };

  const removeStoredKey = async (providerId: string) => {
    setProviderBusy(providerId);
    try {
      const result = await api.deleteProvider(providerId);
      setProviders((previous) => previous.map((item) => (item.id === providerId ? result.provider : item)));
      setDrafts((previous) => ({
        ...previous,
        [providerId]: { api_key: "", base_url: result.provider.base_url },
      }));
      setMessages((previous) => ({
        ...previous,
        [providerId]: { tone: "ok", text: "Stored key removed." },
      }));
    } catch (err) {
      setMessages((previous) => ({
        ...previous,
        [providerId]: { tone: "error", text: errorMessage(err) },
      }));
    } finally {
      setProviderBusy(null);
    }
  };

  return (
    <section className="card system-card access-card" aria-labelledby="access-title">
      <div className="rail-head">
        <h2 id="access-title" className="card-kicker">
          Access &amp; API keys
        </h2>
        <span className="rail-note">{authMethod === "session" ? "Password session" : "API key session"}</span>
      </div>

      {!canManage ? (
        <p className="system-note">
          Sign in with your password to create API keys or change provider keys. An API key can use the studio and
          import voices, but it cannot change these settings.
        </p>
      ) : (
        <>
          {error && (
            <div className="inline-error" role="alert">
              <AlertCircle size={16} aria-hidden="true" />
              <span>{error}</span>
            </div>
          )}

          <div className="access-block">
            <div className="access-block__head">
              <div>
                <strong>Account password</strong>
                <p className="field-note">
                  Change your Echo password. Changing it signs out your other browsers and devices.
                </p>
              </div>
            </div>
            {canChangePassword ? (
              <form className="password-form" onSubmit={(event) => void submitPassword(event)}>
                <label className="field field--compact">
                  <span className="field__label">Current password</span>
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={currentPassword}
                    onChange={(event) => setCurrentPassword(event.target.value)}
                    required
                    disabled={passwordBusy}
                  />
                </label>
                <label className="field field--compact">
                  <span className="field__label">New password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={newPassword}
                    onChange={(event) => setNewPassword(event.target.value)}
                    minLength={12}
                    maxLength={300}
                    placeholder="At least 12 characters"
                    required
                    disabled={passwordBusy}
                  />
                </label>
                <label className="field field--compact">
                  <span className="field__label">Confirm new password</span>
                  <input
                    type="password"
                    autoComplete="new-password"
                    value={confirmPassword}
                    onChange={(event) => setConfirmPassword(event.target.value)}
                    minLength={12}
                    maxLength={300}
                    required
                    disabled={passwordBusy}
                  />
                </label>
                <div className="password-form__actions">
                  <button type="submit" className="btn btn--outline btn--small" disabled={passwordBusy}>
                    {passwordBusy ? (
                      <Loader2 size={14} className="spin" aria-hidden="true" />
                    ) : (
                      <Lock size={14} aria-hidden="true" />
                    )}
                    Change password
                  </button>
                  {passwordMessage && (
                    <p className={cls("provider-message", passwordMessage.tone === "error" && "is-error")} role="status">
                      {passwordMessage.text}
                    </p>
                  )}
                </div>
              </form>
            ) : (
              <p className="system-note">This account signs in with single sign-on. Change its password in Authentik.</p>
            )}
          </div>

          {canManageUsers && (
            <div className="access-block">
              <div className="access-block__head">
                <div>
                  <strong>Echo users</strong>
                  <p className="field-note">
                    Disable an account to block its sign-in, sessions, and API keys. You can enable it again later.
                  </p>
                </div>
              </div>

              {users.length === 0 ? (
                <p className="system-note">No user accounts yet.</p>
              ) : (
                <ul className="api-key-list">
                  {users.map((user) => {
                    const busy = userBusy === user.id;
                    const isSelf = user.id === currentUserId;
                    return (
                      <li key={user.id}>
                        <span className="api-key-list__icon" aria-hidden="true">
                          <Users size={15} />
                        </span>
                        <div className="api-key-list__main">
                          <strong>
                            {user.name || user.email}
                            {isSelf && <em className="user-you">you</em>}
                          </strong>
                          <span>
                            {user.email} · {user.role === "owner" ? "Owner" : "Member"} ·{" "}
                            {user.auth_source === "authentik" ? "Single sign-on" : "Password"} ·{" "}
                            {user.last_login_at ? `last sign-in ${formatDate(user.last_login_at)}` : "not signed in yet"}
                          </span>
                        </div>
                        <span className={cls("state-pill", user.disabled ? "state-pill--error" : "state-pill--ok")}>
                          {user.disabled ? "Disabled" : "Active"}
                        </span>
                        <button
                          type="button"
                          className="btn btn--ghost btn--small"
                          onClick={() => void toggleUser(user)}
                          disabled={busy || isSelf}
                          title={isSelf ? "You cannot disable your own account" : undefined}
                        >
                          {busy ? (
                            <Loader2 size={14} className="spin" aria-hidden="true" />
                          ) : user.disabled ? (
                            <UserCheck size={14} aria-hidden="true" />
                          ) : (
                            <UserX size={14} aria-hidden="true" />
                          )}
                          {user.disabled ? "Enable" : "Disable"}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              {userMessage && (
                <p className={cls("provider-message", userMessage.tone === "error" && "is-error")} role="status">
                  {userMessage.text}
                </p>
              )}
            </div>
          )}

          <div className="access-block">
            <div className="access-block__head">
              <div>
                <strong>Echo API keys</strong>
                <p className="field-note">
                  Send a key as <code>Authorization: Bearer &lt;key&gt;</code> or <code>X-API-Key: &lt;key&gt;</code>.
                  Use this in Telno with <code>ECHO_API_KEY</code>.
                </p>
              </div>
              <button type="button" className="btn btn--ghost btn--small" onClick={() => void load()} disabled={loading}>
                {loading ? <Loader2 size={14} className="spin" aria-hidden="true" /> : null}
                Reload
              </button>
            </div>

            <div className="access-key-form">
              <input
                type="text"
                value={keyName}
                maxLength={80}
                placeholder="Key name, for example Telno"
                onChange={(event) => setKeyName(event.target.value)}
                disabled={keyBusy}
              />
              <button type="button" className="btn btn--outline btn--small" onClick={() => void createKey()} disabled={keyBusy}>
                {keyBusy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : <Plus size={14} aria-hidden="true" />}
                Create API key
              </button>
            </div>

            {createdKey && (
              <div className="api-key-reveal" role="status">
                <div>
                  <strong>Copy this key now. Echo shows it only once.</strong>
                  <code>{createdKey}</code>
                </div>
                <button type="button" className="btn btn--tiny btn--outline" onClick={() => void copyText(createdKey, "new-key")}>
                  {copied === "new-key" ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                  {copied === "new-key" ? "Copied" : "Copy"}
                </button>
              </div>
            )}

            {keys.length === 0 ? (
              <p className="system-note">No API keys yet.</p>
            ) : (
              <ul className="api-key-list">
                {keys.map((key) => (
                  <li key={key.id}>
                    <span className="api-key-list__icon" aria-hidden="true">
                      <KeyRound size={15} />
                    </span>
                    <div className="api-key-list__main">
                      <strong>{key.name}</strong>
                      <span>
                        {key.prefix}… · created {formatDate(key.created_at)}
                        {key.last_used_at ? ` · last used ${formatDate(key.last_used_at)}` : " · not used yet"}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="icon-btn icon-btn--soft"
                      onClick={() => void deleteKey(key.id)}
                      aria-label={`Delete API key ${key.name}`}
                      title="Delete API key"
                    >
                      <Trash2 size={15} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="access-block">
            <div className="access-block__head">
              <div>
                <strong>Provider API keys</strong>
                <p className="field-note">
                  Keys are encrypted with AES-256-GCM in the Echo database. <code>NVIDIA_API_KEY</code>, <code>DEEPGRAM_API_KEY</code> and{" "}
                  <code>OMNIROUTE_API_KEY</code> environment variables still work as fallbacks.
                </p>
              </div>
            </div>

            <div className="provider-list">
              {providers.map((provider) => {
                const draft = drafts[provider.id] ?? { api_key: "", base_url: provider.base_url };
                const message = messages[provider.id];
                const busy = providerBusy === provider.id;
                return (
                  <div className="provider-row" key={provider.id}>
                    <div className="provider-row__head">
                      <div>
                        <strong>{provider.label}</strong>
                        <span className="provider-row__slug">{provider.id}</span>
                      </div>
                      <span className={cls("state-pill", provider.configured ? "state-pill--ok" : "state-pill--busy")}>
                        {provider.configured
                          ? provider.source === "vault"
                            ? `Saved key ${provider.hint}`
                            : `From environment ${provider.hint}`
                          : "No API key"}
                      </span>
                    </div>
                    <div className="provider-grid">
                      <label className="field field--compact">
                        <span className="field__label">API key</span>
                        <input
                          type="password"
                          autoComplete="off"
                          value={draft.api_key}
                          placeholder={provider.configured ? "Enter a new key to replace it" : "Paste the API key"}
                          onChange={(event) => {
                            patchDraft(provider.id, { api_key: event.target.value });
                            setMessages((previous) => ({ ...previous, [provider.id]: undefined as unknown as ProviderMessage }));
                          }}
                          disabled={busy}
                        />
                      </label>
                      <label className="field field--compact">
                        <span className="field__label">Base URL</span>
                        <input
                          type="url"
                          value={draft.base_url}
                          placeholder={provider.default_base_url}
                          onChange={(event) => patchDraft(provider.id, { base_url: event.target.value })}
                          disabled={busy}
                        />
                      </label>
                    </div>
                    <div className="provider-actions">
                      <button type="button" className="btn btn--outline btn--small" onClick={() => void saveProvider(provider.id)} disabled={busy}>
                        {busy ? <Loader2 size={14} className="spin" aria-hidden="true" /> : null}
                        Save
                      </button>
                      <button
                        type="button"
                        className="btn btn--ghost btn--small"
                        onClick={() => void testProvider(provider.id)}
                        disabled={busy || !provider.configured}
                        title={!provider.configured ? "Save an API key first" : "Test the saved key"}
                      >
                        Test connection
                      </button>
                      {provider.source === "vault" && (
                        <button
                          type="button"
                          className="btn btn--ghost btn--small"
                          onClick={() => void removeStoredKey(provider.id)}
                          disabled={busy}
                        >
                          Remove stored key
                        </button>
                      )}
                    </div>
                    {message && (
                      <p className={cls("provider-message", message.tone === "error" && "is-error")} role="status">
                        {message.text}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
