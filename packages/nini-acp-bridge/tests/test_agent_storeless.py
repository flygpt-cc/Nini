"""Agent-as-source-of-truth, no local transcript store (the phase-1 contract).

Nine checks, one per requirement:

1. ``test_no_transcripts_db_is_written`` — a full turn never creates
   ``<state-dir>/transcripts.db``;
2. ``test_snapshot_twice_in_one_process_replays_once`` — one ``session/load`` per
   process per session;
3. ``test_a_new_process_replays_again`` — a restarted bridge loads from ACP, not
   from disk;
4. ``test_lru_eviction_replays_without_error`` — 200-session LRU: an evicted
   session is replayed transparently;
5. ``test_message_cap_keeps_the_newest_2000`` — per-session message bound;
6. ``test_sessions_list_includes_agent_only_sessions`` — no adopt needed;
7. ``test_sessions_list_hides_rows_the_agent_does_not_have`` — local rows the
   agent dropped are filtered out;
8. ``test_pin_and_rename_survive_restart_but_messages_do_not`` — UI metadata is
   durable, the transcript is not;
9. ``test_unknown_session_reads_are_typed_errors`` — typed errors, never a 500.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from acp_helpers import read_log, running_bridge
from nini_acp_bridge.history import TranscriptCache
from nini_acp_bridge.session_index import SessionIndex
from nini_protocol import Message, Session

pytestmark = pytest.mark.asyncio

HISTORY_SESSION = "ses_hist_1"


def _ids(items: list[dict]) -> list[str]:
    return [item["id"] for item in items]


def _load_calls(log: Path) -> int:
    return sum(1 for row in read_log(log) if row.get("method") == "session/load")


async def test_no_transcripts_db_is_written(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await harness.result("sessions.create", {"cwd": str(tmp_path), "title": "live"})
        start = len(harness.sent)
        await harness.result("prompt", {"session": session["id"], "text": "hi"})
        await harness.wait_type("turn.finished", start=start)
        page = await harness.result("messages.list", {"session": session["id"], "limit": 10})
        assert [item["role"] for item in page["items"]] == ["user", "assistant"]

    state = tmp_path / "state"
    assert not (state / "transcripts.db").exists()
    # The durable files are still the ones the bridge owns: seq + UI metadata.
    assert (state / "seq.json").exists()
    assert (state / "sessions.json").exists()


async def test_snapshot_twice_in_one_process_replays_once(tmp_path: Path, fake) -> None:
    command, log = fake(history=6)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert first["history"] == "loaded"
        assert len(first["messages"]) == 6

        again = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert [item["id"] for item in again["messages"]] == [
            item["id"] for item in first["messages"]
        ]
        assert _load_calls(log) == 1


async def test_a_new_process_replays_again(tmp_path: Path, fake) -> None:
    command, log = fake(history=4)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        first = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert first["history"] == "loaded"
    assert _load_calls(log) == 1
    assert not (tmp_path / "state" / "transcripts.db").exists()

    # Same --state-dir, new process: the cache is gone, so ACP is asked again.
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        again = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert [item["id"] for item in again["messages"]] == [
            item["id"] for item in first["messages"]
        ]
        assert again["history"] == "loaded"
    assert _load_calls(log) == 2


async def test_lru_eviction_replays_without_error(tmp_path: Path, fake) -> None:
    command, log = fake(history=4)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        first = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert first["history"] == "loaded"
        assert _load_calls(log) == 1

        # Simulate the 200-session bound having evicted this session.
        bridge.history.capacity = 1
        await harness.result("sessions.create", {"cwd": str(tmp_path), "title": "newer"})
        assert bridge.history.is_loaded(HISTORY_SESSION) is False

        # Reading it again replays from ACP instead of erroring.
        again = await harness.result("snapshot", {"session": HISTORY_SESSION, "limit": 10})
        assert again["history"] == "loaded"
        assert len(again["messages"]) == 4
        assert _load_calls(log) == 2


async def test_message_cap_keeps_the_newest_2000() -> None:
    cache = TranscriptCache()
    for index in range(2001):
        cache.insert_message(Message(id=f"msg_{index}", session="ses_cap", role="user"))
    assert cache.count_messages("ses_cap") == 2000
    assert [message.id for message in cache.latest("ses_cap", 1)] == ["msg_2000"]
    page, _has_more, oldest = cache.page_messages("ses_cap", 1, before=3)
    assert [message.id for message in page] == ["msg_1"]
    assert oldest == 2  # the oldest message was dropped, seqs were not renumbered


async def test_sessions_list_includes_agent_only_sessions(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=3)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == ["ses_own_3", "ses_own_2", "ses_own_1"]
        # No adopt happened; the agent's rows come straight through.
        assert all(item["title"].startswith("agent own history") for item in listed["items"])


async def test_sessions_list_hides_rows_the_agent_does_not_have(tmp_path: Path, fake) -> None:
    state = tmp_path / "state"
    state.mkdir(parents=True)
    SessionIndex(state / "sessions.json").upsert(
        Session(id="ses_ghost", title="stale local row", cwd="/tmp/gone")
    )
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == ["ses_own_1"]
        # A stale row is not pinned into visibility either.
        assert _ids(listed["pinned"]) == []


async def test_pin_and_rename_survive_restart_but_messages_do_not(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=1)
    async with running_bridge(tmp_path, command) as (bridge, harness):
        await harness.result("sessions.adopt", {"id": "ses_own_1"})
        await harness.result("sessions.rename", {"id": "ses_own_1", "title": "kept"})
        await bridge.set_pin("ses_own_1", pinned=True)
        start = len(harness.sent)
        await harness.result("prompt", {"session": "ses_own_1", "text": "hi"})
        await harness.wait_type("turn.finished", start=start)
        before = await harness.result("snapshot", {"session": "ses_own_1"})
        assert [message["role"] for message in before["messages"]] == ["user", "assistant"]

    payload = json.loads((tmp_path / "state" / "sessions.json").read_text(encoding="utf-8"))
    row = {item["id"]: item for item in payload["sessions"]}["ses_own_1"]
    assert row["title"] == "kept" and row["title_override"] is True
    assert row["pinned_at"] is not None

    async with running_bridge(tmp_path, command) as (_bridge, harness):
        pinned = await harness.result("sessions.pinned", {"limit": 10})
        assert _ids(pinned["items"]) == ["ses_own_1"]
        assert pinned["items"][0]["title"] == "kept"
        # The transcript is gone with the process: the UI metadata is not.
        snap = await harness.result("snapshot", {"session": "ses_own_1"})
        assert snap["messages"] == []


async def test_a_deleted_session_does_not_resurface_on_snapshot(tmp_path: Path, fake) -> None:
    command, _log = fake(own_sessions=1, history=4)
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        await harness.result("sessions.delete", {"id": HISTORY_SESSION})
        snap = await harness.result("snapshot", {"session": HISTORY_SESSION})
        assert snap["messages"] == []
        assert snap["history"] == "unknown"
        # and it is gone from the list while the agent still has it
        listed = await harness.result("sessions.list", {"limit": 50})
        assert _ids(listed["items"]) == ["ses_own_1"]
        remote = await harness.result("sessions.remote", {"limit": 50})
        assert HISTORY_SESSION in _ids(remote["items"])


async def test_unknown_session_reads_are_typed_errors(tmp_path: Path, fake) -> None:
    command, _log = fake()
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        error = await harness.error("sessions.get", {"id": "ses_missing"})
        assert error["code"] == -32010
        assert error["data"]["code"] == "session_not_found"

        page = await harness.result("messages.list", {"session": "ses_missing"})
        assert page == {
            "items": [],
            "has_more": False,
            "oldest_seq": None,
            "history": "unknown",
        }
        snap = await harness.result("snapshot", {"session": "ses_missing"})
        assert snap["messages"] == []
        assert snap["history"] == "unknown"
