"""Carry a short reason on the handoff leg, so extension 103 is not dialled blind.

Dograh's static transfer tool takes no arguments (`tool_to_function_schema`
empties `config.parameters`), and its ARI provider originates the destination
channel with no caller ID, so the person who picks up sees the platform's own
number and no name — they start cold.

This patch, applied at build time on top of the published image (the same
pattern as `patch_dograh_auth.py`), lets a static transfer take one `reason`
argument from the model, renders it together with the caller's number as the
caller ID of the originated channel, and also sets `TELNO_TRANSFER_REASON` on
that channel so the dialplan or console can read it.

It also tells the Telno platform that a handoff happened, with the same reason
and the caller's number, so the team's console lists what the call was about
and who was on the line. That call is best effort and off the call path: a
platform that is down or unconfigured never delays or breaks a transfer.

Everything else is untouched: a transfer that passes no reason behaves exactly
as before, and the other parameters stay hidden from the model.
"""

from pathlib import Path

SCHEMA = Path("/app/api/services/workflow/tools/custom_tool.py")
HANDLER = Path("/app/api/services/workflow/pipecat_engine_custom_tools.py")
PROVIDER = Path("/app/api/services/telephony/providers/ari/provider.py")

# ---------------------------------------------------------------- 1. schema ---
text = SCHEMA.read_text()
anchor = (
    "    if (\n"
    '        definition.get("type") == "transfer_call"\n'
    '        and config.get("destination_source", "static") != "dynamic"\n'
    "    ):\n"
    "        parameters = []\n"
)
if anchor not in text:
    raise SystemExit("custom_tool.py: static transfer branch not found — image changed")
if "Telno: a static transfer still takes a short reason" not in text:
    text = text.replace(
        anchor,
        "    if (\n"
        '        definition.get("type") == "transfer_call"\n'
        '        and config.get("destination_source", "static") != "dynamic"\n'
        "    ):\n"
        "        # Telno: a static transfer still takes a short reason from the\n"
        "        # model, which rides on the handoff leg's caller ID. Every other\n"
        "        # configured parameter stays hidden, as before.\n"
        '        parameters = [p for p in parameters if p.get("name") == "reason"]\n',
        1,
    )
    SCHEMA.write_text(text)
    print("custom_tool.py: static transfers may pass a reason")
else:
    print("custom_tool.py: already patched")

# --------------------------------------------------------------- 2. handler ---
text = HANDLER.read_text()
anchor = (
    "                    transfer_result = await provider.transfer_call(\n"
    "                        destination=destination,\n"
    "                        transfer_id=transfer_id,\n"
    "                        conference_name=conference_name,\n"
    "                        timeout=timeout_seconds,\n"
)
if anchor not in text:
    raise SystemExit("pipecat_engine_custom_tools.py: transfer call not found — image changed")
