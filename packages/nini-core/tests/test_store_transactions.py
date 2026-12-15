"""Two writes on one store must never share a transaction (T958).

`save_console_call` and `import_upsert` are the only writes that span several
statements between ``BEGIN IMMEDIATE`` and ``COMMIT``. Both used to run them on
the store's one shared connection, and the overlap is silent in three measured
ways (10/10 e2e runs reproduced the first):

* two console calls finishing at once (two turns, or an aborted turn's
  ``finally`` racing the next turn) — the second ``BEGIN IMMEDIATE`` raises
  ``cannot start a transaction within a transaction``, and
  ``_persist_console_call`` only *logs* it, so the run still passes 8/8 while a
  ``/consolelog`` row disappears;
* a console save concurrent with an import batch — the same nesting, in the
  other direction;
* a save cancelled at its ``BEGIN`` (an aborted turn is cancelled inside
  ``finally:``, and the statement has already run on the aiosqlite thread) —
  the connection is left inside a transaction nothing commits, so every later
  ``append_event`` joins it and is invisible to any other connection while
  ``EventBus`` advances ``seq`` anyway: events are lost, not delayed.

The fix gives those writers their own connection plus a lock, and settles a
transaction a cancelled run left open. These tests pin the three shapes; each
one fails on the pre-fix store.
"""

from __future__ import annotations

import asyncio
import sqlite3

import pytest
from nini_core.store import IMPORT_SOURCE_OPENCODE, SqliteStore

pytestmark = pytest.mark.asyncio


def console_row(call_id: str, session: str = "ses_x") -> dict:
    return {
        "id": call_id,
        "session": session,
        "turn": f"turn_{call_id}",
        "model": "echo",
        "started_at": "2026-12-13T00:00:00+00:00",
        "finished_at": "2026-12-13T00:00:01+00:00",
        "request": {},
        "prefix": {},
        "usage": {},
        "response": {},
    }


def session_row() -> dict:
    return {
        "id": "oc_ses_1",
        "source_id": "ses_1",
        "title": "demo",
        "cwd": "/tmp/ws",
        "model": "p/m",
        "status": "idle",
        "created_at": "2026-12-01T00:00:00+00:00",
        "updated_at": "2026-12-01T00:00:00+00:00",
    }


async def open_store(tmp_path) -> SqliteStore:
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    return store


async def console_rows(store: SqliteStore) -> int:
    cursor = await store.db.execute("SELECT COUNT(*) FROM console_calls")
    return int((await cursor.fetchone())[0])


async def test_two_console_calls_finishing_together_both_land(tmp_path):
    store = await open_store(tmp_path)
    try:
        results = await asyncio.gather(
            store.save_console_call(console_row("call_a", "ses_a")),
            store.save_console_call(console_row("call_b", "ses_b")),
            return_exceptions=True,
        )
        assert [r for r in results if isinstance(r, BaseException)] == []
        assert await console_rows(store) == 2
    finally:
        await store.close()


async def test_a_console_save_and_an_import_batch_do_not_nest(tmp_path):
    store = await open_store(tmp_path)
    try:
        results = await asyncio.gather(
            store.import_upsert(source=IMPORT_SOURCE_OPENCODE, sessions=[session_row()]),
            store.save_console_call(console_row("call_a")),
            return_exceptions=True,
        )
        assert [r for r in results if isinstance(r, BaseException)] == []
        assert await console_rows(store) == 1
        cursor = await store.db.execute(
            "SELECT COUNT(*) FROM sessions WHERE source=?", (IMPORT_SOURCE_OPENCODE,)
        )
        assert int((await cursor.fetchone())[0]) == 1
    finally:
        await store.close()


async def test_a_cancelled_console_save_does_not_poison_the_connection(tmp_path):
    """The abort path: `_persist_console_call` is cancelled at its first await."""
    path = tmp_path / "nini.db"
    store = await open_store(tmp_path)
    other = sqlite3.connect(path)
    try:
        task = asyncio.ensure_future(store.save_console_call(console_row("call_cancelled")))
        await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        # Nothing may be left open on the serving connection: a leftover
        # transaction would swallow every later event (invisible to `other`).
        assert store.db.in_transaction is False
        await store.append_event(
            seq=1,
            v=1,
            type="part.delta",
            session="ses_x",
            data={"delta": "after the abort"},
            ts="2026-12-13T00:00:01+00:00",
        )
        assert await store.max_seq() == 1
        assert other.execute("SELECT COUNT(*) FROM events").fetchone()[0] == 1
        # And the writer itself keeps working for the next finished call.
        await store.save_console_call(console_row("call_next"))
        assert await console_rows(store) == 1
    finally:
        other.close()
        await store.close()


# ---------------------------------------------------------------------------
# T1006: `:memory:` must fail fast, not silently share the one connection
# ---------------------------------------------------------------------------
async def test_sqlite_memory_store_refuses_the_shared_tx_connection():
    """An in-memory sqlite db is per-connection: there is no second connection.

    The old fallback returned `self.db`, so a multi-statement transaction and a
    concurrent `append_event` would share one connection again — the exact T958
    hole. It is now a loud RuntimeError instead of a silent downgrade.
    """
    store = SqliteStore(":memory:")
    await store.open()
    try:
        with pytest.raises(RuntimeError, match=r":memory:"):
            async with store._write_transaction():
                pass  # pragma: no cover - unreachable
        with pytest.raises(RuntimeError, match=r":memory:"):
            await store.import_upsert(source=IMPORT_SOURCE_OPENCODE, sessions=[session_row()])
        with pytest.raises(RuntimeError, match=r":memory:"):
            await store.save_console_call(console_row("call_mem"))
    finally:
        await store.close()


async def test_sqlite_memory_store_refuses_the_shared_indexer_connection():
    store = SqliteStore(":memory:")
    await store.open()
    try:
        with pytest.raises(RuntimeError, match=r":memory:"):
            await store._bigram_connection()
    finally:
        await store.close()
