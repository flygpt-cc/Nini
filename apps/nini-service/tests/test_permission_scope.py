"""HTTP surface of contract §23 (approval scopes) and §24 (tool-round budget).

The core engine is covered in `packages/nini-core/tests/test_permission.py`; these
tests pin the *service* half of the contract: the request body accepts
``scope``/``tool``, an illegal scope is a 422, the decision echoes what was
granted, and — end to end over real HTTP + a scripted provider — one ``turn``
answer really stops the second and third dialog from ever being published.
"""

from __future__ import annotations

import asyncio
import time

import httpx
from nini_core import EchoProvider, call, text_turn, tool_turn


async def _wait_for(condition, timeout: float = 10.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await condition():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition never became true")


def _pin_dialog_path(runtime) -> None:
    """These tests pin the **dialog** half of §23.

    Writing inside the session's own project tree is auto-allowed since
    2026-12-09 (by=policy, scope=workspace), so a scripted `write` would never
    ask; the approval flow is exercised with that policy switched off, exactly
    like a write outside the project.
    """
    runtime.agent.PATH_WRITERS = frozenset()


async def _replay(runtime, kind: str) -> list[dict]:
    events = await runtime.replay(0)
    return [item["data"] for item in events if item.get("type") == kind]


# --------------------------------------------------------------- /api/info
def test_info_advertises_permission_scope(client) -> None:
    capabilities = client.get("/api/info").json()["capabilities"]
    assert "permission.scope" in capabilities


# --------------------------------------------------------------- request body
def test_invalid_scope_is_422(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "scope"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "write", title="write: a.txt"
            )
            bad = await api.post(
                f"/api/permissions/{request.id}",
                json={"decision": "allow", "scope": "forever"},
            )
            assert bad.status_code == 422
            assert bad.json()["code"] == "validation_error"
            # The request is still pending: a rejected body must not decide anything.
            events = await live.app.state.runtime.replay(0)
            assert not [e for e in events if e["type"] == "permission.resolved"]

    asyncio.run(scenario())


def test_allow_echoes_scope_and_tool(live) -> None:
    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "echo"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "write", title="write: a.txt"
            )
            allowed = await api.post(
                f"/api/permissions/{request.id}",
                json={"decision": "allow", "scope": "turn", "tool": "*"},
            )
            assert allowed.status_code == 200
            body = allowed.json()
            assert body["decision"] == "allow"
            assert body["scope"] == "turn"
            assert body["tool"] == "*"

            resolved = await _replay(live.app.state.runtime, "permission.resolved")
            assert resolved[-1]["scope"] == "turn"
            assert resolved[-1]["tool"] == "*"
            assert resolved[-1]["by"] == "cli"

    asyncio.run(scenario())


