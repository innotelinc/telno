# Voice cloning and live-call consent

Telno has two voice-clone paths: a stored clone for greetings and other
text-to-speech, and a live-call path where the caller confirms on the call
before any sample is captured and the consented caller voice can be used live
on the operator's microphone.

## Stored clones: consent record

`voice_clones` stores the consent as part of the clone:

- `consent_statement`: the words the account confirmed
- `consent_speaker`: `self` (the account holder is the speaker) or `other`
- `consent_by` and `consent_at`: the signed-in account and the time
- `consent_evidence`: the speaker's own consent recording, stored as
  `consent.wav` beside the sample

`POST /api/voice-clones` refuses a clone without `consent.confirmed = true`, a
speaker and a statement. When `consent.speaker` is `other`, the request must
carry `consentAudio` as base64 audio; the server stores that as `consent.wav`.
A checkbox from the account holder is not treated as the other speaker's
consent.

The **Edit extension → Voice** panel records the same fields. For someone
else's voice it requires the speaker's own consent recording before the
**Create the clone** button works. `GET /api/voice-clones` returns
`configured`, `provider` and the consent summary on each clone.

## Sample cloning with Chatterbox

`POST /api/voice-clones` accepts a recording or an uploaded sample (`base64`,
`mime`) and `name`, plus the consent fields above. Two providers are supported:

- **Chatterbox (local, MIT)**: `CHATTERBOX_URL` points at
  `services/chatterbox`. The platform stores a 24 kHz mono WAV reference under
  `DATA_DIR/voice-clones/<id>/sample.wav`; nothing leaves the deployment.
  Greetings call `POST /synthesize` on that service, which runs zero-shot
  Chatterbox TTS with the stored reference and returns 8 kHz mono WAV.
- **ElevenLabs (hosted)**: `ELEVENLABS_API_KEY` in the vault or environment,
  keeping the original path.

The optional service is enabled with the `voice-clone` compose profile and
described in `services/chatterbox/README.md`. The `nano` model runs on CPU;
`turbo` and `multilingual` are options on a GPU host. The service also exposes
`POST /convert` (`ChatterboxVC`) for converting a recorded clip and
`WS /convert/stream` for chunked live conversion.

Chatterbox was chosen over VoiceStudio for this service because Chatterbox is
MIT-licensed and has a small Python API for both cloning and voice conversion.
VoiceStudio is AGPL-3.0 and ships a larger desktop/application stack.

## Importing voices from Echo

Echo (`innotelinc/echo`) is a local voice studio that saves reference
clips and a consent record per voice. Set `ECHO_URL` on the platform to an
Echo server and its saved voices can be copied into Telno as clones:

- `GET /api/voice-clones/echo` reads `GET /api/voices` from Echo and marks
  voices already imported on this account.
- `POST /api/voice-clones/echo/import` with `{ voiceId }` fetches the voice's
  metadata and `GET /api/voices/<id>/reference` WAV, then creates a normal
  Telno clone with `source = 'echo'` and `source_id = <voice id>`. The
  Echo consent note and type are copied into the clone's consent record.
