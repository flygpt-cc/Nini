"""T1143/T1144 — approval-event delivery for asks the service did not queue itself.

`HostOnlyApprovals` events already carry `host_only` + `requested_by`, and
`SessionScope.delivers` filters those to the triggering guest. An ask announced
by a **runtime** (core ledger or adapter) travels as `{request: {...}}` with no
`host_only` flag — so the same filter never ran and every guest sharing the echo
bucket could see another visitor's dialog.

T1143 closes that in the service: `SessionScope.prepare` derives `host_only` from
`host_only_for_request` (the same judgement the resolve gate uses) and only the
initiator(s) receive it; `host_only: true/false` lands on the connection copy.
T1144 adds the service-level redaction of the guest copy (host paths → relative,
raw tool input / content dropped) while the host keeps the original.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from nini_service.scope import SessionScope
from test_question_author import cards


def _event(request_id: str, *, workspace: str, content: str = "TOP_SECRET") -> dict[str, Any]:
    return {
        "type": "permission.requested",
        "session": "placeholder",
        "data": {
            "request": {
                "id": request_id,
                "tool": "write",
                "title": f"Write {workspace}/src/main.py",
                "payload": {
                    "path": f"{workspace}/src/main.py",
                    "content": content,
                    "command": "cat /etc/passwd",
                    "rawInput": {"path": f"{workspace}/src/main.py"},
                },
            }
        },
    }


def _row(request_id: str, author: Any, *, attributed: bool) -> dict[str, Any]:
    return {
        "id": request_id,
        "session": "",
        "tool": "write",
        "author": author,
        "attributed": attributed,
    }


def test_guest_initiated_ask_only_reaches_its_initiator_and_is_redacted(
    workspace: Path, tmp_path: Path
) -> None:
    host_workspace = str(workspace)

    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            runtime = state["runtime"]

            async def permission_row(request_id: str) -> dict[str, Any] | None:
                return _row(
                    request_id,
                    {"kind": "guest", "id": state["id_a"], "label": "访客 A"},
                    attributed=True,
                )

            runtime.permission_row = permission_row
            event = _event("perm_guest", workspace=host_workspace)
            event["session"] = state["session"]

            host = SessionScope(state["app"].state, None)
            scope_a = SessionScope(state["app"].state, state["a"])
            scope_b = SessionScope(state["app"].state, state["b"])

            # Host sees the original (content intact) with host_only derived true.
            host_copy = await host.prepare(event)
            assert host_copy is not None
            assert host_copy["data"]["host_only"] is True
            assert host_copy["data"]["request"]["payload"]["content"] == "TOP_SECRET"

            # The initiator receives it, with host_only true and the guest copy
            # redacted (no absolute host path, no raw tool input/content).
            a_copy = await scope_a.prepare(event)
            assert a_copy is not None
            assert a_copy["data"]["host_only"] is True
            blob = json.dumps(a_copy, ensure_ascii=False)
            assert "/Users/" not in blob, blob
            assert "TOP_SECRET" not in blob, blob
            assert "/etc/passwd" not in blob, blob
            assert a_copy["data"]["request"]["payload"]["path"] == "src/main.py"

            # Another guest in the same shared echo session gets nothing.
            assert await scope_b.delivers(event) is False
            assert await scope_b.prepare(event) is None

    asyncio.run(scenario())


def test_unattributed_ask_is_host_only_and_hidden_from_every_guest(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            runtime = state["runtime"]

            async def permission_row(request_id: str) -> dict[str, Any] | None:
                return _row(request_id, None, attributed=False)

            runtime.permission_row = permission_row
            event = _event("perm_unattributed", workspace=str(workspace))
            event["session"] = state["session"]
            for key in ("a", "b"):
                scope = SessionScope(state["app"].state, state[key])
                assert await scope.delivers(event) is False
                assert await scope.prepare(event) is None
            host_copy = await SessionScope(state["app"].state, None).prepare(event)
            assert host_copy is not None
            assert host_copy["data"]["host_only"] is True

    asyncio.run(scenario())


def test_host_initiated_ask_is_not_host_only_and_reaches_guests(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            runtime = state["runtime"]

            async def permission_row(request_id: str) -> dict[str, Any] | None:
                return _row(request_id, {"kind": "host"}, attributed=True)

            runtime.permission_row = permission_row
            event = _event("perm_host", workspace=str(workspace))
            event["session"] = state["session"]
            scope_a = SessionScope(state["app"].state, state["a"])
            assert await scope_a.delivers(event) is True
            copy = await scope_a.prepare(event)
            assert copy is not None
            assert copy["data"]["host_only"] is False
            # Still redacted for a guest (T1144 is independent of host_only).
            blob = json.dumps(copy, ensure_ascii=False)
            assert "/Users/" not in blob and "TOP_SECRET" not in blob, blob

    asyncio.run(scenario())


def test_permission_resolved_event_is_shaped_the_same_way(workspace: Path, tmp_path: Path) -> None:
    async def scenario() -> None:
        async with cards(workspace, tmp_path / "home") as state:
            runtime = state["runtime"]

            async def permission_row(request_id: str) -> dict[str, Any] | None:
                return _row(request_id, {"kind": "guest", "id": state["id_a"]}, attributed=True)

            runtime.permission_row = permission_row
            resolved = {
                "type": "permission.resolved",
                "session": state["session"],
                "data": {"request_id": "perm_guest", "decision": "allow", "by": "web"},
            }
            scope_a = SessionScope(state["app"].state, state["a"])
            scope_b = SessionScope(state["app"].state, state["b"])
            assert await scope_a.delivers(resolved) is True
            assert await scope_b.delivers(resolved) is False
            shaped = await scope_a.prepare(resolved)
            assert shaped is not None and shaped["data"]["host_only"] is True

    asyncio.run(scenario())
