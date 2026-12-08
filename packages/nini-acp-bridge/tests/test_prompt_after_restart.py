"""The first prompt after a restart must load the ACP session first.

ACP sessions live in the **agent process's** memory. ``transcripts.db`` is ours,
so the read path answers ``local`` after a restart and nothing ever told the new
agent process about the id — ``session/prompt`` then answered
``-32602 Invalid params: session not found`` and the user saw
``acp_error: Invalid params: session not found: ses_…`` on their first message.

``prompt`` therefore calls ``_ensure_acp_loaded`` first: one ``session/load`` per
agent process, with a **null recorder** (the rows are already in sqlite, so a
replay must not duplicate them or re-emit ``message.created``), and a typed
``session_missing`` when the agent really does not know the id.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from acp_helpers import read_calls, read_log, running_bridge

pytestmark = pytest.mark.asyncio


async def _create(harness: Any, cwd: Path) -> dict[str, Any]:
    return await harness.result("sessions.create", {"cwd": str(cwd)})


def _since_last_initialize(methods: list[str]) -> list[str]:
    """The calls made by the newest agent process (one ``initialize`` each)."""
    last = len(methods) - 1 - methods[::-1].index("initialize")
    return methods[last:]


# ---------------------------------------------------------------------------
# The reported bug: bridge restarted, transcript on disk, session only in sqlite
# ---------------------------------------------------------------------------


async def test_restart_then_first_prompt_loads_the_session_before_prompting(
    tmp_path: Path, fake
) -> None:
    calls = tmp_path / "calls.jsonl"
    # Process 1: a session created here, one completed turn (user + assistant).
    command, _log = fake(record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        await harness.wait_type("turn.finished", start=start)

    # Process 2: same --state-dir, brand new agent process.
    command, _log = fake(load_any=True, load_frames=1, record_calls=calls)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        assert bridge._acp_loaded == set()
        # The read path is unchanged: sqlite has the rows, so no replay happens.
        snapshot = await harness.result("snapshot", {"session": session["id"]})
        assert snapshot["history"] == "local"
        assert [message["role"] for message in snapshot["messages"]] == ["user", "assistant"]

        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "again"})
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"

    after = _since_last_initialize(read_calls(calls))
    assert "session/load" in after and "session/prompt" in after
    assert after.index("session/load") < after.index("session/prompt")


async def test_same_process_second_prompt_loads_only_once(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.jsonl"
    command, _log = fake(record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "one"})
        await harness.wait_type("turn.finished", start=start)

    command, _log = fake(load_any=True, record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        for text in ("one", "two"):
            start = len(harness.sent)
            await harness.result("prompt", {"session": session["id"], "text": text})
            await harness.wait_type("turn.finished", start=start)

    after = _since_last_initialize(read_calls(calls))
    assert after.count("session/load") == 1
    assert after.count("session/prompt") == 2


async def test_session_created_by_this_process_is_not_loaded_again(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.jsonl"
    command, _log = fake(load_any=True, record_calls=calls)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await _create(harness, tmp_path)
        assert session["id"] in bridge._acp_loaded
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"

    # `session/new` already put the id in the agent's memory: a load would only
    # replay an empty transcript.
    assert "session/load" not in read_calls(calls)


# ---------------------------------------------------------------------------
# The agent does not know the id at all
# ---------------------------------------------------------------------------


async def test_unknown_id_raises_session_missing_before_any_prompt(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.jsonl"
    command, _log = fake(record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)

    # The new agent process does not know `ses_acp_1` (no --load-any): its
    # `session/load` answers -32602, opencode's "session not found" family.
    command, _log = fake(record_calls=calls)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        error = await harness.error("prompt", {"session": session["id"], "text": "hi"})

    assert error["code"] == -32012
    assert error["data"]["code"] == "session_missing"
    # A sentence with the agent's name, not just the raw -32602 text.
    assert "Fake ACP" in error["message"]
    assert "session not found" not in error["message"]
    assert "session not found" in error["data"]["acp_message"]
    assert error["data"]["acp_code"] == -32602

    after = _since_last_initialize(read_calls(calls))
    assert "session/load" in after
    assert "session/prompt" not in after
    # The failed turn left no user message behind for a message that was never sent.
    assert bridge.history.count_messages(session["id"]) == 0
    assert bridge.store.peek(session["id"]).session.status == "idle"


# ---------------------------------------------------------------------------
# The load itself must not write (nor re-emit) anything
# ---------------------------------------------------------------------------


async def test_the_prompt_path_load_records_nothing(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)

    command, log = fake(load_any=True, load_frames=3)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session_id = session["id"]
        before = bridge.history.count_messages(session_id)
        start = len(harness.sent)
        await bridge._ensure_acp_loaded(session_id)

        assert session_id in bridge._acp_loaded
        assert bridge.history.count_messages(session_id) == before
        assert "message.created" not in harness.event_types(start)
        # ... and it did not claim the transcript was replayed for the read path:
        # a later `messages.list` still pages straight out of sqlite.
        assert bridge.history.is_loaded(session_id) is False
        replayed = [
            row
            for row in read_log(log)
            if row.get("kind") == "sent" and row.get("method") == "session/update"
        ]
        assert len(replayed) == 3


# ---------------------------------------------------------------------------
# The agent drops the session mid-turn
# ---------------------------------------------------------------------------


async def test_session_not_found_during_the_turn_is_session_missing(tmp_path: Path, fake) -> None:
    command, _log = fake("not_found")
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await _create(harness, tmp_path)
        assert session["id"] in bridge._acp_loaded
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)

        errors = [event for event in events if event["type"] == "error"]
        assert errors
        # Not a generic `acp_error`: the client can act on this one.
        assert errors[0]["data"]["code"] == "session_missing"
        assert "Fake ACP" in errors[0]["data"]["message"]
        assert "session not found" in errors[0]["data"]["acp_message"]

        finished = events[-1]["data"]
        assert finished["reason"] == "error"
        # The id is forgotten, so the next prompt re-loads it instead of failing
        # the same way forever; the session itself is idle, not stuck running.
        assert session["id"] not in bridge._acp_loaded
        assert bridge.store.peek(session["id"]).session.status == "idle"


async def test_other_acp_errors_stay_acp_error(tmp_path: Path, fake) -> None:
    command, _log = fake("fail")
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await _create(harness, tmp_path)
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)

    errors = [event for event in events if event["type"] == "error"]
    assert errors[0]["data"]["code"] == "acp_error"
    assert "Authentication required" in errors[0]["data"]["message"]
    # Not a missing session: the id stays loaded and the row is idle.
    assert session["id"] in bridge._acp_loaded
    assert bridge.store.peek(session["id"]).session.status == "idle"


# ---------------------------------------------------------------------------
# An agent that never advertised `loadSession`
# ---------------------------------------------------------------------------


async def test_agent_without_load_session_prompts_without_a_load(tmp_path: Path, fake) -> None:
    calls = tmp_path / "calls.jsonl"
    command, _log = fake(no_load=True, record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await _create(harness, tmp_path)

    command, _log = fake(no_load=True, record_calls=calls)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        events = await harness.wait_type("turn.finished", start=start)
        assert events[-1]["data"]["reason"] == "completed"

    after = _since_last_initialize(read_calls(calls))
    assert "session/load" not in after
    assert "session/prompt" in after


# ---------------------------------------------------------------------------
# Agent process restarts under a live bridge
# ---------------------------------------------------------------------------


async def test_agent_restart_forgets_which_sessions_were_loaded(tmp_path: Path, fake) -> None:
    command, _log = fake(load_any=True)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        session = await _create(harness, tmp_path)
        assert session["id"] in bridge._acp_loaded
        # The supervisor reports the exit; the memory those ids lived in is gone.
        await bridge._on_agent_exit("crash")
        assert bridge._acp_loaded == set()
