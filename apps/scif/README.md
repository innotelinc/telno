# INNOTEL PRIVACY

INNOTEL PRIVACY now includes one working service slice: accounts, contact lookup, and direct text messages encrypted in the app before they reach the API. The server stores message ciphertext envelopes, public keys, account metadata, and password verifiers. It cannot recover accounts when the user loses their passphrase. The client encrypts each message to both participants using Web Crypto ECDH P-256, HKDF-SHA-256, and AES-256-GCM.

This implementation is an early, **not independently audited** prototype. It is not appropriate for classified, emergency, or high-risk communications. It is not Signal protocol: no Double Ratchet, forward secrecy, post-compromise security, multi-device key management, audited recovery, group messaging, attachments, or reliable push delivery. Contact-key verification is first-use pinning in browser local storage; verify fingerprints with the peer through a separate trusted channel. Do not assume first contact identity until verified.

Calls, CallKit/VoIP PushKit, SMS/MMS, email, caller-ID masking, voice masking, voice authentication, Bluetooth messaging, and production-grade abuse defenses are not implemented. Those features are not presented as working in the app.

## Run the service locally

Requires Docker Compose and Node.js. From this directory:

```sh
Copy-Item .env.example .env
# Edit .env and set long random POSTGRES_PASSWORD and SCIF_JWT_SECRET values.
docker compose up --build -d
npm ci
npm run dev
```

The API listens on `http://localhost:8080`; the Vite app runs on `http://localhost:5173`. `APP_ORIGINS` in `.env` must include the exact app origin. For iOS, set `VITE_API_BASE_URL` to your public HTTPS API endpoint **before** `npm run build`, then `npx cap sync ios`. Never point a release build at localhost; a physical phone's localhost is the phone itself.

## Deploy in one command

From a fresh clone, `./deploy.sh` (or `npm run deploy`) creates `.env` with fresh
secrets, installs dependencies, builds the web client against a same-origin
`/api/v1`, and starts `database`, `api` and the `web` container that serves the
sign-in form. Pass the public origin so the browser's `Origin` header is accepted:

```sh
./deploy.sh https://scif.innotel.tech
```

The script waits for `/healthz` before returning, so a green exit means the login
page is being served. `docker compose down -v` removes the database volume; the
web build lives in `dist/`, which is gitignored and rebuilt by the script.

For deployment, place the API behind a maintained TLS reverse proxy, set `NODE_ENV=production`, set `API_BIND_ADDRESS=0.0.0.0` only when the host firewall restricts access to the proxy, restrict `APP_ORIGINS`, protect PostgreSQL with backups and access controls, rotate secrets, and monitor patch/security advisories. Keep `.env` out of Git. `SCIF_JWT_SECRET` signs one-day bearer tokens; resetting it invalidates all sessions. Database backups contain account metadata and ciphertext, not plaintext message bodies.

## API

- `POST /api/v1/register`, `POST /api/v1/login`
- `GET /api/v1/me`, `GET|POST /api/v1/contacts`
- `GET /api/v1/messages/:username`, `POST /api/v1/messages`
- `GET /healthz`

Registration wraps the ECDH private key locally with a key derived from the user's passphrase. The server separately stores an scrypt password verifier for API authentication. Losing the passphrase means losing the wrapped private key and unreadable historical messages. There is no server-side recovery path.

## TestFlight

GitHub Actions builds and uploads the iOS app only when you dispatch it
from **Actions → Build INNOTEL PRIVACY for TestFlight → Run workflow**; a push
never triggers it, because every run that gets past the gate uploads, and a docs
commit must not ship a build. The run is
skipped — green, with a notice — while the `VITE_API_BASE_URL` repository
**variable** is unset or still the documentation example, so an unconfigured
repository never uploads anything. Set it to the public HTTPS API URL (for
example `https://api.scif.innotel.tech/api/v1`); it is compiled into the client
at build time, so a build made for one API cannot be pointed at another
afterwards.

The optional `marketing_version` input is `CFBundleShortVersionString` (default
`1.0`). App Store Connect refuses a second build under a version already in
review, so bump it between submissions. The build number is the workflow run
number, which keeps builds rising without anyone editing the Xcode project.

| Secret | Value |
| --- | --- |
| `ASC_KEY_ID` | App Store Connect API key id |
| `ASC_ISSUER_ID` | App Store Connect issuer id |
| `ASC_PRIVATE_KEY_BASE64` | `AuthKey_<KEY_ID>.p8`, raw PEM or base64 of it |
| `IOS_TEAM_ID` | the ten-character team id |
| `IOS_DIST_P12` | the Apple Distribution `.p12`, base64-encoded |
| `IOS_DIST_P12_PASSWORD` | that `.p12`'s password |

The last two are optional. With `IOS_DIST_P12` and `IOS_DIST_P12_PASSWORD` set,
the archive is signed with that imported identity and the export re-signs with
it; without them the run still builds, archiving unsigned and letting the export
create an identity — the path that can fill the account's ten-certificate cap,
where a later build is refused with *Choose a certificate to revoke*. The log, a
notice and the job summary each state which path ran (`signing path: imported`
or `automatic`), so a green run does not hide it. After the export, the job
reads the bundle id, version and build back out of the finished `.ipa` and
refuses to upload a mismatch.
Export compliance is answered in the binary
(`ITSAppUsesNonExemptEncryption=false` — the client uses the platform's Web
Crypto, standard algorithms only), so a build does not sit as Missing Compliance
in TestFlight.

**No build has been produced from this workflow yet.** `VITE_API_BASE_URL` is
still `https://api.example.com/api/v1`, so every run so far has been the skip
gate, and `IOS_DIST_P12` / `IOS_DIST_P12_PASSWORD` are not set, so the first
real run will take the `automatic` signing path: nothing has been archived or
uploaded. Test the backend from an actual mobile network before
distributing; HTTPS, allowed origins, account creation, and two-device
encryption tests must pass first.

## Bundle ids: `us.innotel.scif` belongs to telno

`innotelinc/telno` owns `us.innotel.scif`. Its `native/` shell and
`.github/workflows/ios.yml` are what ship to that app record, and it is the only
pipeline that has built it (run 46341176704, 2026-11-30, `signing path:
automatic`). An upload from this repository to that bundle id would replace
telno's build under the same version in the same TestFlight listing.

This repository builds **INNOTEL PRIVACY**: bundle id `us.innotel.privacy`, with
its own app record in App Store Connect. The default lives in `testflight.yml`
(`IOS_BUNDLE_ID` falls back to `us.innotel.privacy`), so a run is correct even
with no repository variable set; an `IOS_BUNDLE_ID` variable overrides it and
must not be pointed back at `us.innotel.scif`. The archive and the exported
`.ipa` are both checked against it, and the job refuses to upload a mismatch.

`capacitor.config.ts` still carries `appId: com.scif.privatecomms`, the original
prototype identifier. It only seeds the generated Xcode project; the archive
overrides it with `PRODUCT_BUNDLE_IDENTIFIER`.