- Echo `self` and `synthetic` voices import directly. A `permission`
  voice is someone else's voice on Telno, so the request must also carry
  `consentAudio` (the speaker's own consent recording) before it imports.
- Importing the same Echo voice again returns the existing clone instead of
  creating a duplicate.
- In **Edit extension → Voice → Clone a voice**, the **Import from Echo**
  panel lists the Echo voices, shows imported ones with **Use**, and
  imports the others as clones that can be picked for the greeting.

## Live-call consent and live streaming (built)

The live flow never captures a caller's voice for cloning before that caller
consents on the call. The caller is the remote party; the account holder cannot
consent for them.

### Flow

1. **Ask**: during a connected call, **Clone caller voice** opens a panel with
   the notice: “I consent to Telno cloning my voice for this call.” The caller
   can confirm in three ways: press **1** on the phone keypad, say the short
   codeword “I consent” (the full sentence also works), or the operator can use
   **Override consent** when the caller confirmed on the call but the check did
   not accept it. The button is disabled on hold and on SCIF lines.
2. **Confirm**: **Caller presses 1** starts `POST /api/voice/call-consent/dtmf-request`;
   the platform listens for the caller's keypress on the switch AMI session and
   the softphone polls `GET /api/voice/call-consent/dtmf-request/:id` until the
   consent is confirmed or the 60-second request expires. **Record “I consent”
   (5 s)** records the caller's answer from the remote audio stream and posts it
   to `POST /api/voice/call-consent` with `extension` and `callId`; the server
   checks the active call, transcribes the answer, and rejects a negative or
   unclear answer. **Override consent** posts to
   `POST /api/voice/call-consent/override` after an operator confirmation dialog
   and records the operator's account in the audit log. Every method stores
   `consent_method` (`spoken`, `dtmf` or `override`) and returns a consent id
   tied to that call and line.
3. **Capture sample**: **Record caller voice sample (12 s)** is only available
   after **Confirm**. It posts the sample to
   `POST /api/voice/call-consent/:id/sample`; the server re-checks the active
   call and the confirmed consent before storing it.
4. **Live voice**: **Speak in caller voice** asks for a short-lived ticket at
   `POST /api/voice/call-consent/:id/stream-ticket`, opens
   `WS /api/voice/call-consent/stream?ticket=…`, and sends the operator's
   microphone as 16 kHz mono PCM frames. The platform bridges the socket to the
   local Chatterbox `WS /convert/stream` endpoint. Converted chunks come back
   to the browser, which plays them through an AudioWorklet and replaces the
   outgoing WebRTC audio track until **Stop caller voice** is pressed. The real
   microphone stays in the call until the first converted chunk is ready.
   The batch route `POST /api/voice/call-consent/:id/convert` remains available
   for converting a saved clip.
5. **Withdraw/end**: **Close**, hanging up, going on hold, losing the softphone
   socket, or `POST /api/voice/call-consent/:id/withdraw` stops the stream and
   deletes the consent audio and sample immediately. The row keeps only the
   audit fields (statement, transcript, timestamps) with empty audio paths.
   `DELETE /api/voice/call-consent/:id` does the same.

### Implementation

- `src/lib/live-calls.js` tracks the active call id and state from the softphone
  presence socket (`rememberCall`, `activeCall`, `clearCall`).
- `src/lib/call-voice.js` owns the consent phrase check, file storage, active
  call binding, stream tickets and cleanup. A negative word (`not`, `no`,
  `never`, `do not`, `refuse`, etc.) fails the check even if `consent` and
  `clone` are present. Tickets are single-use, last 30 seconds, and are refused
  unless the call is connected and off hold.
- `src/lib/call-streams.js` keeps the open stream close callbacks. Withdrawing
  consent or ending the call closes every socket for that consent immediately;
  the bridge also rechecks the consent and call every 1.5 seconds.
- `voice_call_consents` stores `account_id`, `extension`, `call_id`,
  `consent_statement`, `consent_audio_path`, `transcript`, `status`,
  `sample_path`, `created_by` and timestamps.
- Files live under `DATA_DIR/voice-call-consents/<id>/` and are deleted as a
  directory on withdraw, hangup, socket close or `cleanupCallConsents`.
- `services/chatterbox/app.py` embeds the caller sample once, slices incoming
  PCM into ~1 s chunks, skips silent chunks, converts speech through
  `ChatterboxVC` in worker threads, caches reference embeddings, and uses a
  bounded queue so a slow CPU drops the oldest chunk rather than growing delay.
- `web/src/callerVoice.js` and `web/public/voice-clone-worklet.js` capture the
  microphone at 16 kHz, play converted chunks back with a bounded buffer, and
  expose a MediaStream track for `RTCRtpSender.replaceTrack`. The softphone
  sends a fresh `callId` per call with each presence state and labels every
  phase in the call panel. The iOS app inherits this because it hosts the same
  softphone page.

### Boundaries

- The caller's consent is recorded and checked before any sample is captured.
- Touch-tone consent accepts only the digit 1 received on the caller's leg of
  the active call; keypresses from the operator's browser leg are ignored.
- An operator override is explicit, confirmed in the UI, and logged with the
  operator's account; it still refuses SCIF lines and calls that are not active.
- No background cloning, no cloning from recordings of people who did not
  confirm on that call, and no reuse of a caller's clone on another call.
- SCIF lines refuse caller-audio capture, because a SCIF line never records and
  never sends a cloned caller voice.
- Every consent, sample, conversion, stream start/stop and withdrawal writes an
  audit event with the account, extension, call id and time.
- The temporary call data and open streams are removed at hangup.
- Live streaming is chunked, not sample-for-sample real time: latency depends
  on the model and CPU. On a 4-core CPU host a 1-second chunk takes about
  2 seconds to convert, so the queue drops stale chunks under continuous
  speech. The softphone reports a stream stop if the platform closes it, and a
  production GPU host is the target for consistently low latency.
