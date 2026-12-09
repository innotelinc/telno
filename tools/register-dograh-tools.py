#!/usr/bin/env python3
"""Register the Telno starter tool pack in a running Dograh deployment.

Run this *inside* the Dograh API container, where the application models and
database client already exist:

    docker cp tools/dograh-tools.json dograh-api-1:/tmp/
    docker cp tools/register-dograh-tools.py dograh-api-1:/tmp/
    docker exec dograh-api-1 python /tmp/register-dograh-tools.py --apply --verify

What it does:

  * validates every entry in the pack against Dograh's own
    ``CreateToolRequest`` schema before touching the database;
  * creates the tools that do not exist yet in the organization, matching by
    name, so a re-run is a no-op;
  * for a tool with ``attach_to_nodes``, adds its UUID to those nodes'
    ``tool_uuids`` and publishes a new workflow version, because a tool that
    is not listed on a node is never offered to the model. The pack lists the
    start node as well as the interview node on purpose: switching from the
    start edge applies the next node's prompt but leaves the model holding
    the start node's tools, so an interview-only attachment is invisible to
    the model;
  * applies ``node_prompt_additions`` to those nodes' prompts inside a marker
    block, so the model is told when to reach for each tool. A node can list a
    tool and still refuse to use it if its prompt reads as a closed role (a
    mock interviewer saying "I am unable to transfer you");
  * reads ``secret_headers`` values from the container's environment, so a key
    is stored in the tool definition without ever entering this repository;
  * with ``--verify``, executes every HTTP tool through the same
    ``execute_http_tool`` path a live call uses and prints a trimmed response.

Without ``--apply`` it only validates and reports what would change.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from copy import deepcopy
from datetime import UTC, datetime

from sqlalchemy import func, select

from api.db import db_client
from api.db.models import ToolModel, WorkflowDefinitionModel, WorkflowModel
from api.schemas.tool import CreateToolRequest
from api.services.workflow.tools.custom_tool import (
    custom_tool_function_name,
    execute_http_tool,
)


def load_pack(path: str) -> dict:
    with open(path, encoding="utf-8") as handle:
        pack = json.load(handle)
    pack.setdefault("organization_id", 1)
    pack.setdefault("created_by", 1)
    if not pack.get("tools"):
        raise SystemExit("pack has no tools")
    return pack


def validate(pack: dict) -> list[dict]:
    """Validate every tool and return the request-shaped entries."""
    checked = []
    for entry in pack["tools"]:
        request = CreateToolRequest.model_validate(
            {
                "name": entry["name"],
                "description": entry.get("description"),
                "category": entry.get("category", entry["definition"]["type"]),
                "icon": entry.get("icon"),
                "icon_color": entry.get("icon_color"),
                "definition": entry["definition"],
            }
        )
        definition = request.definition.model_dump()
        # A header value that must not live in this committed pack (the agent
        # key) is named here and read from the container's environment when the
        # tool is registered. The value lands in the Dograh database, not git.
        secret_headers = entry.get("secret_headers") or {}
        if secret_headers:
            config = definition.setdefault("config", {})
            headers = dict(config.get("headers") or {})
            for header, env_name in secret_headers.items():
                value = os.environ.get(env_name, "")
                if not value:
                    raise SystemExit(
                        f"{entry['name']}: {env_name} is required to register {header}"
                    )
                headers[header] = value
            config["headers"] = headers
        checked.append(
            {
                "name": request.name,
                "description": request.description,
                "category": request.category,
                "icon": request.icon,
                "icon_color": request.icon_color,
                "definition": definition,
                "attach_to_nodes": entry.get("attach_to_nodes") or [],
                "verify_args": entry.get("verify_args") or {},
                "verify": entry.get("verify", True),
                "function_name": custom_tool_function_name(request.name),
            }
        )
    return checked


async def existing_tools(organization_id: int) -> dict[str, ToolModel]:
    async with db_client.async_session() as session:
        rows = (
            await session.execute(
                select(ToolModel).where(
                    ToolModel.organization_id == organization_id,
                    ToolModel.status != "archived",
                )
            )
        ).scalars()
        return {tool.name: tool for tool in rows}


async def create_missing(
    entries: list[dict], organization_id: int, user_id: int
) -> dict[str, ToolModel]:
    tools = await existing_tools(organization_id)
    for entry in entries:
        if entry["name"] in tools:
            existing = tools[entry["name"]]
            # The pack is the source of truth: a description or definition that
            # changed here (a new argument, a new destination) has to reach the
            # tool the model actually calls, not just the file in git.
            current = existing.definition or {}
            if current != entry["definition"]:
                await db_client.update_tool(
                    existing.tool_uuid,
                    organization_id,
                    definition=entry["definition"],
                )
                print(f"~ {entry['name']}: updated definition")
            else:
                print(f"= {entry['name']}: exists ({existing.tool_uuid})")
            continue
        tool = await db_client.create_tool(
            organization_id=organization_id,
            user_id=user_id,
            name=entry["name"],
            definition=entry["definition"],
            category=entry["category"],
            description=entry["description"],
            icon=entry["icon"],
            icon_color=entry["icon_color"],
        )
        tools[entry["name"]] = tool
        print(f"+ {entry['name']}: created ({tool.tool_uuid})")
    return tools


PROMPT_START = "<!-- telno-tools:start -->"
PROMPT_END = "<!-- telno-tools:end -->"


def apply_prompt_addition(prompt: str, text: str) -> str:
    """Set one node's tool guidance, replacing an earlier copy in place.

    It goes first, not last: a node prompt that begins with a closed role and
    a list of absolute rules ("your very next turn must be only this
    question") outvoted a closing paragraph, and the model answered a caller
    who asked for a person with the next interview question instead.
    """
    block = f"{PROMPT_START}\n{text.strip()}\n{PROMPT_END}"
    current = prompt or ""
    start = current.find(PROMPT_START)
    if start >= 0:
        end = current.find(PROMPT_END, start)
        if end >= 0:
            return block + current[end + len(PROMPT_END) :]
        return block
    return f"{block}\n\n{current.lstrip()}" if current.strip() else block


async def attach_to_workflow(
    workflow_id: int,
    entries: list[dict],
    tools: dict[str, ToolModel],
    prompt_additions: dict[str, str] | None = None,
) -> None:
    """Add each attached tool to its node, publishing a new version if needed."""
    wanted: dict[str, list[str]] = {}
    for entry in entries:
        if entry["attach_to_nodes"] and entry["name"] in tools:
            wanted[tools[entry["name"]].tool_uuid] = entry["attach_to_nodes"]
    additions = prompt_additions or {}
    if not wanted and not additions:
        return

    async with db_client.async_session() as session:
        workflow = (
            await session.execute(
                select(WorkflowModel).where(WorkflowModel.id == workflow_id)
            )
        ).scalars().first()
        if workflow is None:
            raise SystemExit(f"workflow {workflow_id} not found")
        if not workflow.released_definition_id:
            raise SystemExit(f"workflow {workflow_id} has no published definition")

        released = await session.get(
            WorkflowDefinitionModel, workflow.released_definition_id
        )
        if released is None:
            raise SystemExit(
                f"published definition {workflow.released_definition_id} not found"
            )
        graph = deepcopy(released.workflow_json)
        changed = False
        for node in graph.get("nodes", []):
            data = node.setdefault("data", {})
            current = list(data.get("tool_uuids") or [])
            node_ids = {node.get("id")}
            for tool_uuid, target_nodes in wanted.items():
                if node_ids.intersection(target_nodes) and tool_uuid not in current:
                    current.append(tool_uuid)
                    changed = True
            if current:
                data["tool_uuids"] = current
            if node.get("id") in additions:
                updated = apply_prompt_addition(
                    data.get("prompt") or "", additions[node["id"]]
                )
                if updated != (data.get("prompt") or ""):
                    data["prompt"] = updated
                    changed = True

        if not changed:
            print(f"= workflow {workflow_id}: tools already attached")
            return

        next_version = (
            await session.execute(
                select(func.max(WorkflowDefinitionModel.version_number)).where(
                    WorkflowDefinitionModel.workflow_id == workflow_id
                )
            )
        ).scalar() or 0

        released_id = released.id
        released.status = "archived"
        released.is_current = False
        published = WorkflowDefinitionModel(
            workflow_id=workflow_id,
            workflow_json=graph,
            status="published",
            is_current=True,
            version_number=next_version + 1,
            published_at=datetime.now(UTC),
            workflow_configurations=deepcopy(released.workflow_configurations),
            template_context_variables=deepcopy(released.template_context_variables),
            extra_metadata={
                **deepcopy(released.extra_metadata or {}),
                "telno_tool_pack": True,
            },
        )
        session.add(published)
        await session.flush()
        published_id = published.id

        workflow.released_definition_id = published_id
        workflow.workflow_definition = graph
        await session.commit()
        print(
            f"+ workflow {workflow_id}: published version {published_id} "
            f"(was {released_id}) with tools attached to "
            f"{', '.join(sorted({n for ids in wanted.values() for n in ids}))}"
        )


def trim(data, limit: int = 500) -> str:
    if data is None:
        return "null"
    text = json.dumps(data, ensure_ascii=False)
    return text if len(text) <= limit else text[:limit] + "…"


async def verify(
    entries: list[dict], tools: dict[str, ToolModel], organization_id: int
) -> int:
    failures = 0
    for entry in entries:
        if entry["category"] != "http_api":
            continue
        if not entry.get("verify", True):
            print(f"- {entry['name']}: skipped (write tool)")
            continue
        tool = tools.get(entry["name"])
        if tool is None:
            failures += 1
            print(f"! {entry['name']}: missing, cannot verify")
            continue
        result = await execute_http_tool(
            tool,
            dict(entry["verify_args"]),
            organization_id=organization_id,
        )
        ok = result.get("status") == "success"
        if not ok:
            failures += 1
        print(
            f"{'✓' if ok else '✗'} {entry['name']}: "
            f"{result.get('status')} {result.get('status_code') or ''} "
            f"{trim(result.get('data'))}"
        )
        if not ok and result.get("error"):
            print(f"    error: {result['error']}")
    return failures


async def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--pack", default="/tmp/dograh-tools.json", help="path to the tool pack JSON"
    )
    parser.add_argument(
        "--apply", action="store_true", help="create tools and attach them"
    )
    parser.add_argument(
        "--verify", action="store_true", help="execute the HTTP tools once"
    )
    args = parser.parse_args()

    pack = load_pack(args.pack)
    organization_id = int(pack["organization_id"])
    entries = validate(pack)
    print(
        f"pack: {len(entries)} tools for organization {organization_id} "
        f"({', '.join(e['function_name'] for e in entries)})"
    )

    if not args.apply:
        for entry in entries:
            nodes = ", ".join(entry["attach_to_nodes"]) or "not attached"
            print(f"  {entry['name']}: would ensure, {nodes}")
        print("dry run: pass --apply to write")
        return 0

    tools = await create_missing(entries, organization_id, int(pack["created_by"]))
    await attach_to_workflow(
        int(pack["workflow_id"]),
        entries,
        tools,
        pack.get("node_prompt_additions") or {},
    )

    if args.verify:
        failures = await verify(entries, tools, organization_id)
        if failures:
            print(f"{failures} tool check(s) failed", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
