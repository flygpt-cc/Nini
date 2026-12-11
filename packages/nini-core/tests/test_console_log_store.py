"""`/consolelog` history in sqlite (v9, 2026-12-08).

The in-memory ring is deliberately small and disappears on restart. History is
kept in ``console_calls`` — **metrics only** (usage, prefix hashes, request and
response counts, timing); the response text stays in ``messages``/``parts`` and
is joined by ``turn``. These tests pin the schema, idempotency, the 500-row
retention, keyset paging, restart survival and the memory fallback.
"""

from __future__ import annotations

import json

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime, text_turn
from nini_core.store import SCHEMA_VERSION, SqliteStore, statements_for

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, provider=None) -> SqliteRuntime:
    runtime = SqliteRuntime(
        db_path=tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider or EchoProvider(delay=0),
    )
    await runtime.start()
    return runtime


async def run_turn(runtime, session_id, text="hello"):
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


async def rows(runtime, session_id):
    cursor = await runtime.store.db.execute(
        "SELECT * FROM console_calls WHERE session=? ORDER BY started_at", (session_id,)
    )
    return [dict(row) for row in await cursor.fetchall()]


async def test_the_v9_migration_creates_the_table_and_is_repeatable(tmp_path):
    path = tmp_path / "nini.db"
    store = SqliteStore(path)
    await store.open()
    assert await store.schema_version() == SCHEMA_VERSION == 10
    cursor = await store.db.execute("PRAGMA table_info(console_calls)")
    columns = {row[1] for row in await cursor.fetchall()}
    assert columns == {
        "call_id",
        "session",
        "turn",
        "model",
        "started_at",
        "finished_at",
        "request_json",
        "prefix_json",
        "usage_json",
        "response_json",
        "error",
        # v10 model-flow telemetry — all nullable, so the v9 rows are untouched.
        "first_token_ms",
        "duration_ms",
        "provider",
    }
    await store.close()

    # Re-open (the migration loop may run again) and replay the v9/v10
    # statements: `CREATE … IF NOT EXISTS` and the guarded `ADD COLUMN`s must
    # make a second pass harmless.
    store = SqliteStore(path)
    await store.open()
    assert statements_for(10, await store._migration_columns()) == [], "second pass adds nothing"
    for statement in statements_for(9, await store._migration_columns()):
        await store.db.execute(statement)
    assert await store.schema_version() == SCHEMA_VERSION
    await store.close()


async def test_a_finished_call_persists_metrics_without_any_content(tmp_path):
    reply = "y" * 500
    runtime = await make_runtime(tmp_path, EchoProvider([text_turn(reply)]))
    session = await runtime.create_session("persist")

    await run_turn(runtime, session.id)

    stored = await rows(runtime, session.id)
    assert len(stored) == 1
    row = stored[0]
    assert row["call_id"].startswith("call_")
    assert row["turn"].startswith("turn_")
    assert row["model"] == "echo"
    assert row["started_at"] and row["finished_at"]
    request = json.loads(row["request_json"])
    prefix = json.loads(row["prefix_json"])
    usage = json.loads(row["usage_json"])
    response = json.loads(row["response_json"])
    assert set(request) == {"messages", "chars", "tools", "roles"}
    assert prefix["reason"] == "first_call"
    assert len(prefix["system_hash"]) == 12
    assert usage["input"] > 0
    assert set(response) == {"text_chars", "tool_calls"}
    assert "preview" not in response
    # The revision boundary: no message body, no preview, no 300+ char string.
    blob = " ".join(str(value) for value in row.values())
    assert "y" * 300 not in blob
    assert all(
        len(part) <= 300
        for part in (
            row["request_json"],
            row["prefix_json"],
            row["usage_json"],
            row["response_json"],
        )
    )
    await runtime.stop()


