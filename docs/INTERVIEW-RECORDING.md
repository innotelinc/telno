# Interview recording and recording law

A mock interview may be recorded, and a recorded call to a stranger has to say
so before it starts. In some states it also has to be agreed to. Both facts live
on the interview agent, and the workflow Dograh runs is built from them.

## The agent's fields

| Column | Meaning |
| --- | --- |
| `record_calls` | `0` (default) keeps no audio; `1` records and plays the notice |
| `consent_state` | the caller's US state; blank means "not known" and uses the all-party wording |
| `disclaimer` | optional custom script; blank means the generated wording for that state |
| `decline_action` | what an all-party "no" does: `end` (default) closes the call; `unrecorded` turns recording off for this agent so the interview still runs; `override` keeps recording and tells the caller so (administrators only) |

`GET /api/interviews/agents` also returns `recording.states` and
`recording.allParty`, so the console renders the state list from the same table
the server enforces instead of keeping a second copy of the law.

## What the law does to the call

`src/lib/recording-consent.js` holds the classification. One-party consent is
the default; fourteen states get the all-party wording, including the three
whose statutes read one way and whose courts have gone the other (Connecticut,
Michigan, Nevada) and the two where the strict rule is specifically about
in-person conversations (Montana, Oregon). Those are marked as conservative
choices, not as settled law.

- **All-party state.** The greeting is the notice *plus* a direct question
  ("Do you agree to this call being recorded?"). The start node's prompt tells
  the interviewer to wait for a clear yes, and the workflow gains an edge from
  `start` to `end` for a caller who declines. A "no" ends the call instead of
  producing a recording nobody agreed to.
