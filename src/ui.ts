import { addContact, adminEvents, adminUsers, changePassword, contacts, createUser, deleteUser, history, login, logout, me, register, resetUserPassword, sendMessage, setAdmin, type Account, type Contact, type Message } from './api';
import { createIdentity, decryptEnvelope, encryptForBoth, fingerprint, rewrapIdentity, unlockIdentity, type Identity } from './crypto';
import { dictate } from './security';

const icon = '<svg viewBox="0 0 24 24"><path d="M12 3 20 6v5c0 5-3.4 8.4-8 10-4.6-1.6-8-5-8-10V6l8-3Z"/><path d="m8.5 12 2.2 2.2 4.8-5"/></svg>';
const sendIcon = '<svg viewBox="0 0 24 24"><path d="m22 2-7 20-4-9-9-4 20-7ZM22 2 11 13"/></svg>';

export function initializeApp(root: HTMLElement): void {
  root.innerHTML = `
    <main class="auth-page" id="auth-page"><form class="auth-card" id="auth-form"><div class="brand"><img src="/scif-mobile-mark.svg" alt=""><b>SCIF <small>MOBILE</small></b></div><span class="eyebrow">PRIVATE DIRECT MESSAGING</span><h1 id="auth-title">Sign in</h1><p class="muted">Messages are encrypted on your device before they reach the service. Your account passphrase cannot be reset by SCIF.</p><label>Username<input id="auth-username" autocomplete="username" minlength="3" maxlength="24" pattern="[A-Za-z0-9_]{3,24}" required placeholder="your_username"></label><label>Account passphrase<input id="auth-password" type="password" autocomplete="current-password" minlength="12" maxlength="1024" required placeholder="At least 12 characters"></label><div class="auth-error" id="auth-error" role="alert"></div><button class="primary-action" id="auth-submit" type="submit">Sign in</button><button class="text-action" id="auth-switch" type="button">Create a new account</button><p class="warning-note">Lost passphrase means lost messages. Keep a secure offline backup; there is no password reset.</p></form></main>
    <main class="app-shell hidden" id="app-shell"><aside class="sidebar"><div class="brand"><img class="brand-logo" src="/scif-mobile-mark.svg" alt=""><b>SCIF <small>MOBILE</small></b></div><div class="profile"><div class="profile-avatar" id="user-initials">?</div><div class="profile-text"><strong id="user-name">Loading</strong><small>Encrypted account</small></div></div><div class="section-label">DIRECT CONTACTS <button class="tiny-action" id="add-contact-open" title="Add contact">＋</button></div><form class="add-contact hidden" id="add-contact-form"><input id="new-contact" placeholder="username" maxlength="24" autocomplete="off"><button type="submit">Add</button></form><div class="contact-list" id="contact-list"></div><div class="sidebar-bottom"><div class="sidebar-security">${icon}<span>Message bodies are<br><b>encrypted on device</b></span></div><button class="settings-button" id="password-open">Change passphrase</button><button class="settings-button hidden" id="admin-open">Admin</button><button class="settings-button" id="logout">Sign out</button></div></aside><section class="main-area"><header class="topbar"><div class="top-heading"><span class="eyebrow">SCIF MOBILE · DIRECT MESSAGE</span><h1 id="conversation-title">Choose a contact</h1></div><div class="top-actions"><span class="connection" id="connection">Checking service…</span></div></header><div class="notice" id="notice">SCIF encrypts message content in your app. Usernames, timing, and message sizes remain visible to the service.</div><div class="verification hidden" id="verification"></div><div class="message-feed" id="message-feed"><div class="empty-state"><div>${icon}</div><h2>No demo messages</h2><p>Add a SCIF username and open that conversation. New accounts can only message other registered accounts.</p></div></div><form class="composer" id="composer"><div class="composer-meta"><span id="composer-peer">Select a contact to message</span><button type="button" id="dictate">Voice dictation</button><span>Encrypted before send</span></div><textarea id="message-input" maxlength="4000" rows="2" placeholder="Write a message…" disabled></textarea><div class="composer-bottom"><small>Never send emergency or classified information. This service has not had an independent security audit.</small><button class="send-btn" type="submit" disabled id="send-button">${sendIcon}<span>Send</span></button></div></form><footer class="app-footer"><span>${icon} SCIF MOBILE</span><span>CALLS, SMS/MMS, EMAIL, BLUETOOTH AND PUSH CALLING ARE NOT IMPLEMENTED</span></footer></section></main><div class="toast" id="toast" role="status"></div>
  `;
  let mode: 'login' | 'register' = 'login';
  let account: Account | null = null;
  let identity: Identity | null = null;
  let selected: Contact | null = null;
  let pollTimer = 0;
  const $ = <T extends HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const adminPanel = document.createElement('div');
  adminPanel.className = 'admin-overlay hidden';
  adminPanel.id = 'admin-panel';
  adminPanel.innerHTML = '<div class="admin-card"><header><h2>Accounts</h2><button type="button" class="tiny-action" id="admin-close">Close</button></header><p class="admin-note">Administrators can create accounts, issue temporary passphrases, grant admin access and delete accounts. Message contents stay encrypted; nobody can read them from here.</p><form class="admin-create" id="admin-create-form"><input id="admin-create-name" placeholder="new_username" minlength="3" maxlength="24" pattern="[a-z0-9_]{3,24}" autocomplete="off" required><input id="admin-create-pass" type="password" placeholder="Temporary passphrase (12+ characters)" minlength="12" autocomplete="new-password" required><button type="submit" class="tiny-action">Create account</button></form><div class="admin-rows" id="admin-rows"></div><h3 class="admin-subhead">Recent admin activity</h3><div class="admin-events" id="admin-events"></div></div>';
  root.append(adminPanel);
  const passwordPanel = document.createElement('div');
  passwordPanel.className = 'admin-overlay hidden';
  passwordPanel.id = 'password-panel';
  passwordPanel.innerHTML = '<form class="admin-card admin-password" id="password-form"><header><h2>Change passphrase</h2><button type="button" class="tiny-action" id="password-close">Close</button></header><p class="admin-note">Your keys are re-wrapped on this device, so messages you already have stay readable. Any other signed-in session for this account is signed out.</p><label>Current passphrase<input id="password-current" type="password" autocomplete="current-password" required></label><label>New passphrase<input id="password-new" type="password" autocomplete="new-password" minlength="12" required></label><label>Repeat new passphrase<input id="password-confirm" type="password" autocomplete="new-password" minlength="12" required></label><div class="auth-error" id="password-error" role="alert"></div><button class="primary-action" type="submit">Change passphrase</button></form>';
  root.append(passwordPanel);
  const notice = (message: string, bad = false) => {
    const node = $('#toast'); node.textContent = message; node.classList.toggle('bad', bad); node.classList.add('visible');
    window.setTimeout(() => node.classList.remove('visible'), 5000);
  };
  const setAuthError = (message: string) => { $('#auth-error').textContent = message; };
  const describeService = async () => {
    try {
      const response = await fetch((import.meta.env.VITE_API_BASE_URL || 'http://localhost:8080/api/v1').replace(/\/api\/v1\/?$/, '/healthz'));
      $('#connection').textContent = response.ok ? 'SERVICE ONLINE · TLS REQUIRED IN PRODUCTION' : 'SERVICE UNAVAILABLE';
      $('#connection').classList.toggle('online', response.ok);
    } catch { $('#connection').textContent = 'SERVICE UNREACHABLE'; $('#connection').classList.remove('online'); }
  };
  const drawContacts = async () => {
    const items = await contacts();
    const list = $('#contact-list'); list.replaceChildren();
    for (const contact of items) {
      const button = document.createElement('button'); button.className = `contact-row ${selected?.id === contact.id ? 'selected' : ''}`;
      const avatar = document.createElement('span'); avatar.className = 'avatar'; avatar.textContent = contact.username.slice(0, 2).toUpperCase();
      const label = document.createElement('span'); label.className = 'contact-copy';
      const name = document.createElement('strong'); name.textContent = contact.username;
      const sub = document.createElement('small'); sub.textContent = 'SCIF account';
      label.append(name, sub); button.append(avatar, label);
      button.addEventListener('click', () => { void openConversation(contact); }); list.append(button);
    }
  };
  const openConversation = async (contact: Contact) => {
    selected = contact; $('#conversation-title').textContent = `@${contact.username}`; $('#composer-peer').textContent = `Encrypted to @${contact.username}`;
    $('#message-input').removeAttribute('disabled'); $('#send-button').removeAttribute('disabled');
    const peerFingerprint = await fingerprint(contact.publicKey);
    let pins: Record<string, string> = {};
    try { pins = JSON.parse(localStorage.getItem('scif.peer-pins') || '{}') as Record<string, string>; }
    catch { localStorage.removeItem('scif.peer-pins'); }
    const previous = pins[contact.id];
    const verification = $('#verification'); verification.classList.remove('hidden');
    verification.textContent = previous && previous !== peerFingerprint
      ? `WARNING: @${contact.username} key changed. Stop messaging and verify with them out of band. Current fingerprint: ${peerFingerprint}`
      : `Verify @${contact.username} safety fingerprint in person or through a separate trusted channel: ${peerFingerprint}. First-use identity is not verified by the server.`;
    if (!previous) { pins[contact.id] = peerFingerprint; localStorage.setItem('scif.peer-pins', JSON.stringify(pins)); }
    await drawContacts(); await refreshMessages();
    window.clearInterval(pollTimer); pollTimer = window.setInterval(() => { void refreshMessages().catch((e) => notice(e.message, true)); }, 5000);
  };
  const refreshMessages = async () => {
    if (!selected || !account || !identity) return;
    const result = await history(selected.username);
    const feed = $('#message-feed'); feed.replaceChildren();
    if (!result.messages.length) {
      const empty = document.createElement('div'); empty.className = 'empty-state compact'; empty.textContent = `This conversation with @${selected.username} has no messages yet.`; feed.append(empty); return;
    }
    for (const message of result.messages) {
      const fromSelf = message.senderId === account.id;
      const aad = [message.senderId, message.recipientId].sort().join(':');
      let text: string;
      try { text = await decryptEnvelope(message.envelope, identity, aad); }
      catch { text = '[Unable to authenticate/decrypt message. Check the contact key fingerprint.]'; }
      const bubble = document.createElement('article'); bubble.className = `message ${fromSelf ? 'sent' : 'received'}`;
      const meta = document.createElement('div'); meta.className = 'message-meta'; meta.textContent = `${fromSelf ? 'You' : `@${selected.username}`} · ${new Date(message.createdAt).toLocaleString()}`;
      const body = document.createElement('p'); body.textContent = text; bubble.append(meta, body); feed.append(bubble);
    }
    feed.scrollTop = feed.scrollHeight;
  };

  $('#auth-switch').addEventListener('click', () => {
    mode = mode === 'login' ? 'register' : 'login';
    $('#auth-title').textContent = mode === 'login' ? 'Sign in' : 'Create account';
    $('#auth-password').setAttribute('autocomplete', mode === 'login' ? 'current-password' : 'new-password');
    $('#auth-submit').textContent = mode === 'login' ? 'Sign in' : 'Create account';
    $('#auth-switch').textContent = mode === 'login' ? 'Create a new account' : 'I already have an account';
    ($('#auth-password') as HTMLInputElement).minLength = mode === 'register' ? 12 : 1; setAuthError('');
  });

  $('#auth-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const username = ($('#auth-username') as HTMLInputElement).value.trim().toLowerCase();
    const password = ($('#auth-password') as HTMLInputElement).value;
    const submit = $('#auth-submit') as HTMLButtonElement; submit.disabled = true; setAuthError('Working…');
    try {
      let user: Account;
      if (mode === 'register') {
        if (password.length < 12) throw new Error('Choose a passphrase with at least 12 characters.');
        const generated = await createIdentity(password);
        user = await register(username, password, generated.identity.publicKey, generated.wrappedPrivateKey);
        identity = generated.identity;
      } else {
        user = await login(username, password);
        identity = await unlockIdentity(password, user.publicKey, user.wrappedPrivateKey);
      }
      account = user;
      ($('#auth-password') as HTMLInputElement).value = '';
      ($('#auth-password') as HTMLInputElement).minLength = 1;
      $('#auth-page').classList.add('hidden'); $('#app-shell').classList.remove('hidden');
      $('#user-name').textContent = `@${user.username}`; $('#user-initials').textContent = user.username.slice(0, 2).toUpperCase();
      $('#admin-open').classList.toggle('hidden', !user.isAdmin);
      setAuthError(''); await drawContacts(); await describeService();
    } catch (error) { identity = null; setAuthError(error instanceof Error ? error.message : 'Account request failed.'); }
    finally { submit.disabled = false; }
  });
  $('#add-contact-open').addEventListener('click', () => { $('#add-contact-form').classList.toggle('hidden'); ($('#new-contact') as HTMLInputElement).focus(); });
  $('#add-contact-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    try { await addContact(($('#new-contact') as HTMLInputElement).value.trim()); ($('#new-contact') as HTMLInputElement).value = ''; $('#add-contact-form').classList.add('hidden'); await drawContacts(); notice('Contact added. Verify their fingerprint out of band before sharing sensitive information.'); }
    catch (error) { notice(error instanceof Error ? error.message : 'Could not add contact.', true); }
  });
  $('#composer').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!selected || !account || !identity) return;
    const input = $('#message-input') as HTMLTextAreaElement;
    const text = input.value.trim(); if (!text) return;
    const button = $('#send-button') as HTMLButtonElement; button.disabled = true;
    try {
      const aad = [account.id, selected.id].sort().join(':');
      const envelopes = await encryptForBoth(text, identity, selected.publicKey, aad);
      await sendMessage(selected.username, envelopes.envelopeSender, envelopes.envelopeRecipient);
      input.value = ''; await refreshMessages();
    } catch (error) { notice(error instanceof Error ? error.message : 'Message was not sent.', true); }
    finally { button.disabled = false; }
  });
  $('#dictate').addEventListener('click', async () => {
    try { const result = await dictate(); const input = $('#message-input') as HTMLTextAreaElement; input.value = `${input.value}${input.value ? ' ' : ''}${result.transcript}`; }
    catch (error) { notice(error instanceof Error ? error.message : 'Dictation unavailable.', true); }
  });
  const drawAdminEvents = async () => {
    const box = $('#admin-events'); box.replaceChildren();
    const events = await adminEvents();
    if (!events.length) { const empty = document.createElement('small'); empty.textContent = 'No admin actions recorded yet.'; box.append(empty); return; }
    for (const event of events) {
      const line = document.createElement('div'); line.className = 'admin-event';
      const verb = event.action === 'grant' ? 'granted admin to' : event.action === 'revoke' ? 'revoked admin from' : event.action === 'create' ? 'created' : event.action === 'password' ? 'reset the passphrase for' : 'deleted';
      line.textContent = `${new Date(event.createdAt).toLocaleString()} · @${event.actorUsername} ${verb} @${event.targetUsername}`;
      box.append(line);
    }
  };
  const drawAdmin = async () => {
    const rows = $('#admin-rows'); rows.replaceChildren();
    const users = await adminUsers();
    for (const entry of users) {
      const row = document.createElement('div'); row.className = 'admin-row';
      const copy = document.createElement('div'); copy.className = 'admin-copy';
      const name = document.createElement('strong'); name.textContent = `@${entry.username}${entry.isAdmin ? ' · admin' : ''}`;
      const meta = document.createElement('small');
      meta.textContent = `${entry.contacts} contacts · ${entry.messages} messages · joined ${new Date(entry.createdAt).toLocaleDateString()}`;
      copy.append(name, meta);
      const actions = document.createElement('div'); actions.className = 'admin-actions';
      if (entry.username !== account?.username) {
        const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'tiny-action'; reset.textContent = 'Reset passphrase';
        reset.addEventListener('click', async () => {
          const pass = window.prompt(`Temporary passphrase for @${entry.username} (12+ characters). This re-keys the account, so messages already exchanged with them become unreadable.`, '');
          if (pass === null) return;
          try {
            if (pass.length < 12) throw new Error('Use a temporary passphrase of at least 12 characters.');
            const generated = await createIdentity(pass);
            await resetUserPassword(entry.username, pass, generated.identity.publicKey, generated.wrappedPrivateKey);
            notice(`Passphrase for @${entry.username} reset; their other sessions were signed out.`);
          } catch (error) { notice(error instanceof Error ? error.message : 'Could not reset the passphrase.', true); }
        });
        const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'tiny-action';
        toggle.textContent = entry.isAdmin ? 'Revoke admin' : 'Make admin';
        toggle.addEventListener('click', async () => {
          try { await setAdmin(entry.username, !entry.isAdmin); await drawAdmin(); notice(`@${entry.username} ${entry.isAdmin ? 'is no longer' : 'is now'} an administrator.`); }
          catch (error) { notice(error instanceof Error ? error.message : 'Could not update account.', true); }
        });
        const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'tiny-action danger'; remove.textContent = 'Delete';
        remove.addEventListener('click', async () => {
          if (!window.confirm(`Delete @${entry.username}? Their contacts and messages are removed and cannot be recovered.`)) return;
          try { await deleteUser(entry.username); await drawAdmin(); notice(`Deleted @${entry.username}.`); }
          catch (error) { notice(error instanceof Error ? error.message : 'Could not delete account.', true); }
        });
        actions.append(reset, toggle, remove);
      }
      row.append(copy, actions); rows.append(row);
    }
    await drawAdminEvents();
  };
  $('#admin-create-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const name = ($('#admin-create-name') as HTMLInputElement).value.trim().toLowerCase();
    const pass = ($('#admin-create-pass') as HTMLInputElement).value;
    try {
      if (!/^[a-z0-9_]{3,24}$/.test(name)) throw new Error('Usernames are 3–24 characters: a–z, 0–9 and _.');
      if (pass.length < 12) throw new Error('Use a temporary passphrase of at least 12 characters.');
      const generated = await createIdentity(pass);
      await createUser(name, pass, generated.identity.publicKey, generated.wrappedPrivateKey);
      ($('#admin-create-name') as HTMLInputElement).value = '';
      ($('#admin-create-pass') as HTMLInputElement).value = '';
      await drawAdmin();
      notice(`Created @${name}. Share the temporary passphrase in person or over another trusted channel; they should change it after signing in.`);
    } catch (error) { notice(error instanceof Error ? error.message : 'Could not create the account.', true); }
  });
  $('#password-open').addEventListener('click', () => {
    $('#password-panel').classList.remove('hidden');
    ($('#password-current') as HTMLInputElement).focus();
  });
  $('#password-close').addEventListener('click', () => $('#password-panel').classList.add('hidden'));
  $('#password-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!account) return;
    const current = ($('#password-current') as HTMLInputElement).value;
    const next = ($('#password-new') as HTMLInputElement).value;
    const again = ($('#password-confirm') as HTMLInputElement).value;
    const error = $('#password-error') as HTMLElement;
    if (next.length < 12) { error.textContent = 'Choose a new passphrase of at least 12 characters.'; return; }
    if (next !== again) { error.textContent = 'The new passphrases do not match.'; return; }
    error.textContent = 'Working…';
    try {
      const wrappedPrivateKey = await rewrapIdentity(current, next, account.wrappedPrivateKey);
      account = await changePassword(current, next, wrappedPrivateKey);
      identity = await unlockIdentity(next, account.publicKey, account.wrappedPrivateKey);
      for (const id of ['#password-current', '#password-new', '#password-confirm']) ($(id) as HTMLInputElement).value = '';
      error.textContent = '';
      $('#password-panel').classList.add('hidden');
      if (selected) await refreshMessages();
      notice('Passphrase changed. Other sessions were signed out.');
    } catch (problem) { error.textContent = problem instanceof Error ? problem.message : 'Could not change the passphrase.'; }
  });
  $('#admin-open').addEventListener('click', () => { $('#admin-panel').classList.remove('hidden'); void drawAdmin().catch((error) => notice(error instanceof Error ? error.message : 'Could not load accounts.', true)); });
  $('#admin-close').addEventListener('click', () => $('#admin-panel').classList.add('hidden'));
  $('#logout').addEventListener('click', () => { window.clearInterval(pollTimer); logout(); account = null; identity = null; selected = null; $('#admin-panel').classList.add('hidden'); $('#admin-open').classList.add('hidden'); $('#app-shell').classList.add('hidden'); $('#auth-page').classList.remove('hidden'); });
  void describeService();
}
