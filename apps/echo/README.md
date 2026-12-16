# Echo

Echo is a local-first voice cloning studio powered by [Chatterbox](https://github.com/resemble-ai/chatterbox). It runs on your own machine, keeps your reference clips and recordings in a local `data/` folder, and never sends audio to a hosted service.

The app is an original interface and workflow inspired by voice studios such as [VoiceStudio](https://github.com/debpalash/voicestudio). Voice generation uses the Chatterbox models from resemble-ai.

## What it does

- **Reference check**: upload a clip or record one in the browser. Echo converts it to 24 kHz mono WAV, trims silence, checks loudness, background noise, clipping and length, then gives it a 0 to 100 quality score.
- **Saved voices**: each voice stores a cleaned reference clip, description, tags and a consent record. You must confirm you have the right to clone the voice before saving.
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

## Using Echo

1. Open **Voices** and choose **Add voice**. Upload an audio file or record 5 to 15 seconds of clear speech, then review the quality score and warnings.
2. Name the voice, describe your consent, and save it. You can later edit the name, description or consent note, or replace the reference clip, without deleting the voice or its recordings.
3. Go to **Studio**, select the voice, pick an engine, and type or paste your script. Long scripts split automatically at sentence breaks.
4. Press **Generate**. You can follow progress, cancel, and play or download the result when it finishes.
5. Find past recordings in **Library**, where you can replay, download, reuse the script and settings, or delete them.
6. **System** shows hardware, memory, installed engines, and lets you prepare an engine before generating.

## Export a voice for Telno

Each voice card has an export button (a download arrow). It downloads a `.echo.json` file that holds the voice's name, description, consent note and cleaned reference clip. In Telno, open **Extensions**, edit a line, choose **Clone a voice**, and use **Import Echo export** to select that file. The voice is then created on the line's account and can speak its greetings.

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

- `data/echo.db`: SQLite database with voices, consent records and generation history
- `data/voices/<id>/reference.wav`: cleaned reference clips

If `data/echo.db` is missing or empty when Echo starts and the older `data/echoform.db` exists, Echo copies the old database to `data/echo.db` automatically. The old file stays as a backup.
- `data/generations/<job_id>/output.wav`: finished recordings
- `data/tmp/`: temporary analysis drafts, removed automatically

Back up the `data/` folder to keep your voices and history. Delete it to start fresh. Deleting a voice removes its reference clip, but past recordings it produced stay in the Library until you delete them.

You can move the data folder with the `ECHO_DATA_DIR` environment variable.

## Consent

Only clone your own voice or a voice you have explicit permission to use. Echo asks for a consent record on every voice and blocks saving until it is complete. Impersonation, fraud and misleading synthetic media are not allowed.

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
