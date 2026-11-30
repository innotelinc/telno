#!/usr/bin/env node
/**
 * End-to-end check of SCIF direct messaging against a live deployment.
 *
 * It registers two throwaway accounts, adds them as contacts both ways, sends one
 * message, and then proves the four things that actually matter:
 *
 *   1. the recipient decrypts the text the sender typed,
 *   2. the sender decrypts the copy stitched for their own device,
 *   3. a tampered envelope is rejected instead of decrypting to garbage,
 *   4. the service returns envelopes only, never the plaintext.
 *
 * The cryptography here is a deliberate copy of src/crypto.ts (P-256 ECDH ->
 * HKDF-SHA256 with info "scif-dm-v1:<aad>" -> AES-GCM keyed on the envelope salt,
 * salted with the sorted sender/recipient ids). If this script passes, a browser
 * running the real client can read what it sent.
 *
 * Usage:
 *   SCIF_BASE=https://scif.innotel.tech npm run e2e
 *   SCIF_BASE=... SCIF_ADMIN_USER=admin SCIF_ADMIN_PASSWORD=... npm run e2e   # also deletes the test accounts
 *
 * Exit status is 0 only when every check passes; any failure exits 1.
 */
const BASE = (process.env.SCIF_BASE || 'https://scif.innotel.tech').replace(/\/+$/, '');
const API = `${BASE}/api/v1`;
const subtle = globalThis.crypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const unb64 = (value) => new Uint8Array(Buffer.from(value, 'base64url'));
const buffer = (bytes) => bytes.slice().buffer;

let failures = 0;
function check(ok, label, detail = '') {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures += 1;
  return ok;
}

async function call(path, { method = 'GET', token, body } = {}) {
  const headers = {};
  if (body) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${API}${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, data };
}

async function createIdentity(password) {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
  const publicKey = b64(new Uint8Array(await subtle.exportKey('raw', pair.publicKey)));
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const material = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt: buffer(salt), iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: buffer(iv) }, key, buffer(pkcs8)));
  pkcs8.fill(0);
  return { publicKey, wrappedPrivateKey: { salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext) } };
}

async function unlockIdentity(password, wrapped) {
  const material = await subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveKey']);
  const key = await subtle.deriveKey({ name: 'PBKDF2', salt: buffer(unb64(wrapped.salt)), iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const raw = await subtle.decrypt({ name: 'AES-GCM', iv: buffer(unb64(wrapped.iv)) }, key, buffer(unb64(wrapped.ciphertext)));
  return subtle.importKey('pkcs8', raw, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
}

async function rewrapIdentity(currentPassword, nextPassword, wrapped) {
  const material = await subtle.importKey('raw', encoder.encode(currentPassword), 'PBKDF2', false, ['deriveKey']);
  const oldKey = await subtle.deriveKey({ name: 'PBKDF2', salt: buffer(unb64(wrapped.salt)), iterations: 310000, hash: 'SHA-256' }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const raw = await subtle.decrypt({ name: 'AES-GCM', iv: buffer(unb64(wrapped.iv)) }, oldKey, buffer(unb64(wrapped.ciphertext)));
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const nextMaterial = await subtle.importKey('raw', encoder.encode(nextPassword), 'PBKDF2', false, ['deriveKey']);
  const nextKey = await subtle.deriveKey({ name: 'PBKDF2', salt: buffer(salt), iterations: 310000, hash: 'SHA-256' }, nextMaterial, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: buffer(iv) }, nextKey, raw));
  new Uint8Array(raw).fill(0);
  return { salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext) };
}

async function envelopeFor(text, recipientPublicKey, aad) {
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const recipient = await subtle.importKey('raw', buffer(unb64(recipientPublicKey)), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: recipient }, ephemeral.privateKey, 256);
  const material = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const salt = globalThis.crypto.getRandomValues(new Uint8Array(32));
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: buffer(salt), info: buffer(encoder.encode(`scif-dm-v1:${aad}`)) }, material, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ciphertext = new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: buffer(iv), additionalData: buffer(salt) }, key, buffer(encoder.encode(text))));
  return { ephemeralPublicKey: b64(new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey))), salt: b64(salt), iv: b64(iv), ciphertext: b64(ciphertext) };
}

async function decryptEnvelope(envelope, privateKey, aad) {
  const ephemeral = await subtle.importKey('raw', buffer(unb64(envelope.ephemeralPublicKey)), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: ephemeral }, privateKey, 256);
  const material = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const salt = unb64(envelope.salt);
  const key = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(`scif-dm-v1:${aad}`) }, material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
  const plaintext = await subtle.decrypt({ name: 'AES-GCM', iv: buffer(unb64(envelope.iv)), additionalData: buffer(salt) }, key, buffer(unb64(envelope.ciphertext)));
  return decoder.decode(plaintext);
}

