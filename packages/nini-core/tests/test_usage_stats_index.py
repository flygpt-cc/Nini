"""T823 — schema v20 index for usage aggregation, and the `session_tokens()` keys check.

Two things live here:

1. `console_calls(started_at)` gets an index so `/api/usage/stats` can restrict
   its per-row `json_extract` work to a time window (the database holds 2 M
   events and 100 k+ messages; neither table is touched by the aggregate).
2. The card asked whether `store.session_tokens()` reads a key that does not
   exist (`$.usage.input_tokens` vs `$.usage.input`). It does not: agent rows
   persist `Usage.to_dict()` which writes `input_tokens`/`output_tokens`, and
   `session_tokens()` sums exactly those. `console_calls.usage_json` is the
   separate short-key shape (`input`/`output`/`cached`/`reasoning`). This test
   pins the fact so a future refactor cannot quietly break either side; it is
   a diagnosis, not a fix.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, SqliteStore

pytestmark = pytest.mark.asyncio


async def test_v20_adds_the_console_calls_started_index(tmp_path) -> None:
    assert SCHEMA_VERSION >= 20
    assert 20 in MIGRATIONS
    joined = " ".join(MIGRATIONS[20]).lower()
    assert "idx_console_calls_started" in joined
    assert "console_calls" in joined and "started_at" in joined

    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        cursor = await store.db.execute("PRAGMA index_list(console_calls)")
        indexes = {str(row[1]) for row in await cursor.fetchall()}
        assert "idx_console_calls_started" in indexes
        cursor = await store.db.execute(
            "EXPLAIN QUERY PLAN SELECT SUM(CAST(json_extract(usage_json,'$.input') AS INTEGER))"
            " FROM console_calls WHERE started_at >= ? AND started_at < ?",
            ("2026-12-01T00:00:00", "2026-12-02T00:00:00"),
        )
        plan = [str(row[3]) for row in await cursor.fetchall()]
        assert any("idx_console_calls_started" in line for line in plan), plan
    finally:
        await store.close()


async def test_session_tokens_reads_the_keys_the_agent_actually_persists(tmp_path) -> None:
    runtime = SqliteRuntime(
        db_path=tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("ok")], delay=0),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("tokens")
        await runtime.prompt(session.id, "hello")
        for _ in range(200):
            if not runtime.agent.is_running(session.id):
                break
            await asyncio.sleep(0.01)

        cursor = await runtime.store.db.execute(
            "SELECT data FROM messages WHERE session=?"
            " AND json_extract(data,'$.usage') IS NOT NULL",
            (session.id,),
        )
        rows = [row[0] for row in await cursor.fetchall()]
        assert rows, "the agent persisted a usage block"

        usage_keys = set()
        for raw in rows:
            usage = json.loads(raw).get("usage") or {}
            usage_keys.update(usage)
        assert {"input_tokens", "output_tokens"} <= usage_keys, usage_keys
        # The short key names belong to console_calls.usage_json, not messages.
        assert "input" not in usage_keys and "output" not in usage_keys, usage_keys
        assert await runtime.store.session_tokens(session.id) > 0
    finally:
        await runtime.stop()
