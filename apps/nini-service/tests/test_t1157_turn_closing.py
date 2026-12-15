"""T1157 — a prompt landing in the turn-closing tail is waited out, not refused.

Core keeps the turn task alive for a few ms after `_turns.pop` (publishing
`turn.finished`, settling steers/permissions, cleanup). `is_running` stays true
while `running_info()["turn_id"]` is already None. A client that just saw
`message.completed` / row `idle` / even `turn.finished` and sends the next prompt
in that window used to get `409 session_busy` with a small positive `running_ms`.

These tests pin the service-side disposition (core is out of scope here):

* a genuinely running turn (`turn_id` present) still answers 409 — untouched;
* a closing tail is waited out (bounded) and the prompt retried once → 200;
* `GET /api/sessions/{id}/turn` exposes `{running, closing, since_ms}` read-only;
* a 409 body carries `closing` so a client can distinguish the two meanings.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_core.errors import SessionBusy
from nini_service import routes
from nini_service.routes import call_prompt


class _TurnDouble:
    """A runtime double exposing the core agent's turn-lifecycle surface."""

    def __init__(self, inner: Any, *, closing_for: float = 0.0, genuine: bool = False):
        self._inner = inner
        self.closing_until = time.monotonic() + closing_for
        self.genuine = genuine
        self.prompt_calls = 0

    def __getattr__(self, name: str) -> Any:
        return getattr(self._inner, name)

    def is_running(self, session_id: str) -> bool:
        if self.genuine:
            return True
        return time.monotonic() < self.closing_until

    def running_info(self, session_id: str) -> dict[str, Any]:
        if self.genuine:
            return {"running": True, "turn_id": "turn_live", "running_ms": 50}
        running = time.monotonic() < self.closing_until
        return {
            "running": running,
            "turn_id": None if running else "turn_done",
            "running_ms": 25 if running else 0,
        }

    async def prompt(self, session_id: str, text: str, attachments: Any = None) -> str:
        self.prompt_calls += 1
        if self.prompt_calls == 1:
            raise SessionBusy(session_id, running_ms=25)
        return "msg_after_closing"


@pytest.mark.asyncio
async def test_prompt_in_the_closing_tail_waits_then_succeeds() -> None:
    runtime = _TurnDouble(None, closing_for=0.04)
    started = time.monotonic()
    result = await call_prompt(runtime, "ses_closing", "next")
    elapsed = time.monotonic() - started

    assert result == "msg_after_closing"
    assert runtime.prompt_calls == 2
    # It waited the tail out, bounded well below the 1 s ceiling.
    assert 0.02 <= elapsed < 0.5


@pytest.mark.asyncio
async def test_prompt_on_a_genuinely_running_turn_still_refuses_immediately() -> None:
    runtime = _TurnDouble(None, genuine=True)
    started = time.monotonic()
    with pytest.raises(SessionBusy) as caught:
        await call_prompt(runtime, "ses_live", "next")
    elapsed = time.monotonic() - started

    assert caught.value.code == "session_busy"
    assert runtime.prompt_calls == 1, "a live turn must not be retried"
    assert elapsed < 0.2


@pytest.mark.asyncio
async def test_real_core_closing_window_answers_200_after_the_wait() -> None:
    """Real SqliteRuntime: land a prompt inside the closing window → 200."""
    import tempfile
    from pathlib import Path

    from nini_core import api as core_api
    from nini_core.provider import EchoProvider

    tmp = Path(tempfile.mkdtemp(prefix="t1157-closing-"))
    runtime = core_api.SqliteRuntime(
        db_path=tmp / "core.db", workspace=tmp, provider=EchoProvider()
    )
    await runtime.start()
    try:
        session = await runtime.create_session(title="closing")
        await call_prompt(runtime, session.id, "first")
        deadline = asyncio.get_running_loop().time() + 2.0
        saw_turn = False
        while asyncio.get_running_loop().time() < deadline:
            info = runtime.agent.running_info(session.id)
            if info.get("turn_id") is not None:
                saw_turn = True
            if saw_turn and info.get("running") and info.get("turn_id") is None:
                break
            if saw_turn and not info.get("running"):
                break
            await asyncio.sleep(0)
        assert (
            saw_turn and runtime.agent.running_info(session.id)["closing" if False else "running"]
        )

        result = await call_prompt(runtime, session.id, "second")
        assert isinstance(result, str) and result
    finally:
        await runtime.stop()


def test_turn_endpoint_is_read_only_and_reports_the_three_fields(
    client: TestClient, app: Any, monkeypatch: Any
) -> None:
    session = client.post("/api/sessions", json={"title": "turn"}).json()
    idle = client.get(f"/api/sessions/{session['id']}/turn")
    assert idle.status_code == 200, idle.text
    assert idle.json() == {"running": False, "closing": False, "since_ms": 0}
    assert client.get("/api/sessions/ses_missing/turn").status_code == 404

    closing = _TurnDouble(app.state.runtime, closing_for=10.0)
    monkeypatch.setattr(app.state, "runtime", closing)
    body = client.get(f"/api/sessions/{session['id']}/turn").json()
    assert body["running"] is True
    assert body["closing"] is True
    assert body["since_ms"] == 25
    # It is a read: nothing was reset, the session row is untouched.
    assert closing.prompt_calls == 0


def test_409_session_busy_body_distinguishes_closing_from_a_live_turn(
    client: TestClient, app: Any, monkeypatch: Any
) -> None:
    session = client.post("/api/sessions", json={"title": "busy"}).json()

    monkeypatch.setattr(routes, "TURN_CLOSING_WAIT_S", 0.05)
    monkeypatch.setattr(routes, "TURN_CLOSING_POLL_S", 0.005)
    runtime = _TurnDouble(app.state.runtime, closing_for=10.0)

    async def always_busy(session_id: str, text: str, attachments: Any = None) -> str:
        raise SessionBusy(session_id, running_ms=25)

    runtime.prompt = always_busy  # type: ignore[method-assign]
    monkeypatch.setattr(app.state, "runtime", runtime)

    response = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"})
    assert response.status_code == 409, response.text
    body = response.json()
    assert body["code"] == "session_busy"
    assert body["closing"] is True
    assert body["running_ms"] == 25

    runtime.genuine = True
    second = client.post(f"/api/sessions/{session['id']}/prompt", json={"text": "hi"})
    assert second.status_code == 409, second.text
    assert second.json()["closing"] is False