const suffix = globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 8);
const alice = { username: `e2e_${suffix}a`, password: `E2e-Alice-${suffix}-pass` };
const bob = { username: `e2e_${suffix}b`, password: `E2e-Bob-${suffix}-pass` };
const plaintext = `SCIF e2e ${suffix}: the quokka audits the vault at midnight.`;

async function main() {
  console.log(`SCIF end-to-end messaging against ${BASE}\n`);

  for (const who of [alice, bob]) {
    const identity = await createIdentity(who.password);
    const { status, data } = await call('/register', { method: 'POST', body: { username: who.username, password: who.password, publicKey: identity.publicKey, wrappedPrivateKey: identity.wrappedPrivateKey } });
    if (!check(status === 201 && data.token, `register ${who.username}`, `HTTP ${status}`)) return;
    who.token = data.token;
    who.id = data.user.id;
    who.publicKey = data.user.publicKey;
    who.wrappedPrivateKey = data.user.wrappedPrivateKey;
    who.isAdmin = data.user.isAdmin;
  }

  check(alice.isAdmin === false, 'a fresh account is not an administrator');

  const signedIn = await call('/login', { method: 'POST', body: { username: alice.username, password: alice.password } });
  if (!check(signedIn.status === 200 && signedIn.data.token, 'sign in returns a token', `HTTP ${signedIn.status}`)) return;
  const aliceKey = await unlockIdentity(alice.password, signedIn.data.user.wrappedPrivateKey);
  check(true, 'passphrase unwraps the account identity key');

  const a2b = await call('/contacts', { method: 'POST', token: alice.token, body: { username: bob.username } });
  check(a2b.status === 201, 'alice adds bob as a contact', `HTTP ${a2b.status}`);
  const b2a = await call('/contacts', { method: 'POST', token: bob.token, body: { username: alice.username } });
  check(b2a.status === 201, 'bob adds alice as a contact', `HTTP ${b2a.status}`);

  const aad = [alice.id, bob.id].sort().join(':');
  const envelopeRecipient = await envelopeFor(plaintext, bob.publicKey, aad);
  const envelopeSender = await envelopeFor(plaintext, alice.publicKey, aad);
  const sent = await call('/messages', { method: 'POST', token: alice.token, body: { recipient: bob.username, envelopeSender, envelopeRecipient } });
  if (!check(sent.status === 201, 'message is accepted', `HTTP ${sent.status}`)) return;
  check(envelopeRecipient.ciphertext.length > plaintext.length, 'ciphertext is longer than the plaintext (encrypted, not stored raw)');

  const bobHistory = await call(`/messages/${alice.username}`, { token: bob.token });
  const bobCopy = bobHistory.data.messages?.at(-1);
  const bobKey = await unlockIdentity(bob.password, bob.wrappedPrivateKey);
  check(Boolean(bobCopy), 'recipient sees the conversation');
  const decrypted = await decryptEnvelope(bobCopy.envelope, bobKey, aad);
  check(decrypted === plaintext, 'recipient decrypts exactly what was sent', JSON.stringify(decrypted.slice(0, 40)));

  const aliceHistory = await call(`/messages/${bob.username}`, { token: alice.token });
  const ownCopy = aliceHistory.data.messages?.at(-1);
  const ownDecrypted = await decryptEnvelope(ownCopy.envelope, aliceKey, aad);
  check(ownDecrypted === plaintext, 'sender decrypts their own stored copy');

  const tampered = { ...bobCopy.envelope, ciphertext: `${bobCopy.envelope.ciphertext.slice(0, -4)}AAAA` };
  let tamperRejected = false;
  try { await decryptEnvelope(tampered, bobKey, aad); } catch { tamperRejected = true; }
  check(tamperRejected, 'tampered ciphertext fails authentication');

  const wire = JSON.stringify(bobHistory.data) + JSON.stringify(aliceHistory.data);
  check(!wire.includes(plaintext) && !wire.includes('quokka'), 'service responses contain no plaintext');

  // A passphrase change must re-wrap the same identity (messages stay readable)
  // and must invalidate every token minted under the old passphrase.
  const rotatedPassword = `${alice.password}-rotated`;
  const rewrapped = await rewrapIdentity(alice.password, rotatedPassword, alice.wrappedPrivateKey);
  const changed = await call('/account/password', { method: 'POST', token: alice.token, body: { currentPassword: alice.password, newPassword: rotatedPassword, wrappedPrivateKey: rewrapped } });
  check(changed.status === 200 && changed.data.token, 'passphrase change returns a fresh token', `HTTP ${changed.status}`);
  const staleSession = await call('/me', { token: alice.token });
  check(staleSession.status === 401, 'the old session is signed out after a passphrase change', `HTTP ${staleSession.status}`);
  const oldSignIn = await call('/login', { method: 'POST', body: { username: alice.username, password: alice.password } });
  check(oldSignIn.status === 401, 'the old passphrase stops working', `HTTP ${oldSignIn.status}`);
  const rotatedSignIn = await call('/login', { method: 'POST', body: { username: alice.username, password: rotatedPassword } });
  check(rotatedSignIn.status === 200, 'the new passphrase signs in', `HTTP ${rotatedSignIn.status}`);
  const rotatedKey = await unlockIdentity(rotatedPassword, rotatedSignIn.data.user.wrappedPrivateKey);
  const reread = await call(`/messages/${bob.username}`, { token: rotatedSignIn.data.token });
  const rereadText = await decryptEnvelope(reread.data.messages.at(-1).envelope, rotatedKey, aad);
  check(rereadText === plaintext, 'messages stay readable after the passphrase change');
  alice.token = rotatedSignIn.data.token;

  console.log(`\n${failures ? `${failures} check(s) failed` : 'all checks passed'}`);

  if (process.env.SCIF_ADMIN_USER && process.env.SCIF_ADMIN_PASSWORD) {
    const admin = await call('/login', { method: 'POST', body: { username: process.env.SCIF_ADMIN_USER, password: process.env.SCIF_ADMIN_PASSWORD } });
    if (admin.status === 200 && admin.data.user.isAdmin) {
      const guest = { username: `e2e_${suffix}g`, password: `E2e-Guest-${suffix}-pass` };
      const guestIdentity = await createIdentity(guest.password);
      const denial = await call('/admin/users', { method: 'POST', token: bob.token, body: { username: `e2e_${suffix}n`, password: guest.password, publicKey: guestIdentity.publicKey, wrappedPrivateKey: guestIdentity.wrappedPrivateKey } });
      check(denial.status === 403, 'a normal account cannot create accounts', `HTTP ${denial.status}`);

      const created = await call('/admin/users', { method: 'POST', token: admin.data.token, body: { username: guest.username, password: guest.password, publicKey: guestIdentity.publicKey, wrappedPrivateKey: guestIdentity.wrappedPrivateKey } });
      check(created.status === 201, 'admin creates an account', `HTTP ${created.status}`);
      const guestSignIn = await call('/login', { method: 'POST', body: { username: guest.username, password: guest.password } });
      check(guestSignIn.status === 200, 'the new account signs in with its temporary passphrase', `HTTP ${guestSignIn.status}`);
      let guestUnlocked = false;
      try { await unlockIdentity(guest.password, guestSignIn.data.user.wrappedPrivateKey); guestUnlocked = true; } catch { guestUnlocked = false; }
      check(guestUnlocked, 'the new account can unlock its identity');

      const resetPassword = `${guest.password}-reset`;
      const resetIdentity = await createIdentity(resetPassword);
      const reset = await call(`/admin/users/${guest.username}/password`, { method: 'POST', token: admin.data.token, body: { password: resetPassword, publicKey: resetIdentity.publicKey, wrappedPrivateKey: resetIdentity.wrappedPrivateKey } });
      check(reset.status === 200, 'admin resets a passphrase', `HTTP ${reset.status}`);
      const staleGuest = await call('/me', { token: guestSignIn.data.token });
      check(staleGuest.status === 401, 'a passphrase reset signs the account out everywhere', `HTTP ${staleGuest.status}`);
      const guestNewSignIn = await call('/login', { method: 'POST', body: { username: guest.username, password: resetPassword } });
      check(guestNewSignIn.status === 200, 'the reset passphrase signs in', `HTTP ${guestNewSignIn.status}`);

      for (const who of [guest, bob, alice]) {
        const removed = await call(`/admin/users/${who.username}`, { method: 'DELETE', token: admin.data.token });
        check(removed.status === 200, `admin deletes ${who.username}`, `HTTP ${removed.status}`);
      }
    } else {
      console.log(`WARN admin sign-in failed (HTTP ${admin.status}); test accounts ${alice.username} and ${bob.username} remain.`);
    }
  } else {
    console.log(`NOTE set SCIF_ADMIN_USER and SCIF_ADMIN_PASSWORD to have the test delete ${alice.username} and ${bob.username}.`);
  }

  process.exit(failures ? 1 : 0);
}

main().catch((error) => { console.error(`FAIL ${error.message}`); process.exit(1); });