async def test_a_repeated_finished_call_is_idempotent(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("idem")
    call = {
        "id": "call_dupe",
        "session": session.id,
        "turn": "turn_1",
        "model": "echo",
        "started_at": "2026-12-08T10:00:00+00:00",
        "finished_at": "2026-12-08T10:00:01+00:00",
        "request": {"messages": 2, "chars": 10, "tools": 1, "roles": {}},
        "prefix": {"reason": "first_call"},
        "usage": {"input": 10, "output": 1, "cached": 0, "reasoning": 0},
        "response": {"text_chars": 5, "tool_calls": 0},
    }
    await runtime.store.save_console_call(call)
    await runtime.store.save_console_call({**call, "usage": {**call["usage"], "output": 2}})

    stored = await rows(runtime, session.id)
    assert len(stored) == 1
    assert json.loads(stored[0]["usage_json"])["output"] == 2, "the retry updated the row"
    await runtime.stop()


async def test_retention_keeps_the_newest_500_rows(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("cap")
    for index in range(501):
        await runtime.store.save_console_call(
            {
                "id": f"call_{index:04d}",
                "session": session.id,
                "turn": "turn_x",
                "model": "echo",
                "started_at": f"2026-12-08T10:{index // 60:02d}:{index % 60:02d}+00:00",
                "finished_at": "2026-12-08T11:00:00+00:00",
                "request": {},
                "prefix": {},
                "usage": {},
                "response": {},
            }
        )
    cursor = await runtime.store.db.execute(
        "SELECT COUNT(*), MIN(started_at) FROM console_calls WHERE session=?", (session.id,)
    )
    total, oldest = await cursor.fetchone()
    assert total == 500
    assert oldest == "2026-12-08T10:00:01+00:00", "the first write was pruned"
    await runtime.stop()


async def test_keyset_paging_walks_backwards_by_call_id(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("page")
    for index in range(5):
        await run_turn(runtime, session.id, f"q{index}")

    first = await runtime.console_log_page(session.id, limit=2)
    assert len(first["items"]) == 2
    assert first["has_more"] is True
    assert first["next_before"] == first["items"][-1]["id"]

    second = await runtime.console_log_page(session.id, limit=2, before=first["next_before"])
    assert len(second["items"]) == 2
    assert second["has_more"] is True
    assert second["next_before"] == second["items"][-1]["id"]
    assert {item["id"] for item in first["items"]}.isdisjoint(
        {item["id"] for item in second["items"]}
    )

    last = await runtime.console_log_page(session.id, limit=2, before=second["next_before"])
    assert len(last["items"]) == 1
    assert last["has_more"] is False
    assert last["next_before"] is None
    await runtime.stop()


async def test_a_restarted_runtime_still_reads_the_history(tmp_path):
    first = await make_runtime(tmp_path)
    session = await first.create_session("restart")
    for text in ("one", "two"):
        await run_turn(first, session.id, text)
    await first.stop()

    second = await make_runtime(tmp_path)
    page = await second.console_log_page(session.id, limit=50)
    assert page["source"] == "db"
    assert len(page["items"]) == 2
    assert all(item["id"] for item in page["items"])
    assert all(item["source"] == "db" for item in page["items"])
    assert second.agent.console_log(session.id) == [], "the ring died with the process"
    await second.stop()


async def test_an_unavailable_sqlite_history_falls_back_to_memory(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("fallback")
    await run_turn(runtime, session.id)

    async def broken(*_args, **_kwargs):
        raise RuntimeError("no such table: console_calls")

    runtime.store.list_console_calls = broken  # type: ignore[method-assign]
    page = await runtime.console_log_page(session.id)
    assert page["source"] == "memory"
    assert page["has_more"] is False
    assert len(page["items"]) == 1
    assert page["items"][0]["source"] == "memory"
    assert page["items"][0]["id"].startswith("call_")
    await runtime.stop()


async def test_a_memory_runtime_reports_memory_source(tmp_path):
    runtime = MemoryRuntime(workspace=tmp_path / "ws", provider=EchoProvider(delay=0))
    await runtime.start()
    session = await runtime.create_session("mem")
    await run_turn(runtime, session.id)
    page = await runtime.console_log_page(session.id)
    assert page["source"] == "memory"
    assert page["items"][0]["source"] == "memory"
    assert page["items"][0]["response"]["text_chars"] > 0
    await runtime.stop()
