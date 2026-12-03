"""Contract §29 over the real daemon: the "bash … then nothing" defect.

Reproduction (a scripted provider stands in for the model):

1. prompt 1 → the model calls ``bash`` twice and then answers with an *empty*
   assistant message (no text, no tool call). This is the screenshot: the TUI
   sat on "bash · running" with no terminal state.
2. prompt 2 → the model answers nothing at all (no tool call either).

The daemon must, for each of them, publish ``turn.started`` … ``turn.finished``
and leave a visible line in the transcript — over the real HTTP/WS surface, with
the core runtime's own bus (not the in-process stub).
"""

from __future__ import annotations

import asyncio
import json

import httpx
import pytest
import websockets
from live_server import LiveServer
from nini_core import EchoProvider, call, text_turn, tool_turn
from nini_service.app import create_app
from nini_service.config import Settings

EMPTY_ZH = "模型没有返回内容（空响应）。可以重试、换个模型，或把任务拆小一点。"
TOOLS_ONLY_ZH = "本回合只执行了工具，没有文本总结。"


@pytest.fixture
def core_turn_live(workspace, tmp_path, monkeypatch):
    """Real `nini_core` runtime with a scripted provider (offline, deterministic)."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    script = [
        tool_turn(call("bash", {"command": "true"})),
        tool_turn(call("bash", {"command": "echo hello"})),
        [],  # the empty assistant message from the report
        [],  # a turn that answers nothing at all
    ]
    runtime = core_api.SqliteRuntime(
        db_path=tmp_path / "core.db",
        workspace=workspace,
        provider=EchoProvider(script),
        auto_allow={"bash"},
    )
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server, runtime
    finally:
        server.stop()


async def _prompt_and_wait(api, session_id: str, text: str) -> str:
    response = await api.post(f"/api/sessions/{session_id}/prompt", json={"text": text})
    assert response.status_code == 200, response.text
    return response.json()["message_id"]


def _events_of(kind: str, events: list[dict]) -> list[dict]:
    return [event for event in events if event["type"] == kind]


def test_bash_then_empty_assistant_is_visible_and_turns_finish(core_turn_live) -> None:
    live, runtime = core_turn_live

    async def scenario() -> None:
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            session = (await api.post("/api/sessions", json={"title": "bash-void"})).json()
            first = await _prompt_and_wait(api, session["id"], "list the dir")
            # Wait for the first turn to settle in the store before the next one.
            deadline = asyncio.get_running_loop().time() + 10
            while asyncio.get_running_loop().time() < deadline:
                body = (await api.get(f"/api/sessions/{session['id']}")).json()
                if body.get("last_turn") and not runtime.agent.is_running(session["id"]):
                    break
                await asyncio.sleep(0.02)
            second = await _prompt_and_wait(api, session["id"], "and again")
            while asyncio.get_running_loop().time() < deadline:
                if not runtime.agent.is_running(session["id"]) and runtime.last_turn(session["id"]):
                    break
                await asyncio.sleep(0.02)
            detail = (await api.get(f"/api/sessions/{session['id']}")).json()
            messages = (await api.get(f"/api/sessions/{session['id']}/messages")).json()["items"]

        url = f"{live.ws}/ws?since=0&token={live.token}"
        events: list[dict] = []
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 5))
            assert hello["type"] == "server.hello"
            for _ in range(2000):
                try:
                    event = json.loads(await asyncio.wait_for(ws.recv(), 1))
                except TimeoutError:
                    break
                events.append(event)
                if event["type"] == "turn.finished" and event["data"]["message_id"] == second:
                    break

        # --- both turns bracket themselves, in order, with monotonic seq -----
        started = _events_of("turn.started", events)
        finished = _events_of("turn.finished", events)
        assert [event["data"]["message_id"] for event in started] == [first, second]
        assert [event["data"]["message_id"] for event in finished] == [first, second]
        seqs = [event["seq"] for event in events]
        assert seqs == sorted(seqs) and len(set(seqs)) == len(seqs)

        # --- turn 1: two bash rounds, then a silent final answer -------------
        first_finish = finished[0]["data"]
        assert first_finish["reason"] == "completed", "tools ran, the answer was just empty"
        assert first_finish["steps"] == 3
        # `message.completed.message_id` is the *assistant* message; the turn id
        # is the user message, so match the notices in order instead.
        notices = [
            event["data"].get("notice")
            for event in _events_of("message.completed", events)
            if event["data"].get("notice")
        ]
        assert notices == ["tools_only", "empty"]
        bash_results = [event["data"] for event in _events_of("tool.result", events)]
        assert [item["status"] for item in bash_results] == ["completed", "completed"]
        assert all(item["duration_ms"] >= 0 for item in bash_results)

        # --- turn 2: nothing at all → reason "empty" --------------------------
        second_finish = finished[1]["data"]
        assert second_finish["reason"] == "empty"
        assert second_finish["steps"] == 1
        assert "error" not in second_finish

        # Within a turn, `turn.finished` closes everything: the assistant
        # `message.completed` and the `session.updated(idle)` both precede it.
        session_events = [event for event in events if event["session"] == session["id"]]
        for start, finish in zip(started, finished, strict=True):
            window = [
                event for event in session_events if start["seq"] <= event["seq"] <= finish["seq"]
            ]
            assert [event["type"] for event in window].count("turn.finished") == 1
            assert [event["type"] for event in window].count("turn.started") == 1
            completed_seqs = [
                event["seq"] for event in window if event["type"] == "message.completed"
            ]
            assert completed_seqs and max(completed_seqs) < finish["seq"]
            idle_seqs = [
                event["seq"]
                for event in window
                if event["type"] == "session.updated"
                and event["data"]["session"]["status"] == "idle"
            ]
            assert idle_seqs and max(idle_seqs) < finish["seq"]

        # --- the transcript says it, the session is idle, cold start agrees --
        texts = [
            "".join(part.get("text") or "" for part in message.get("parts") or [])
            for message in messages
            if message["role"] == "assistant"
        ]
        assert TOOLS_ONLY_ZH in texts
        assert EMPTY_ZH in texts
        assert detail["status"] == "idle"
        assert detail["last_turn"]["reason"] == "empty"
        assert detail["last_turn"]["steps"] == 1
        assert detail["last_turn"]["finished_at"]
        assert detail["last_turn"]["message_id"] == second
        assert runtime.agent.is_running(session["id"]) is False

    asyncio.run(scenario())


def test_text_turn_end_to_end_carries_steps_and_duration(core_turn_live) -> None:
    """The happy path stays a single, cheap event pair (no regression)."""
    live, runtime = core_turn_live

    async def scenario() -> None:
        runtime.provider._script.clear()  # type: ignore[attr-defined]
        runtime.provider.queue(text_turn("done"))
        async with httpx.AsyncClient(base_url=live.http, headers=live.headers, timeout=10) as api:
            info = (await api.get("/api/info")).json()
            assert "turn.events" in info["capabilities"], "§29 is a runtime capability"
            session = (await api.post("/api/sessions", json={"title": "plain"})).json()
            message_id = await _prompt_and_wait(api, session["id"], "say done")
            deadline = asyncio.get_running_loop().time() + 10
            while asyncio.get_running_loop().time() < deadline:
                if not runtime.agent.is_running(session["id"]):
                    break
                await asyncio.sleep(0.02)
            detail = (await api.get(f"/api/sessions/{session['id']}")).json()

        events = [
            {
                "type": getattr(item, "type", None) or item["type"],
                "seq": getattr(item, "seq", None) or item["seq"],
                "data": getattr(item, "data", None) or item["data"],
            }
            for item in await runtime.replay(0)
        ]
        finished = _events_of("turn.finished", events)
        assert len(finished) == 1
        data = finished[0]["data"]
        assert data["message_id"] == message_id
        assert data["reason"] == "completed"
        assert data["steps"] == 1
        assert isinstance(data["duration_ms"], int)
        assert detail["last_turn"]["reason"] == "completed"
        assert detail["last_turn"]["duration_ms"] >= 0

    asyncio.run(scenario())


def test_session_detail_omits_last_turn_when_the_runtime_lacks_it(client) -> None:
    """Additive: the in-repo stub has no turn model, so the key stays absent."""
    session = client.post("/api/sessions", json={"title": "stub"}).json()
    body = client.get(f"/api/sessions/{session['id']}").json()
    assert body["id"] == session["id"]
    assert "last_turn" not in body
    assert "turn.events" not in client.get("/api/info").json()["capabilities"]