def test_deny_does_not_echo_a_scope(live) -> None:
    """A refusal grants nothing, so the response must not claim a standing scope."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "deny"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "bash", title="bash: rm -rf build"
            )
            denied = await api.post(
                f"/api/permissions/{request.id}",
                json={"decision": "deny", "scope": "session"},
            )
            assert denied.status_code == 200
            assert denied.json()["decision"] == "deny"
            assert denied.json()["scope"] == "once"

    asyncio.run(scenario())


# ------------------------------------------------- end to end over real HTTP
def _script_writes(count: int) -> list:
    return [
        tool_turn(call("write", {"path": f"n{index}.txt", "content": str(index)}))
        for index in range(count)
    ] + [text_turn("done")]


async def _drive_writes(server, *, answers: list[dict]) -> dict:
    """Prompt once with a script that writes `len(answers)`+ files.

    Each ``answers`` entry is the body used for the next ``permission.requested``
    (``{"decision": ..., "scope": ..., "tool": ...}``). Returns the event counts
    plus the workspace.
    """
    runtime = server.app.state.runtime
    async with httpx.AsyncClient(base_url=server.http, headers=server.headers, timeout=30) as api:
        session = (await api.post("/api/sessions", json={"title": "scope e2e"})).json()
        message_id = (
            await api.post(f"/api/sessions/{session['id']}/prompt", json={"text": "write them"})
        ).json()["message_id"]
        assert message_id

        seen: list[str] = []
        for answer in answers:
            await _wait_for(
                lambda: _pending_request_ids(runtime, session["id"], seen), timeout=15.0
            )
            request_id = (await _pending_request_ids(runtime, session["id"], seen))[0]
            seen.append(request_id)
            response = await api.post(f"/api/permissions/{request_id}", json=answer)
            assert response.status_code == 200, response.text

        # No further dialog may show up before the turn ends.
        await _wait_for(lambda: _idle(api, session["id"]), timeout=30.0)
        events = await runtime.replay(0)

    return {
        "session": session["id"],
        "events": events,
        "requested": [e["data"] for e in events if e["type"] == "permission.requested"],
        "resolved": [e["data"] for e in events if e["type"] == "permission.resolved"],
        "completed": [e["data"] for e in events if e["type"] == "message.completed"],
    }


async def _pending_request_ids(runtime, session_id: str, already: list[str]) -> list[str]:
    rows = await runtime.pending_permissions(session_id)
    return [row["id"] for row in rows if row["id"] not in already]


async def _idle(api: httpx.AsyncClient, session_id: str) -> bool:
    data = (await api.get(f"/api/sessions/{session_id}")).json()
    return data.get("status") == "idle"


def test_turn_scope_stops_repeat_dialogs_in_one_turn(workspace, core_live) -> None:
    """The reported defect: three writes used to mean three (or more) dialogs."""
    core_live.app.state.runtime.agent.provider = EchoProvider(_script_writes(3))
    _pin_dialog_path(core_live.app.state.runtime)

    result = asyncio.run(_drive_writes(core_live, answers=[{"decision": "allow", "scope": "turn"}]))

    assert len(result["requested"]) == 1, result["requested"]
    policy = [item for item in result["resolved"] if item["by"] == "policy"]
    assert len(policy) == 2
    assert all(item["scope"] == "turn" and item["tool"] == "write" for item in policy)
    for index in range(3):
        assert (workspace / f"n{index}.txt").read_text() == str(index)


def test_session_scope_survives_the_next_turn(workspace, core_live) -> None:
    """`session` means the whole session: a *new* prompt must not ask again."""
    runtime = core_live.app.state.runtime
    _pin_dialog_path(runtime)
    runtime.agent.provider = EchoProvider(_script_writes(1) + _script_writes(1))

    first = asyncio.run(
        _drive_writes(core_live, answers=[{"decision": "allow", "scope": "session"}])
    )
    assert len(first["requested"]) == 1

    # Second prompt in the same session: the grant outlives the turn.
    async def second_prompt() -> None:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=30
        ) as api:
            await api.post(f"/api/sessions/{first['session']}/prompt", json={"text": "one more"})
            await _wait_for(lambda: _idle(api, first["session"]), timeout=30.0)

    asyncio.run(second_prompt())
    events = asyncio.run(runtime.replay(0))
    requested = [e["data"] for e in events if e["type"] == "permission.requested"]
    assert len(requested) == 1, "a session grant must not ask again on the next prompt"
    assert (workspace / "n0.txt").read_text() == "0"


def test_turn_scope_does_not_leak_into_the_next_turn(workspace, core_live) -> None:
    runtime = core_live.app.state.runtime
    _pin_dialog_path(runtime)
    runtime.agent.provider = EchoProvider(_script_writes(1) + _script_writes(1))

    first = asyncio.run(_drive_writes(core_live, answers=[{"decision": "allow", "scope": "turn"}]))
    assert len(first["requested"]) == 1

    async def second_prompt() -> int:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=30
        ) as api:
            await api.post(f"/api/sessions/{first['session']}/prompt", json={"text": "one more"})
            # The new turn must ask again: the turn grant died with the last turn.
            await _wait_for(
                lambda: _pending_request_ids(runtime, first["session"], []), timeout=15.0
            )
            pending = await _pending_request_ids(runtime, first["session"], [])
            response = await api.post(f"/api/permissions/{pending[0]}", json={"decision": "deny"})
            assert response.status_code == 200
            await _wait_for(lambda: _idle(api, first["session"]), timeout=30.0)
            return len(pending)

    assert asyncio.run(second_prompt()) == 1


def test_max_iterations_is_reported_on_message_completed(core_live, monkeypatch) -> None:
    """§24: the budget is reported, not turned into a bare `error` event."""
    runtime = core_live.app.state.runtime
    _pin_dialog_path(runtime)
    session = asyncio.run(runtime.create_session(title="limit"))
    # §34: the interval only becomes the end of the turn once auto-continue is off.
    runtime.agent.max_iterations = 2
    runtime.agent.max_auto_continues = 0
    runtime.agent.provider = EchoProvider(_script_writes(3))

    async def run() -> None:
        async with httpx.AsyncClient(
            base_url=core_live.http, headers=core_live.headers, timeout=30
        ) as api:
            await api.post(f"/api/sessions/{session.id}/prompt", json={"text": "three files"})
            await _wait_for(lambda: _pending_request_ids(runtime, session.id, []), timeout=15.0)
            pending = await _pending_request_ids(runtime, session.id, [])
            await api.post(
                f"/api/permissions/{pending[0]}",
                json={"decision": "allow", "scope": "turn"},
            )

            async def settled() -> bool:
                # The session flips to idle the moment the last assistant message
                # completes; `turn.finished` is published (and persisted for
                # replay) right after. Waiting only on idle made this test fail
                # on slow CI runners with an empty `finished` list.
                if not await _idle(api, session.id):
                    return False
                return bool(await _replay(runtime, "turn.finished"))

            await _wait_for(settled, timeout=30.0)
            events = await runtime.replay(0)
            completed = [e["data"] for e in events if e["type"] == "message.completed"]
            limits = [item for item in completed if item.get("error") == "checkpoint_exhausted"]
            assert len(limits) == 1
            assert limits[0]["iterations"] == 2
            # The turn reports itself, and never as a bare `error` event.
            finished = [e["data"] for e in events if e["type"] == "turn.finished"]
            assert finished[-1]["reason"] == "checkpoint_exhausted"
            assert not [e for e in events if e["type"] == "error"]

    asyncio.run(run())


def test_allow_without_tool_echoes_the_requested_tool(live) -> None:
    """`tool` omitted = "this request's own tool"; the echo must say which one."""

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "implicit"})).json()
            request = await live.app.state.runtime.create_permission(
                session["id"], "edit", title="edit: a.py"
            )
            allowed = await api.post(
                f"/api/permissions/{request.id}",
                json={"decision": "allow", "scope": "turn"},
            )
            assert allowed.json()["tool"] == "edit"
            assert allowed.json()["scope"] == "turn"

    asyncio.run(scenario())
