"""T1157/T1292: a prompt in the closing tail is waited out, not refused.

The service stopped answering 409 to a prompt that lands in the ~ms after
`_turns.pop` (T1157). Direct core callers (CLI, adapters, tests) still hit
`RuntimeBase.prompt`'s own busy check, where `is_running` is true while
`running_info()["turn_id"]` is already None. These tests pin the core half.
"""

from __future__ import annotations

import time

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.errors import SessionBusy

pytestmark = pytest.mark.asyncio


async def _closing_double(runtime: SqliteRuntime, monkeypatch: pytest.MonkeyPatch, seconds: float):
    """Make the session look like a real closing tail for *seconds*."""

    closing = {"until": time.monotonic() + seconds}
    real_running = runtime.agent.is_running
    real_info = runtime.agent.running_info

    def is_running(session_id: str) -> bool:
        if time.monotonic() < closing["until"]:
            return True
        return real_running(session_id)

    def running_info(session_id: str) -> dict:
        if time.monotonic() < closing["until"]:
            return {"running": True, "turn_id": None, "running_ms": 12, "phase": "idle"}
        return real_info(session_id)

    monkeypatch.setattr(runtime.agent, "is_running", is_running)
    monkeypatch.setattr(runtime.agent, "running_info", running_info)
    monkeypatch.setattr(
        runtime.agent, "turn_closing", lambda session_id: time.monotonic() < closing["until"]
    )


async def test_core_prompt_waits_out_the_closing_tail_and_starts(tmp_path, monkeypatch):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("first"), text_turn("second")]),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("closing-tail")
        await _closing_double(runtime, monkeypatch, 0.06)
        started = time.monotonic()
        message_id = await runtime.prompt(session.id, "next")
        elapsed = time.monotonic() - started

        assert isinstance(message_id, str) and message_id.startswith("msg_")
        assert elapsed >= 0.03, "it waited for the closing tail, not a busy refusal"
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=5.0)
    finally:
        await runtime.stop()


async def test_core_prompt_still_refuses_a_genuine_running_turn_immediately(tmp_path, monkeypatch):
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("genuine-busy")
        monkeypatch.setattr(runtime.agent, "is_running", lambda sid: True)
        monkeypatch.setattr(
            runtime.agent,
            "running_info",
            lambda sid: {"running": True, "turn_id": "turn_live", "running_ms": 50},
        )
        started = time.monotonic()
        with pytest.raises(SessionBusy):
            await runtime.prompt(session.id, "next")
        assert time.monotonic() - started < 0.2, "a live turn must not be waited on"
    finally:
        await runtime.stop()


async def test_core_prompt_closing_wait_is_bounded_and_then_busy(tmp_path, monkeypatch):
    from nini_core import runtime as runtime_module

    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("stuck-closing")
        await _closing_double(runtime, monkeypatch, 10.0)
        monkeypatch.setattr(runtime_module, "TURN_CLOSING_WAIT_S", 0.05)
        monkeypatch.setattr(runtime_module, "TURN_CLOSING_POLL_S", 0.005)
        started = time.monotonic()
        with pytest.raises(SessionBusy):
            await runtime.prompt(session.id, "next")
        elapsed = time.monotonic() - started
        assert 0.04 <= elapsed < 0.5, "bounded wait, then an honest 409"
    finally:
        await runtime.stop()


async def test_core_prompt_does_not_wait_on_a_starting_turn_without_a_turn_id_yet(
    tmp_path, monkeypatch
):
    """A starting turn also has `turn_id=None` briefly; it is not a closing tail.

    `_turn` awaits session/instructions/skills before `_turns[session_id]` is
    set. A prompt arriving in that startup window is a genuine busy session and
    must get `SessionBusy` immediately (T1292: this is what T1157's first cut
    got wrong; `test_prompt_queue` busy tests caught it).
    """

    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    try:
        session = await runtime.create_session("starting")
        monkeypatch.setattr(runtime.agent, "is_running", lambda sid: True)
        monkeypatch.setattr(
            runtime.agent,
            "running_info",
            lambda sid: {"running": True, "turn_id": None, "running_ms": 5, "closing": False},
        )
        monkeypatch.setattr(runtime.agent, "turn_closing", lambda sid: False)
        started = time.monotonic()
        with pytest.raises(SessionBusy):
            await runtime.prompt(session.id, "next")
        assert time.monotonic() - started < 0.2, "startup is not the closing tail"
    finally:
        await runtime.stop()
