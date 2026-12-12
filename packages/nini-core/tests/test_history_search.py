"""T807 — `history_search`: recover rows the request window / compaction dropped.

The transcript store is complete (compaction is lossless on disk); the request
is not. This tool is the model's way back: one session only, best hits first,
snippet capped, an empty array instead of an error when nothing matches.
"""

from __future__ import annotations

import json

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.store import MemoryStore, SqliteStore
from nini_core.tools import HistorySearchTool, ToolContext, default_registry

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


def message(mid: str, session: str, role: str, text: str, created: str) -> dict:
    return {
        "id": mid,
        "session": session,
        "role": role,
        "content": text,
        "data": {},
        "created_at": created,
    }


async def store_message(store, mid: str, session: str, role: str, text: str, created: str) -> None:
    await store.insert_message(message(mid, session, role, text, created))
    await store.upsert_part(
        {
            "id": f"{mid}:0",
            "message_id": mid,
            "session": session,
            "idx": 0,
            "type": "text",
            "text": text,
            "tool": None,
            "state": None,
            "created_at": created,
        }
    )


def ctx(store, session_id):
    return ToolContext(workspace="/tmp", store=store, session_id=session_id)


async def test_search_finds_own_messages_with_role_and_snippet(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        await store_message(
            store, "msg_1", "ses_a", "user", "the token is NEEDLE-ABC-123 for staging", "t1"
        )
        await store_message(store, "msg_2", "ses_a", "assistant", "acknowledged", "t2")
        items = await store.search_session_messages("ses_a", "NEEDLE-ABC-123")
        assert [item["message_id"] for item in items] == ["msg_1"]
        assert items[0]["role"] == "user"
        assert items[0]["at"] == "t1"
        assert "NEEDLE-ABC-123" in items[0]["snippet"]
        assert len(items[0]["snippet"]) <= 300
    finally:
        await store.close()


async def test_search_is_scoped_to_one_session(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        await store_message(store, "msg_a", "ses_a", "user", "SHARED-NEEDLE here", "t1")
        await store_message(store, "msg_b", "ses_b", "user", "SHARED-NEEDLE there", "t2")
        assert [
            i["message_id"] for i in await store.search_session_messages("ses_a", "SHARED-NEEDLE")
        ] == ["msg_a"]
        assert [
            i["message_id"] for i in await store.search_session_messages("ses_b", "SHARED-NEEDLE")
        ] == ["msg_b"]
    finally:
        await store.close()


async def test_search_limit_and_empty_result(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        for index in range(5):
            await store_message(
                store, f"msg_{index}", "ses_a", "user", f"LIMIT-NEEDLE {index}", f"t{index}"
            )
        assert len(await store.search_session_messages("ses_a", "LIMIT-NEEDLE", limit=2)) == 2
        assert await store.search_session_messages("ses_a", "NO-SUCH-TEXT") == []
        assert await store.search_session_messages("ses_a", "") == []
    finally:
        await store.close()


async def test_short_query_still_finds_its_row(tmp_path):
    """Below the trigram floor the FTS index cannot answer; LIKE must."""
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        await store_message(store, "msg_1", "ses_a", "user", "路径是 ab 结尾", "t1")
        items = await store.search_session_messages("ses_a", "ab")
        assert [item["message_id"] for item in items] == ["msg_1"]
    finally:
        await store.close()


async def test_search_reaches_messages_before_the_compaction_floor(tmp_path):
    provider = EchoProvider()
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("compacted")
        for index in range(20):
            text = "NEEDLE-OLD-999 in the old part" if index == 1 else f"history {index}"
            await store_message(
                runtime.store,
                f"msg_hist_{index:04d}",
                session.id,
                "user" if index % 2 == 0 else "assistant",
                text,
                f"2026-12-01T00:00:{index:02d}+00:00",
            )
        provider.queue(text_turn("SUMMARY-ALPHA"))
        result = await runtime.compact(session.id, keep=6)
        assert result["floor"] == "msg_hist_0014"

        items = await runtime.store.search_session_messages(session.id, "NEEDLE-OLD-999")
        assert [item["message_id"] for item in items] == ["msg_hist_0001"]
    finally:
        await runtime.stop()


async def test_memory_store_twin_answers_the_same_shape():
    store = MemoryStore()
    await store.open()
    await store_message(store, "msg_1", "ses_a", "user", "MEMORY-NEEDLE value", "t1")
    await store_message(store, "msg_2", "ses_b", "user", "MEMORY-NEEDLE other", "t2")
    items = await store.search_session_messages("ses_a", "MEMORY-NEEDLE")
    assert [item["message_id"] for item in items] == ["msg_1"]
    assert items[0]["role"] == "user"
    assert items[0]["at"] == "t1"


# ---------------------------------------------------------------------- tool
async def test_tool_returns_json_items_and_clamps_limit(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        for index in range(4):
            await store_message(
                store, f"msg_{index}", "ses_a", "user", f"TOOL-NEEDLE {index}", f"t{index}"
            )
        registry = default_registry()
        result = await registry.execute(
            "history_search", {"query": "TOOL-NEEDLE", "limit": 2}, ctx(store, "ses_a")
        )
        assert result.ok
        items = json.loads(result.output)
        assert len(items) == 2
        assert set(items[0]) == {"message_id", "at", "role", "snippet"}

        huge = await registry.execute(
            "history_search", {"query": "TOOL-NEEDLE", "limit": 999}, ctx(store, "ses_a")
        )
        assert len(json.loads(huge.output)) == 4
    finally:
        await store.close()


async def test_tool_empty_result_is_ok_not_an_exception(tmp_path):
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        result = await default_registry().execute(
            "history_search", {"query": "NOTHING-MATCHES"}, ctx(store, "ses_a")
        )
        assert result.ok
        assert json.loads(result.output) == []
    finally:
        await store.close()


async def test_tool_without_store_answers_empty():
    result = await default_registry().execute(
        "history_search", {"query": "anything"}, ToolContext(workspace="/tmp")
    )
    assert result.ok
    assert json.loads(result.output) == []


async def test_tool_search_failure_is_an_empty_answer():
    class Broken:
        async def search_session_messages(self, *args, **kwargs):
            raise RuntimeError("index exploded")

    result = await HistorySearchTool().run(
        {"query": "x"}, ToolContext(workspace="/tmp", store=Broken(), session_id="ses_a")
    )
    assert result.ok
    assert json.loads(result.output) == []


async def test_history_search_is_auto_allowed_and_stays_session_scoped(tmp_path):
    """The default (no explicit auto_allow) runtime must not ask for approval.

    This is the unattended/subagent path: a dialog there is a refusal. The tool
    must complete on its own *and* still return only the current session's rows.
    """
    provider = EchoProvider([])
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=provider,
    )
    await runtime.start()
    try:
        session = await runtime.create_session("owner")
        other = await runtime.create_session("other")
        await store_message(runtime.store, "msg_own", session.id, "user", "AUTO-NEEDLE own", "t1")
        await store_message(runtime.store, "msg_other", other.id, "user", "AUTO-NEEDLE other", "t2")
        provider.queue(
            tool_turn(call("history_search", {"query": "AUTO-NEEDLE"})),
            text_turn("done"),
        )
        await runtime.prompt(session.id, "find it")
        await wait_until(lambda: not runtime.agent.is_running(session.id))

        results = [event for event in await runtime.replay(0) if event_type(event) == "tool.result"]
        assert results, "the tool must actually have run"
        payload = event_data(results[-1])
        assert payload["status"] == "completed", "auto-allow must not produce a denial"
        items = json.loads(payload["output"])
        assert [item["message_id"] for item in items] == ["msg_own"]
    finally:
        await runtime.stop()