- **One-party state.** The greeting is a notice with a way out ("If you do not
  want to be recorded, tell me now and I will stop") and the interviewer is told
  to end the call if the caller objects. There is no consent gate because the
  law does not require one.
- **Unknown state.** Treated as all-party, which is lawful everywhere.

The disclaimer is spoken first, before the welcome: someone who does not want
to be recorded should not be drawn into a conversation first.

## Whose state is it?

The agent's `consent_state` is the notice the call opens with, not proof of where
the caller is. `areaCodeState()` maps the caller's NPA to a state as a prompt
(the all-party states exhaustively, the large one-party states by name), and the
interview asks the caller to confirm the city and state they are in. If they
name a different all-party state, the interviewer reads that state's question and
asks again; the report shows what the area code suggested beside what the notice
named, so a mismatch is visible rather than silent. An unknown NPA is not
guessed — the caller's answer decides.

Dograh starts recording at the beginning of the run and the per-workflow flag
cannot be changed mid-call, so a recording cannot be stopped when the caller
says no. The agent's `decline_action` therefore offers the three honest answers:

- **`end` (default).** The all-party gate stays, and a "no" closes the call.
- **`unrecorded`.** Recording is switched off for this agent entirely: no
  notice, no consent gate, and the interview runs. This is the choice for a role
  that must not be blocked by the gate; it does not record the callers who would
  have agreed.
- **`override`.** The gate is removed and the call keeps recording, but the
  notice is still asked and the interviewer is told to say, once, "This call is
  still being recorded. If you want it to stop, you can hang up now." The audio
  and the report are kept under an operator override. See below.

## Overriding a refusal

The override is the one setting that can make a recording unlawful in an
all-party state, so it is deliberately awkward to use:

- **Off by default**, stored in `settings` (`interviews.recording_override`), and
  never inferred from anything else.
- **Administrators only.** `decline_action = 'override'` on an agent, and the
  platform-wide switch, are both refused with `403 override_forbidden` for
  anybody who is not one of the call-history administrators
  (`src/lib/call-history.js`). The console only offers the option to them.
- **Audited at both scopes.** The agent update is an `interviews.agent_updated`
  entry; the platform switch writes `interviews.recording_override_on` / `_off`
  with the operator's email, so a later question about one call has an answer
  that predates it.
- **It never starts recording.** An agent set to keep no audio stays unrecorded;
  the override only changes what happens to a refusal on a call that was already
  being recorded.
- **Two scopes.** `decline_action = 'override'` is one agent; the platform switch
  (`POST /api/interviews/recording-override`, admin only) applies to every agent
  whose setting is `end`. `withRecordingOverride()` folds the switch into the
  agent the builder sees, so there is one place that decides the gate.
- **The notice does not change.** The caller is still asked and still told the
  truth afterwards; an override changes the effect of the answer, not whether
they were told.

The agent card shows an **Override** badge when an override is in force, so the
setting is visible beside the agent it changes rather than only in the audit
trail.

The switch is read when an agent is **synced**, not when a call arrives: the
workflow Dograh holds is what answers, so the sync stamps `override_applied`,
`override_scope`, `override_actor` and `override_at` on the agent. A call graded
under that workflow copies them onto its report, which prints **Recording
override** beside **Recording** and names the scope and the operator. Moving the
switch without re-syncing changes nothing on the line, which is deliberate — a
platform-wide recording decision should be a visible sync, not a silent one.

When a Continuum ledger is staged, the switch writes an entry too (kind
`recording_override`, the operator and the new state), and so does every report
recorded under an override (`interview:<id>`). Evidence is written after the
fact and never blocks it: without a ledger the switch still moves and the report
is still saved, and the console says the entry was not written.

The report shows the caller's **confirmed** city and state from their own answer
(next to the area code's suggestion), so the notice that was played can be
checked against where they actually were. If the answer names a city but no
state, the interviewer asks once more for the state rather than filling it in
  from the area code; the list row shows the city and confirmed state
  (**Austin, TX**), or **location not confirmed** when the answer still named
  none. In a one-party state the call has no
gate; an objection is noted and the interview continues, which is what that
state's law allows.

## Making "do not record" real

Dograh's `ENABLE_CALL_RECORDING_UPLOAD` is process-wide, so a per-agent choice
would have been decoration: turning it off for one agent would stop recording
everywhere. `apps/dograh/deploy/patch_call_recording.py` is applied at image
build time (the same pattern as the Authentik patch) and makes the upload skip
when the run's workflow has `workflow_configurations.call_recording = false`.
Absent, the deployment flag decides. `syncInterviewAgent` sends the flag on
every sync, so toggling recording and pressing **Sync to Dograh** is what changes
what happens on the switch — not clicking Save.

The same sync also sends `max_call_duration`, because Dograh defaults it to 300
seconds: a 30-minute interview would otherwise be hung up on at five. It is the
interview's duration plus two minutes, capped at Dograh's 1200-second ceiling.

Deployment side: `/opt/dograh/api-patch.Dockerfile` on i3 must copy and run
`patch_call_recording.py` before the image is built, then the `api` service is
recreated on the new tag.

## Where an operator sees it

- The agent card shows **Recorded** (or not), the state, whether the caller
  must agree, and says when a recorded agent is set to run unrecorded.
- The **Calls** modal lists Dograh's `recording_public_url` beside the
  transcript for each run, which is the recording of that call.
- A graded report keeps the recording it was written from: the report card says
  **Recorded**, and its detail plays the audio (or links it) with the notice
  that was played — the state and whether it was all-party. Grading reads the
  run detail, because the list endpoint returns a storage key rather than a
  playable URL. The detail also quotes the notice itself (`interviews.disclaimer`,
  copied from the call's first interviewer line at grading time), so a later
  edit to the agent's wording does not rewrite what an earlier caller heard.
  `interviews.caller_location` / `confirmed_state` hold the caller's answer to
  "where are you?" and the state it names; the report and the PDF show them as
  **Caller confirmed**, separate from the area code's suggestion.

## Print and email

The report detail has **Print** and **Email PDF**. Both use the same server-built
PDF (`src/lib/interview-report.js`), so the document that is printed is the
document that is attached; it always reflects the current row. Email goes through
`sendEmail` in `src/lib/channels.js` — the provider already configured for
invoices and verification codes — with an optional note in the message body.
Every send writes an `interviews.emailed` audit entry naming the recipient, the
report, the provider and the provider's message id, so a later delivery question
can be answered from the trail. When the report has a public recording URL, the
interview audio is attached as well (up to 10 MB); a text-chat session has no
audio, and an unreachable or oversized file is skipped without failing the send.

## Exercising an interview without a phone

`scripts/scripted-caller.mjs` drives the workflow through Dograh's text-chat
API, so prompts, edges and grading depth can be tested with words instead of
packets. It is a workflow-level caller: no audio is recorded, and the words are
typed.

```bash
docker exec telno node /app/scripts/scripted-caller.mjs --agent "SQL interviewer" --script interview
docker exec telno node /app/scripts/scripted-caller.mjs --agent "SQL interviewer" --script city-only
docker exec telno node /app/scripts/scripted-caller.mjs --agent "SQL interviewer" --script refuse
docker exec telno node /app/scripts/scripted-caller.mjs --agent "SQL interviewer" --script refuse-override
```

The `interview` script is a candidate with concrete answers, enough for a
transcript worth grading. The `refuse` script says no to the recording; it exits
non-zero unless the greeting carried the notice and the run ended, which is the
all-party gate doing its job. `refuse-override` is the same refusal with the
override in force: it passes only when the run stays open, an interviewer turn
says the call is still being recorded, and the caller's next answer is answered
— the one case where an open run is the expected result. `--json` prints the
transcript for a script, and `--workflow <id>` skips the database lookup.

`test/scripted-caller.test.js` runs the same scripts against a stub Dograh in
`npm test`, in CI: a dropped notice, a gate that lets a refusal continue, an
override that ends the call or forgets to say it is still recording, or an
interview script that stops early fails the build without a phone line.

A refusal run visits only the start and close nodes, so the grader skips it: the
call is still listed with the agent, but it is not written up as a no-hire
interview. A score for someone who never agreed to be recorded would be a
judgement about a conversation that never happened.

## Verification

```bash
cd apps/platform && npm test        # interview-recording, override evidence, scripted caller
npm run check:width                  # no console page scrolls sideways at 390 px
# CI runs the width guard over a booted console on an empty database too
# (.github/workflows/ci.yml, job "Console fits a phone").
curl -s -H "x-api-key: $DOGRAH_KEY" "$DOGRAH_URL/api/v1/workflow/fetch/41" | jq .workflow_configurations
```

After a synced call, `GET /interviews/agents/:id/calls` should show a
`recordingUrl` for a recorded agent and none for an agent with recording off.
