"""Contract §33: subagent sessions (storage, aggregates, events, cascade).

Both stores are exercised with the same expectations: sqlite is what the daemon
ships, the in-memory double is what every service test runs, and they must not
disagree about roots/labels/descendants.
"""

from __future__ import annotations

import sqlite3

import pytest
from nini_core import Usage, text_turn
from nini_core.memory import MemoryRuntime
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, MemoryStore, SqliteStore

pytestmark = pytest.mark.asyncio

BASE = "2026-12-03T00:00:00+00:00"


def session_row(
    session_id: str,
    *,
    parent_id: str | None = None,
    label: str | None = None,
    status: str = "idle",
    created: str = BASE,
    updated: str = BASE,
    metadata: dict | None = None,
) -> dict:
    return {
        "id": session_id,
        "title": session_id,
        "cwd": "/tmp/ws",
        "model": "echo",
        "status": status,
        "created_at": created,
        "updated_at": updated,
        "parent_id": parent_id,
        "label": label,
        "metadata": metadata,
    }


async def make_store(cls, tmp_path):
    store = cls(tmp_path / "store.db") if cls is SqliteStore else cls()
    await store.open()
    return store


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_list_defaults_to_roots_and_filters_by_parent(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    await store.insert_session(session_row("ses_child", parent_id="ses_root", label="explore"))
    await store.insert_session(session_row("ses_grand", parent_id="ses_child", label="plan"))

    roots, _ = await store.list_sessions_page(10)
    assert [row["id"] for row in roots] == ["ses_root"]

    everything, _ = await store.list_sessions_page(10, include_all=True)
    assert {row["id"] for row in everything} == {"ses_root", "ses_child", "ses_grand"}

    children, _ = await store.list_sessions_page(10, parent_id="ses_root")
    assert [row["id"] for row in children] == ["ses_child"]

    grandchildren, _ = await store.list_sessions_page(10, parent_id="ses_child")
    assert [row["id"] for row in grandchildren] == ["ses_grand"]
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_kind_is_derived_from_parent_and_repaired(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    await store.insert_session(session_row("ses_child", parent_id="ses_root"))
    root = await store.get_session("ses_root")
    child = await store.get_session("ses_child")
    assert (root["kind"], root["parent_id"], root["label"]) == ("root", None, None)
    assert (child["kind"], child["parent_id"], child["label"]) == (
        "subagent",
        "ses_root",
        "subagent",
    )

    # A caller cannot create a contradiction: moving back to root re-derives kind.
    await store.update_session("ses_child", parent_id=None)
    moved = await store.get_session("ses_child")
    assert moved["kind"] == "root" and moved["parent_id"] is None
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_subagent_summary_counts_children_running_and_descendants(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    await store.insert_session(
        session_row("ses_a", parent_id="ses_root", label="explore", status="running")
    )
    await store.insert_session(session_row("ses_b", parent_id="ses_root", label="plan"))
    # Nested: ses_c is under ses_a, so it is a descendant but not a direct child.
    await store.insert_session(session_row("ses_c", parent_id="ses_a", label="review"))
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_a",
            "role": "assistant",
            "content": "",
            "data": {"usage": {"input_tokens": 100, "output_tokens": 20}},
            "created_at": BASE,
        }
    )
    await store.upsert_part(
        {
            "id": "prt_1",
            "message_id": "msg_1",
            "session": "ses_a",
            "idx": 0,
            "type": "tool",
            "created_at": BASE,
        }
    )
    await store.upsert_part(
        {
            "id": "prt_2",
            "message_id": "msg_1",
            "session": "ses_a",
            "idx": 1,
            "type": "tool",
            "created_at": BASE,
        }
    )

    summary = await store.subagent_summary("ses_root")
    assert summary["total"] == 2
    assert summary["running"] == 1
    assert summary["descendants"] == 3
    children = {item["id"]: item for item in summary["children"]}
    assert set(children) == {"ses_a", "ses_b"}
    assert children["ses_a"]["label"] == "explore"
    assert children["ses_a"]["status"] == "running"
    assert children["ses_a"]["finished_at"] is None
    assert children["ses_b"]["finished_at"] == "2026-12-03T00:00:00.000Z"
    assert children["ses_a"]["tool_calls"] == 2
    assert children["ses_a"]["tokens"] == 120
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_summary_empty_and_imported_metadata_tokens(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    empty = await store.subagent_summary("ses_root")
    assert empty == {"total": 0, "running": 0, "descendants": 0, "children": []}

    await store.insert_session(
        session_row(
            "ses_imp",
            parent_id="ses_root",
            label="build",
            metadata={"tokens": 4321, "cost": 0.0012},
        )
    )
    summary = await store.subagent_summary("ses_root")
    child = summary["children"][0]
    assert child["tokens"] == 4321
    assert child["cost"] == pytest.approx(0.0012)
    await store.close()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_delete_parent_cascades_to_descendants(cls, tmp_path):
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    await store.insert_session(session_row("ses_child", parent_id="ses_root"))
    await store.insert_session(session_row("ses_grand", parent_id="ses_child"))
    await store.insert_message(
        {
            "id": "msg_1",
            "session": "ses_grand",
            "role": "user",
            "content": "x",
            "data": {},
            "created_at": BASE,
        }
    )
    assert await store.descendant_ids("ses_root") == ["ses_child", "ses_grand"]
    await store.delete_session("ses_root")
    assert await store.get_session("ses_root") is None
    assert await store.get_session("ses_child") is None
    assert await store.get_session("ses_grand") is None
    assert await store.list_messages("ses_grand") == []
    await store.close()


# ---------------------------------------------------------------------------
# migration: a v5 database gains the columns without losing a row
# ---------------------------------------------------------------------------


def legacy_db(path, *, version: int = 5) -> None:
    conn = sqlite3.connect(path)
    try:
        for current in range(1, version + 1):
            for statement in MIGRATIONS[current]:
                conn.execute(statement)
        conn.execute(f"PRAGMA user_version={version}")
        conn.execute(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)"
            " VALUES('ses_old','old','/w','echo','idle',?,?)",
            (BASE, BASE),
        )
        conn.commit()
    finally:
        conn.close()


async def test_v5_database_migrates_forward_without_touching_rows(tmp_path):
    path = tmp_path / "old.db"
    legacy_db(path)
    store = SqliteStore(path)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        row = await store.get_session("ses_old")
        assert row is not None
        assert row["title"] == "old"
        assert (row["parent_id"], row["kind"], row["label"]) == (None, "root", None)
        assert row["metadata"] is None
    finally:
        await store.close()


async def test_migration_repairs_kind_mismatch(tmp_path):
    """A file stamped v5 whose `kind` disagrees with `parent_id` is corrected."""
    path = tmp_path / "mismatch.db"
    legacy_db(path)
    conn = sqlite3.connect(path)
    conn.execute("ALTER TABLE sessions ADD COLUMN parent_id TEXT")
    conn.execute("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'root'")
    conn.execute("ALTER TABLE sessions ADD COLUMN label TEXT")
    conn.execute("UPDATE sessions SET parent_id='ses_ghost', kind='root' WHERE id='ses_old'")
    conn.commit()
    conn.close()
    store = SqliteStore(path)
    await store.open()
    try:
        row = await store.get_session("ses_old")
        assert row["parent_id"] == "ses_ghost"
        assert row["kind"] == "subagent"
    finally:
        await store.close()


# ---------------------------------------------------------------------------
# events (real runtime): create, status change, delete
# ---------------------------------------------------------------------------


async def _event_types(runtime, since: int = 0) -> list[str]:
    return [event["type"] for event in await runtime.replay(since)]


async def wait_turn_finished(runtime, session_id: str, timeout: float = 10.0) -> None:
    import asyncio

    start = asyncio.get_running_loop().time()
    while asyncio.get_running_loop().time() - start < timeout:
        events = await runtime.replay(0)
        if any(
            event["type"] == "turn.finished" and event["session"] == session_id for event in events
        ):
            return
        await asyncio.sleep(0.01)
    raise AssertionError(f"turn for {session_id} never finished")


async def test_create_status_and_delete_publish_parent_events(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()
    try:
        parent = await runtime.create_session("parent")
        child = await runtime.create_session("child", parent_id=parent.id, label="explore")
        assert child.parent_id == parent.id and child.kind == "subagent"

        events = await runtime.replay(0)
        subagent_events = [event for event in events if event["type"] == "session.subagents"]
        assert len(subagent_events) == 1
        payload = subagent_events[0]["data"]
        assert payload["session_id"] == parent.id
        assert payload["total"] == 1 and payload["descendants"] == 1
        assert payload["children"][0]["label"] == "explore"

        await runtime.prompt(child.id, "hi")
        await wait_turn_finished(runtime, child.id)

        events = await runtime.replay(0)
        subagent_events = [event for event in events if event["type"] == "session.subagents"]
        # create + running + idle
        assert len(subagent_events) >= 3
        seqs = [event["seq"] for event in events]
        assert seqs == list(range(1, len(seqs) + 1)), "seq must stay gap-free"
        statuses = [event["data"]["children"][0]["status"] for event in subagent_events]
        assert "running" in statuses and statuses[-1] == "idle"

        await runtime.delete_session(child.id)
        events = await runtime.replay(0)
        assert any(
            event["type"] == "session.subagents"
            and event["data"]["total"] == 0
            and event["data"]["session_id"] == parent.id
            for event in events
        )
    finally:
        await runtime.stop()


async def test_delete_parent_emits_child_tombstones_and_removes_them(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws")
    await runtime.start()
    try:
        parent = await runtime.create_session("parent")
        child = await runtime.create_session("child", parent_id=parent.id)
        grand = await runtime.create_session("grand", parent_id=child.id)
        await runtime.delete_session(parent.id)
        assert await runtime.store.get_session(child.id) is None
        assert await runtime.store.get_session(grand.id) is None
        events = await runtime.replay(0)
        deleted = {event["session"] for event in events if event["type"] == "session.deleted"}
        assert {parent.id, child.id, grand.id} <= deleted
    finally:
        await runtime.stop()


@pytest.mark.parametrize("cls", [SqliteStore, MemoryStore])
async def test_a_turn_scoped_closing_row_is_not_counted_twice(cls, tmp_path):
    """Contract §33 x §34: a budget-stopped subagent turn must not read double.

    The round rows of a turn each carry their own usage; the wrap-up row of a
    `checkpoint_exhausted` turn carries the *whole turn* (`usage_scope:'turn'`,
    so the console shows the real numbers instead of `0 → 0 tokens`). The card's
    token count is the sum of the rows, so it has to skip the summary row —
    otherwise a turn that hit its budget is counted twice.
    """
    store = await make_store(cls, tmp_path)
    await store.insert_session(session_row("ses_root"))
    await store.insert_session(session_row("ses_child", parent_id="ses_root", label="explore"))
    # Two rounds of the same turn: 100+20 and 50+5.
    await store.insert_message(
        {
            "id": "msg_round_1",
            "session": "ses_child",
            "role": "assistant",
            "content": "",
            "data": {"usage": {"input_tokens": 100, "output_tokens": 20}},
            "created_at": BASE,
        }
    )
    await store.insert_message(
        {
            "id": "msg_round_2",
            "session": "ses_child",
            "role": "assistant",
            "content": "",
            "data": {"usage": {"input_tokens": 50, "output_tokens": 5}},
            "created_at": BASE,
        }
    )
    # The closing row: whole turn (150 in + 25 out), not one more round.
    await store.insert_message(
        {
            "id": "msg_closing",
            "session": "ses_child",
            "role": "assistant",
            "content": "本回合共 18 步，达到 token 预算",
            "data": {
                "usage": {"input_tokens": 150, "output_tokens": 25},
                "usage_scope": "turn",
                "error": "checkpoint_exhausted",
            },
            "created_at": BASE,
        }
    )

    summary = await store.subagent_summary("ses_root")
    child = summary["children"][0]
    assert child["tokens"] == 175, "the turn's own cost: 150 input + 25 output"
    assert child["tokens"] != 350, "the summary row must not be added on top"
    await store.close()


async def test_a_budget_stopped_subagent_turn_reports_its_real_cost(tmp_path):
    """End to end: engine rows -> §33 aggregate (no double counting)."""
    from test_turn_budget import make_runtime, wait_idle, write_turns

    runtime = await make_runtime(
        tmp_path,
        write_turns(1, usage=Usage(input_tokens=100, output_tokens=10))
        + [text_turn("wrapped up", usage=Usage())],
        auto_continue_on_budget=False,
        turn_budget_tokens=1,
    )
    parent = await runtime.create_session("parent")
    child = await runtime.create_session("child", parent_id=parent.id, label="explore")
    await runtime.prompt(child.id, "one file")
    await wait_idle(runtime, child.id)

    finished = [
        event["data"]
        for event in await runtime.replay(0)
        if event["type"] == "turn.finished" and event["session"] == child.id
    ][-1]
    assert finished["reason"] == "checkpoint_exhausted"
    summary = await runtime.store.subagent_summary(parent.id)
    assert len(summary["children"]) == 1
    # One round (100 input + 10 output), the wrap-up round reported nothing.
    assert summary["children"][0]["tokens"] == 110
    await runtime.stop()
