"""Let one workflow opt out of call recording.

The published image records every call or none: ENABLE_CALL_RECORDING_UPLOAD is
read once, process-wide. That is the wrong shape for a platform where an
interview may be recorded and a different agent may not — turning it off to
satisfy one agent would silently stop recordings everywhere.

This patch is applied at build time on top of the published image (the same
pattern as patch_dograh_auth.py): the upload is skipped when the run's workflow
has ``workflow_configurations.call_recording = false``. Absent, the deployment
flag decides, so an untouched workflow behaves exactly as before.

The configurations are fetched with ``db_client.get_workflow_run_configurations``
rather than by touching ``workflow_run.definition``. The run row handed to the
finish handler is detached from its session, so a lazy load there raises
DetachedInstanceError — and that exception aborts the artifact upload, losing the
transcript too. A suspended call is a worse bug than the one being fixed.
"""
from pathlib import Path

PATH = Path("/app/api/services/pipecat/event_handlers.py")

HELPER = '''

async def call_recording_enabled(workflow_run_id, organization_id) -> bool:
    """Whether this run's audio may be kept.

    ENABLE_CALL_RECORDING_UPLOAD is the deployment default; a workflow can opt
    out with workflow_configurations.call_recording = false.
    """
    try:
        configurations = await db_client.get_workflow_run_configurations(
            workflow_run_id, organization_id
        )
    except Exception as error:
        logger.warning(
            f"Could not read workflow configurations for run {workflow_run_id}: {error}"
        )
        return True
    if not isinstance(configurations, dict):
        return True
    value = configurations.get("call_recording")
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        return value.strip().lower() not in {"false", "0", "no", "off"}
    if isinstance(value, (int, float)):
        return bool(value)
    return True
'''

text = PATH.read_text()
anchor = "if not ENABLE_CALL_RECORDING_UPLOAD:"
if anchor not in text:
    raise SystemExit("event_handlers.py: recording gate not found — image changed")
if "def call_recording_enabled" not in text:
    text = text.replace(
        anchor,
        "if not ENABLE_CALL_RECORDING_UPLOAD or not await call_recording_enabled(\n"
        "                workflow_run_id, organization_id\n"
        "            ):",
        1,
    )
    text += HELPER
PATH.write_text(text)
print("event_handlers.py: per-workflow call recording gate applied")