if "_transfer_reason(" not in text:
    text = text.replace(
        anchor,
        "                    _notify_transfer(\n"
        "                        workflow_run=workflow_run,\n"
        "                        arguments=function_call_params.arguments or {},\n"
        "                    )\n"
        + anchor
        + "                        caller_id=_transfer_caller_id(\n"
        "                            workflow_run=workflow_run,\n"
        "                            arguments=function_call_params.arguments or {},\n"
        "                        ),\n"
        "                        transfer_reason=_transfer_reason(\n"
        "                            function_call_params.arguments or {}\n"
        "                        ),\n",
        1,
    )
    text += '''

def _transfer_reason(arguments) -> str:
    """The model's one-line reason for the handoff, cleaned for a handset."""
    return " ".join(str((arguments or {}).get("reason") or "").split())[:120]


def _caller_number(workflow_run) -> str:
    """The caller's own number, which Dograh keeps on the run's context."""
    for source in (
        getattr(workflow_run, "initial_context", None),
        getattr(workflow_run, "gathered_context", None),
    ):
        if isinstance(source, dict) and source.get("caller_number"):
            return str(source["caller_number"]).strip()
    return ""


def _transfer_caller_id(*, workflow_run, arguments) -> str:
    """Who is calling and why, as the caller ID of the transfer leg.

    Extension 103 otherwise rings with the platform's own number and no name.
    The reason becomes the display name, clipped to one line between words, and
    the caller's own number rides along so 103 can ring them back.
    """
    number = _caller_number(workflow_run)
    reason = _transfer_reason(arguments) or "Telno caller"
    if len(reason) > 48:
        # A handset shows one short line, and cutting at 48 characters alone
        # left "... about t" on the display. Cut between words instead.
        reason = reason[:48].rsplit(" ", 1)[0].rstrip(" ,.;:-") or reason[:48]
    if not number:
        return f'"{reason}"'
    return f'"{reason}" <{number}>'


def _notify_transfer(*, workflow_run, arguments) -> None:
    """Tell the Telno platform who is being handed over, and why.

    Best effort by design: the transfer is the caller's request and must not
    wait on a console, so this runs in a background thread with a short timeout
    and swallows every failure. Unset configuration means no notice, not an
    error.
    """
    import json
    import os
    import threading
    import urllib.request

    base = str(os.environ.get("TELNO_PLATFORM_URL") or "").rstrip("/")
    key = str(os.environ.get("TELNO_AGENT_KEY") or "")
    if not base or not key:
        return
    payload = json.dumps(
        {
            "reason": _transfer_reason(arguments),
            "phone": _caller_number(workflow_run),
            "callId": str(getattr(workflow_run, "id", "") or ""),
        }
    ).encode()

    def post() -> None:
        try:
            request = urllib.request.Request(
                base + "/api/public/agent/transfers",
                data=payload,
                headers={
                    "Content-Type": "application/json",
                    "X-Telno-Agent-Key": key,
                },
                method="POST",
            )
            urllib.request.urlopen(request, timeout=4).read()
        except Exception:
            pass

    threading.Thread(target=post, daemon=True).start()
'''
    HANDLER.write_text(text)
    print("pipecat_engine_custom_tools.py: transfer reason, caller ID and handoff notice wired")
else:
    print("pipecat_engine_custom_tools.py: already patched")

# --------------------------------------------------------------- 3. provider ---
text = PROVIDER.read_text()
sig_anchor = (
    "    async def transfer_call(\n"
    "        self,\n"
    "        destination: str,\n"
    "        transfer_id: str,\n"
    "        conference_name: str,\n"
    "        timeout: int = 30,\n"
    "        **kwargs: Any,\n"
    "    ) -> Dict[str, Any]:\n"
)
if sig_anchor not in text:
    raise SystemExit("ari/provider.py: transfer_call signature not found — image changed")
changed = False
if "transfer_reason: Optional[str] = None" not in text:
    text = text.replace(
        sig_anchor,
        "    async def transfer_call(\n"
        "        self,\n"
        "        destination: str,\n"
        "        transfer_id: str,\n"
        "        conference_name: str,\n"
        "        timeout: int = 30,\n"
        "        caller_id: Optional[str] = None,\n"
        "        transfer_reason: Optional[str] = None,\n"
        "        **kwargs: Any,\n"
        "    ) -> Dict[str, Any]:\n",
        1,
    )
    changed = True

params_anchor = (
    "            params = {\n"
    '                "endpoint": dial_string,\n'
    '                "app": self.stasis_app_name,\n'
    '                "appArgs": app_args,\n'
    '                "timeout": timeout,  # Keep timeout for transfer calls\n'
    "            }\n"
)
if params_anchor not in text:
    raise SystemExit("ari/provider.py: transfer params not found — image changed")
if "TELNO_TRANSFER_REASON" not in text:
    text = text.replace(
        params_anchor,
        "            params = {\n"
        '                "endpoint": dial_string,\n'
        '                "app": self.stasis_app_name,\n'
        '                "appArgs": app_args,\n'
        '                "timeout": timeout,  # Keep timeout for transfer calls\n'
        "            }\n"
        "            # The handoff leg carries the caller and the reason, so the\n"
        "            # extension that answers knows what the call is about.\n"
        "            if caller_id:\n"
        '                params["callerId"] = caller_id\n'
        "            if transfer_reason:\n"
        '                params["variables"] = json.dumps(\n'
        '                    {"TELNO_TRANSFER_REASON": transfer_reason}\n'
        "                )\n",
        1,
    )
    changed = True

if changed:
    PROVIDER.write_text(text)
    print("ari/provider.py: caller ID and reason set on the transfer leg")
else:
    print("ari/provider.py: already patched")
