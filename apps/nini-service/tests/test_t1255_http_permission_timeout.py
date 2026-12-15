"""T1212 — HTTP path: what happens when `auto_approve` is off and nobody clicks?

The card worried about two 120 s clocks racing (the ACP bridge's
`--permission-timeout` vs `--prompt-timeout`; T1142 already made permission
strictly shorter there, with `packages/nini-acp-bridge/tests/test_approval_timeout.py`).
The HTTP/core path was explicitly **unverified**: does a dialog nobody answers
turn into `turn.finished(reason=error)` or into a distinguishable decision?

This test answers it on the real core runtime over HTTP: a `write` ask outside
the workspace, nobody answers, the permission waiter times out ->
`permission.resolved {decision:"deny", by:"system", reason:"timeout"}` and the
turn finishes `completed` (the tool result is `denied` / `permission denied`),
not a generic `error`. So a guest sees "waiting for approval → denied", not
"the daemon broke".
"""

from __future__ import annotations

import asyncio
import time
from pathlib import Path
from typing import Any

import httpx
from live_server import LiveServer
from nini_core import EchoProvider
from nini_core.api import SqliteRuntime
from nini_service.app import create_app
from nini_service.config import Settings


def _script(target: Path) -> list[Any]:
    from nini_core.provider.echo import call, text_turn, tool_turn

    return [
        tool_turn(call("write", {"path": str(target), "content": "nobody answered"})),
        text_turn("done"),
    ]


def test_http_permission_timeout_is_a_system_deny_not_a_turn_error(
    workspace: Path, tmp_path: Path
) -> None:
    async def scenario() -> None:
        home = tmp_path / "home"
        home.mkdir()
        target = tmp_path / "outside.txt"
        runtime = SqliteRuntime(
            db_path=tmp_path / "core.db",
            workspace=workspace,
            provider=EchoProvider(_script(target)),
            permission_timeout=0.3,
        )
        app = create_app(
            settings=Settings(home=home, workspace=workspace, watch_files=False, e2e="off"),
            runtime=runtime,
        )
        server = LiveServer(app).start()
        try:
            async with httpx.AsyncClient(
                base_url=server.http, headers=server.headers, timeout=15
            ) as api:
                session = (await api.post("/api/sessions", json={"title": "timeout"})).json()
                prompt = await api.post(
                    f"/api/sessions/{session['id']}/prompt", json={"text": "write it"}
                )
                assert prompt.status_code == 200, prompt.text

                deadline = time.monotonic() + 10
                events: list[dict[str, Any]] = []
                while time.monotonic() < deadline:
                    events = await runtime.replay(0)
                    if any(e.get("type") == "turn.finished" for e in events):
                        break
                    await asyncio.sleep(0.05)
                types = [e.get("type") for e in events]
                assert "permission.requested" in types, types
                assert "turn.finished" in types, types

                requested = next(e for e in events if e.get("type") == "permission.requested")
                request_id = requested["data"]["request"]["id"]
                resolved = [
                    e
                    for e in events
                    if e.get("type") == "permission.resolved"
                    and e["data"].get("request_id") == request_id
                ]
                assert len(resolved) == 1, resolved
                assert resolved[0]["data"]["decision"] == "deny", resolved[0]
                assert resolved[0]["data"]["by"] == "system", resolved[0]
                assert resolved[0]["data"]["reason"] == "timeout", resolved[0]

                tool_results = [e for e in events if e.get("type") == "tool.result"]
                assert tool_results, types
                assert tool_results[-1]["data"]["status"] == "denied", tool_results[-1]
                assert tool_results[-1]["data"]["error"] == "permission denied"

                finished = next(e for e in events if e.get("type") == "turn.finished")
                assert finished["data"]["reason"] == "completed", finished
                assert finished["data"]["reason"] != "error"

                # The lazy sweep settled the row: no pending approval is left.
                pending = (
                    await api.get("/api/permissions", params={"session": session["id"]})
                ).json()
                assert pending["items"] == [], pending
                assert not target.exists()
        finally:
            server.stop()

    asyncio.run(scenario())
