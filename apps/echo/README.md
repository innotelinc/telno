# Echo

Echo is a local-first voice cloning studio powered by [Chatterbox](https://github.com/resemble-ai/chatterbox). It runs on your own machine, keeps your reference clips and recordings in a local `data/` folder, and never sends audio to a hosted service.

The app is an original interface and workflow inspired by voice studios such as [VoiceStudio](https://github.com/debpalash/voicestudio). Voice generation uses the Chatterbox models from resemble-ai.

## What it does

- **Reference check**: upload a clip or record one in the browser. Echo converts it to 24 kHz mono WAV, trims silence, checks loudness, background noise, clipping and length, then gives it a 0 to 100 quality score.
- **Saved voices**: each voice stores a cleaned reference clip, description and a consent record. You must confirm you have the right to clone the voice before saving, and you can store a recorded consent clip beside the reference clip.
- **Protected access**: password login, DB-backed sessions, API keys for automation such as Telno, and optional Authentik SSO (login only).
- **One-file backup**: export all voices and consent recordings into one `.echo.library.json` file, then import it on another Echo instance. Existing voice IDs are skipped.
- **Provider keys**: store NVIDIA, Deepgram and OmniRoute API keys in encrypted form in Echo, with environment variables as fallbacks and a connection test for each provider.
- **Long scripts**: text up to 5,000 characters is split at sentence and clause boundaries and rendered in chunks, then joined into one WAV file. Sound tags such as `[chuckle]` and `[sigh]` are supported on the English models.
- **Background jobs**: generation runs in a single local worker, so you can close the tab or keep working. Progress is shown live and finished recordings are kept in the Library.
- **Three engines**: Chatterbox Nano (default on CPU), Turbo (best on a GPU), and Multilingual V3 (23 languages). Only one model is loaded in memory at a time, and each one downloads on first use.

No FFmpeg is needed. Audio conversion happens in the browser and the backend uses Python audio libraries.

## Requirements

- Windows 10/11, macOS or Linux
- [Bun](https://bun.sh/) 1.1 or newer
- Python 3.10 to 3.12 (tested with 3.12)
- Git, for installing Chatterbox from GitHub
- Internet access for the first engine install and the first model download (about 1 to 2 GB per engine)
- For CPU use: a modern 4-core CPU and at least 8 GB RAM. Nano is recommended on CPU. Turbo is much faster with an NVIDIA GPU.

## Setup

```bash
bun install
bun run setup
```

`bun run setup` creates `.venv` in the project folder, installs CPU PyTorch, Chatterbox from GitHub, FastAPI and the audio packages. It is safe to run again: if the engine already imports, it stops early. Use `bun run setup --force` to reinstall.

## Run

Development (hot reload for the interface):

```bash
bun run dev
```

Open http://127.0.0.1:5173.

Production-style (one server for the interface and API):

```bash
bun run build
bun run start
```

Open http://127.0.0.1:8787.

Echo now asks for a sign-in before showing the studio. Set a local owner account before the first start:

```bash
ECHO_ADMIN_EMAIL=you@innotel.us ECHO_ADMIN_PASSWORD='choose-a-long-password' bun run start
```

If `ECHO_ADMIN_PASSWORD` is not set, Echo creates the owner account on the first start and writes the first password to `data/admin-password.txt`. Delete that file after you save the password in a password manager. Echo reads `ECHO_ADMIN_EMAIL` and `ECHO_ADMIN_PASSWORD` only when the owner account does not exist yet. Change the password later in **System → Access & API keys**; changing the environment variable does not overwrite an existing password.

## Hosted access at echo.innotel.tech

Set these environment variables in the Echo service:

| Variable | Purpose |
| --- | --- |
| `ECHO_PUBLIC_URL` | Public base URL, for example `https://echo.innotel.tech`. An `https://` URL makes session cookies `Secure`. |
| `ECHO_ADMIN_EMAIL` | Email for the local password owner account. Default: `admin@echo.local`. |
| `ECHO_ADMIN_PASSWORD` | Initial password for that local account when Echo creates it. Later password changes use **System → Access & API keys**. |
| `ECHO_SESSION_DAYS` | Session lifetime in days. Default: `7`. |
| `ECHO_LOGIN_MAX_ATTEMPTS` | Failed password attempts allowed per email in the window. Default: `5`. |
| `ECHO_LOGIN_IP_MAX_ATTEMPTS` | Failed password attempts allowed per client IP in the window. Default: `20`. |
| `ECHO_LOGIN_WINDOW_SECONDS` | Rate-limit window in seconds. Default: `900` (15 minutes). |
| `ECHO_SECRET_KEY` | Stable secret for signed SSO state and encryption of provider keys. If unset, Echo creates `data/.echo_secret`. Keep this value stable and private. |
| `ECHO_SSO_ENABLED` | Set to `true` to enable the Authentik SSO button, or `false` to hide it. Default: enabled when the three `AUTHENTIK_*` values below are set. |
| `AUTHENTIK_ISSUER_URL` | Authentik application issuer URL, for example `https://auth.innotel.us/application/o/echo/`. Echo reads `/.well-known/openid-configuration` from it. |
| `AUTHENTIK_CLIENT_ID` | Authentik OIDC client ID. |
| `AUTHENTIK_CLIENT_SECRET` | Authentik OIDC client secret. |
| `AUTHENTIK_REDIRECT_URI` | Redirect URI registered in Authentik. Default: `{ECHO_PUBLIC_URL}/api/auth/sso/callback`. |
| `AUTHENTIK_SCOPES` | Space-separated scopes. Default: `openid email profile`. |
| `AUTHENTIK_AUTHORIZE_URL` | Optional explicit authorization endpoint when discovery is not used. |
| `AUTHENTIK_TOKEN_URL` | Optional explicit token endpoint. |
| `AUTHENTIK_USERINFO_URL` | Optional explicit userinfo endpoint. |
| `AUTHENTIK_JWKS_URL` | Optional explicit signing-key (JWKS) URL when discovery is not used. |
| `AUTHENTIK_CLOCK_SKEW_SECONDS` | Allowed clock skew for ID-token time checks. Default: `30`. |
| `SSO_PROVIDER` | Name of the SSO provider shown in Echo. Default: `Authentik`. |

In Authentik, create an OIDC provider and application for Echo with the redirect URI `https://echo.innotel.tech/api/auth/sso/callback` and scopes `openid email profile`. Authentik SSO is used for login only: Echo validates the ID token signature against the provider JWKS, plus `iss`, `aud`, `exp`, `iat` and the request `nonce`. Echo then creates or updates a local user with source `authentik`, and does not map Authentik groups or roles. All signed-in users have access to the shared Echo library. Password management, API key management and provider key settings require a password session; an API key cannot change those settings.

Echo limits repeated failed password sign-ins by email and client IP and answers `429` with `Retry-After`. Signed-in local users can change their password in **System → Access & API keys**; this signs out their other sessions. SSO accounts change their password in Authentik. The owner also sees the **Echo users** list there and can disable or enable accounts. A disabled account cannot sign in with a password or SSO, its sessions are deleted, and its API keys are rejected. The owner cannot disable their own account, and Echo keeps at least one active owner.

API keys are managed in **System → Access & API keys**. Copy the key when Echo shows it, because it is stored only as a hash. Send it as `Authorization: Bearer <key>` or `X-API-Key: <key>`. In Telno, set `ECHO_API_KEY` so Telno can call Echo while Echo requires login.

When Echo runs behind a reverse proxy, keep HTTPS at the proxy and set `ECHO_PUBLIC_URL=https://echo.innotel.tech` so cookies are marked `Secure`. The Coolify domain is a deployment setting; changing it in this repository does not change the Coolify configuration.

## Using Echo

1. Choose **Sign in with Authentik** when SSO is configured, or sign in with your Echo email and password.
2. Open **Voices** and choose **Add voice**. Upload an audio file or record 5 to 15 seconds of clear speech, then review the quality score and warnings.
3. Name the voice, describe your consent, optionally upload a consent recording, and save it. You can later edit the name, description or consent note, replace the reference clip, or add, replace and remove the consent recording without deleting the voice or its recordings.
4. Go to **Studio**, select the voice, pick an engine, and type or paste your script. Long scripts split automatically at sentence breaks. Press **Ctrl + Enter** (or **⌘ + Enter** on a Mac) inside the script box to generate.
5. Press **Generate**. You can follow progress, cancel, and play or download the result when it finishes.
6. Find past recordings in **Library**, where you can search all takes by script or voice, filter by status or voice, replay, download, reuse the script and settings, or delete them. Library shows 60 takes at a time; choose **Load more** to see the rest. **Download all (ZIP)** saves every finished recording in one archive.
7. **System** shows hardware, memory, installed engines, lets you prepare an engine before generating, and holds **Access & API keys** for your password, the owner's user controls, Echo API keys and provider keys.

## Consent recordings

A voice can store short recorded consent beside `reference.wav` as `data/voices/<id>/consent.wav`. Upload it when adding a voice, or add, replace or remove it later in **Edit voice**. Echo converts the upload to mono 16 kHz WAV and keeps clips under 2 minutes and 20 MB.

A recorded consent clip is optional for every consent type. For **Someone else's voice**, a permission note is still required, and a consent recording is recommended. Recordings are included in `.echo.json` single exports as `consent` and in bulk library exports as `consent_audio`.

## Export a voice for Telno

Each voice card has an export button (a download arrow). It downloads a `.echo.json` file that holds the voice's name, description, consent note, cleaned reference clip and, when saved, the consent recording. In Telno, open **Extensions**, edit a line, choose **Clone a voice**, and use **Import Echo export** to select that file. The voice is then created on the line's account and can speak its greetings. When Telno imports someone else's voice (`consent_type` is `permission`), it uses the consent recording from the `.echo.json` file or fetches `/api/voices/{id}/consent-audio` from Echo when the file was made before a recording was added.

## Back up or move all voices

On **Voices**, choose **Export all** to download one `echo-library-YYYY-MM-DD.echo.library.json` file (`format: "echo.library.v1"`). It contains every voice's profile, consent note, cleaned reference clip as base64, and consent recording as base64 when present.

You can also search the **Voices** page by name, description or consent note, and search **Library** scripts and voices.

Choose **Import** on another Echo instance or the same one to restore that file. Import keeps each voice's original ID, imports its reference clip and consent recording, and skips IDs that already exist. Files are limited to 500 voices. The import endpoint is `POST /api/voices/import`; the bulk export endpoint is `GET /api/voices/export`.

## Export recordings as a ZIP

On **Library**, choose **Download all (ZIP)** to save every finished recording as `echo-recordings-<date>-<time>.zip`. Each WAV is stored under `recordings/` in the archive. The archive also holds `recordings.json` with the script, voice, engine, language, settings, seed, duration and dates for each take. The endpoint is `GET /api/generations/export`.

The Library asks the server for one page at a time. `GET /api/generations/library` accepts `status` (`all`, `done`, `active` or `problem`), `voice` (a voice name), `q` (search text for scripts and voices), `limit` (1 to 200) and `offset` (starting at 0). It returns `items`, `total` for the current filters, `counts` for the status tabs and `voices` for the voice filter. `GET /api/generations` still returns a plain list and accepts `limit` and `offset`.

## Provider API keys

Open **System → Access & API keys** to save API keys for:

| Provider | Default base URL | Environment fallback |
| --- | --- | --- |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` | `NVIDIA_API_KEY`, `NVIDIA_BASE_URL` |
| Deepgram | `https://api.deepgram.com` | `DEEPGRAM_API_KEY`, `DEEPGRAM_BASE_URL` |
| OmniRoute gateway | `https://gateway.innotel.us/v1` | `OMNIROUTE_API_KEY`, `OMNIROUTE_BASE_URL` |

Saved keys are encrypted with AES-256-GCM using a key derived from `ECHO_SECRET_KEY` (or `data/.echo_secret`) with HKDF-SHA256 and a fresh random nonce for each value. They are never returned by the API; Echo only shows a short hint such as `••••1234`. Keys saved with Echo's older custom cipher format (`v1:`) are not readable after this upgrade; save those keys again. **Test connection** calls the provider's model or project endpoint with the saved key. Environment variables work as fallbacks when no key is saved in Echo. Changing `ECHO_SECRET_KEY` or deleting `data/.echo_secret` makes saved provider keys unreadable; save them again after a secret change.

## Engines

| Engine | Best for | Notes |
| --- | --- | --- |
| Chatterbox Nano | English on CPU | Smallest and fastest. Uses the Turbo voice controls. |
| Chatterbox Turbo | English on a GPU | Higher quality, needs a GPU for good speed. Expects a clean reference longer than 5 seconds. |
| Chatterbox Multilingual | 23 languages | Language dropdown appears in the Studio. Sound tags are removed because this model does not use them. |

Model files are stored in the Hugging Face cache (`~/.cache/huggingface` on Linux/macOS, `%USERPROFILE%\.cache\huggingface` on Windows). CPU generation is slow on low-power laptops: a short paragraph can take several minutes. Generation runs in the background, so keep the app open until the job finishes.

## Tips for a good reference clip

- Use one speaker only, with no music or background noise.
- Keep it between 5 and 15 seconds; 8 to 12 seconds is a good target.
- Use natural, steady speech with a little expression.
- Avoid clipping, heavy reverb and long pauses.

## Data and privacy

Everything runs locally. Your data lives in the project folder:

- `data/echo.db`: SQLite database with voices, consent records, generation history, users, sessions, hashed API keys and encrypted provider keys
- `data/voices/<id>/reference.wav`: cleaned reference clips
- `data/voices/<id>/consent.wav`: recorded consent clips, when uploaded
- `data/generations/<job_id>/output.wav`: finished recordings
- `data/tmp/`: temporary analysis drafts, removed automatically
- `data/.echo_secret`: generated encryption/signing secret when `ECHO_SECRET_KEY` is not set
- `data/admin-password.txt`: one-time first password file when `ECHO_ADMIN_PASSWORD` is not set

If `data/echo.db` is missing or empty when Echo starts and the older `data/echoform.db` exists, Echo copies the old database to `data/echo.db` automatically. The old file stays as a backup. Existing databases get the new tables and the `consent_audio_file` column on startup.

Back up the `data/` folder to keep your voices, consent clips, accounts, keys and history, or use **Export all** on **Voices** for a one-file backup of voices and consent recordings. Delete `data/` to start fresh. Deleting a voice removes its reference clip and consent clip, but past recordings it produced stay in the Library until you delete them.

You can move the data folder with the `ECHO_DATA_DIR` environment variable.

## Consent

Only clone your own voice or a voice you have explicit permission to use. Echo asks for a consent record on every voice and blocks saving until it is complete. Impersonation, fraud and misleading synthetic media are not allowed. A recorded consent clip is optional, but it gives Telno a recorded permission record when it imports someone else's voice.

## Troubleshooting

- **The System page says the engine is not installed**: run `bun run setup`. If it still fails, check that Python 3.12 and Git are on your PATH, then run `bun run setup --force`.
- **First generation takes a long time**: the model is downloading and loading. Watch the progress card; later runs are faster.
- **Out of memory**: close other apps, or use Nano instead of Turbo. Only one engine stays in memory at a time.
- **A port is already in use**: stop the other copy of Echo, or set `ECHO_PORT` for the API. For development, Vite uses port 5173 and proxies `/api` to port 8787.
- **Windows runtime warning from PyTorch**: `bun run setup` installs Microsoft's runtime DLLs into `.venv` automatically when they are missing from Windows. If you still see the warning or a DLL error, reinstall with `bun run setup --force`, or install the Microsoft Visual C++ Redistributable (x64) system-wide.
- **Microphone recording does not work**: browsers only allow microphone access on `localhost` / `127.0.0.1` or HTTPS. Use Chrome, Edge or Firefox and allow microphone permission.
- **Clean up an old install**: delete `.venv` and run `bun run setup --force`. To reset the app data, delete `data/`.

## Project layout

```text
backend/app/      FastAPI app, SQLite layer, audio cleanup, chunking, engine adapter, job worker
frontend/         React + Vite interface
scripts/          setup, dev and start runners
data/             Local voices, recordings and database (created at runtime)
```

## License

Echo is provided as an original application. Chatterbox is developed by Resemble AI under the MIT License. Review the Chatterbox license and model cards before commercial use.
