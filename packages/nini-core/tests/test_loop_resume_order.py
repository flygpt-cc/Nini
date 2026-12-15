"""T932 — ``loop.resume`` writes before it announces, like ``loop.pause``.

``resume`` used to publish ``loop.resumed`` and only then let ``_begin_round``
persist the new state (``write -> announce`` reversed into
``announce -> write``). A row that failed to persist therefore still told every
client "running" while a restart read back ``paused``. The order is now the same
as ``pause``/``start``/``stop``: persist first; a persist that did not land
publishes nothing and leaves the state as it was.
"""

from __future__ import annotations

import json

import pytest
from core_helpers import event_type, types
from nini_core import EchoProvider, NiniError, SqliteRuntime, text_turn
from nini_core._compat import iso_now
from nini_core.loop import DEFAULT_LOOP_BUDGETS

pytestmark = pytest.mark.asyncio


async def _paused_runtime(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("next")]),
        permission_timeout=0.05,
    )
    await runtime.start()
    session = await runtime.create_session("resume-order")
    state = {
        "session": session.id,
        "goal": "resume me",
        "phase": "explore",
        "round": 1,
        "started_at": iso_now(),
        "status": "paused",
        "budgets": {**DEFAULT_LOOP_BUDGETS, "max_rounds": 2, "no_progress_rounds": 1},
        "spent": {"rounds": 1, "no_progress": 0, "elapsed_ms": 0},
        "last_reason": None,
        "last_summary": "",
        "rounds": [],
    }
    runtime.loop._states[session.id] = state
    await runtime.loop._persist(state)
    return runtime, session.id


async def test_resume_publishes_nothing_when_the_state_cannot_be_persisted(tmp_path, monkeypatch):
    runtime, session_id = await _paused_runtime(tmp_path)
    real_update = runtime.store.update_session

    async def failing_update(session_id: str, **fields):
        if "metadata" in fields:
            raise RuntimeError("database is locked (simulated persist failure)")
        return await real_update(session_id, **fields)

    monkeypatch.setattr(runtime.store, "update_session", failing_update)
    try:
        with pytest.raises(NiniError) as caught:
            await runtime.resume_loop(session_id)
        assert caught.value.code == "loop_persist_failed"

        events = await runtime.replay(0)
        assert "loop.resumed" not in types(events)
        assert "loop.round" not in types(events)
        # The in-memory state and the bypass were rolled back with the row.
        status = await runtime.loop_status(session_id)
        assert status is not None and status["status"] == "paused"
        assert status["round"] == 1
        assert runtime.permissions.in_bypass(session_id) is False
    finally:
        await runtime.stop()


async def test_resume_persists_running_before_publishing_the_event(tmp_path):
    runtime, session_id = await _paused_runtime(tmp_path)
    try:
        await runtime.resume_loop(session_id)
        events = await runtime.replay(0)
        resumed = [item for item in events if event_type(item) == "loop.resumed"]
        assert len(resumed) == 1
        # The row the event announces is already the row on disk.
        row = await runtime.store.get_session(session_id)
        raw_meta = row.get("metadata")
        meta = json.loads(raw_meta) if isinstance(raw_meta, str) else (raw_meta or {})
        loop = meta.get("loop") or {}
        assert loop.get("status") == "running"
        assert int(loop.get("round") or 0) == 2
    finally:
        await runtime.stop()
