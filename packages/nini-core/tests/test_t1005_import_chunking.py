"""T1005 (core side): an import batch no longer holds the write lock for its whole size.

Measured before the split (8-core Mac, load ~200): one 500-message x 6-part
batch held ``BEGIN IMMEDIATE`` ~1.9 s, and a concurrent ``append_event`` waited
7.7 s — past ``BUSY_TIMEOUT_MS`` (5 s), so it needed a retry; on a
request-scoped write that is a ``503 store_busy``. ``import_upsert`` now splits
large message batches into ``IMPORT_TX_MESSAGES`` chunks, writes the cursor only
with the last chunk, and yields at chunk boundaries when a shared-connection
write is waiting (``_waiting_writes``).

These tests pin the structure (chunk sizes, cursor placement, yield boundary
count and its waiting-writer condition), not a wall-clock threshold.
"""

from __future__ import annotations

import asyncio
import sqlite3

import nini_core.store as store_module
import pytest
from nini_core.store import IMPORT_SOURCE_OPENCODE, IMPORT_TX_MESSAGES, SqliteStore

pytestmark = pytest.mark.asyncio

NOW = "2026-12-15T00:00:00+00:00"
SOURCE = IMPORT_SOURCE_OPENCODE


def session_row() -> dict:
    return {
        "id": "oc_ses_1",
        "source_id": "ses_1",
        "title": "demo",
        "cwd": "/tmp/ws",
        "model": "p/m",
        "status": "idle",
        "created_at": NOW,
        "updated_at": NOW,
    }


def message_row(index: int, *, message_id: str | None = None) -> dict:
    mid = message_id or f"oc_msg_{index}"
    return {
        "id": mid,
        "session": "oc_ses_1",
        "role": "assistant",
        "content": f"body {index}",
        "data": {"i": index},
        "created_at": NOW,
        "source_id": f"msg_{index}",
    }


def part_row(index: int, *, message_id: str | None = None, part_id: str | None = None) -> dict:
    mid = message_id or f"oc_msg_{index}"
    pid = part_id or f"oc_part_{index}"
    return {
        "id": pid,
        "message_id": mid,
        "session": "oc_ses_1",
        "idx": 0,
        "type": "text",
        "text": f"part {index}",
        "tool": None,
        "state": {"ok": True},
        "created_at": NOW,
        "source_id": f"part_{index}",
    }


def state_row(seq: int = 11) -> dict:
    return {"session_id": "ses_1", "last_message_seq": seq, "updated_at": NOW}


async def test_large_batch_is_split_into_bounded_transactions(tmp_path, monkeypatch) -> None:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        total = IMPORT_TX_MESSAGES * 2 + 1
        messages = [message_row(i) for i in range(total)]
        parts = [part_row(i) for i in range(total)]
        chunks: list[tuple[int, int, int, int]] = []
        original = store._import_apply_chunk

        async def spy(connection, **kwargs):
            chunks.append(
                (
                    len(kwargs["messages"]),
                    len(kwargs["parts"]),
                    len(kwargs["states"]),
                    len(kwargs["sessions"]),
                )
            )
            return await original(connection, **kwargs)

        yields = 0
        original_yield = store._yield_for_waiting_writers

        async def yield_spy():
            nonlocal yields
            yields += 1
            return await original_yield()

        monkeypatch.setattr(store, "_import_apply_chunk", spy)
        monkeypatch.setattr(store, "_yield_for_waiting_writers", yield_spy)

        first = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=messages,
            parts=parts,
            states=[state_row()],
        )
        expected_chunks = (total + IMPORT_TX_MESSAGES - 1) // IMPORT_TX_MESSAGES
        assert len(chunks) == expected_chunks
        assert all(0 < count <= IMPORT_TX_MESSAGES for count, *_ in chunks)
        assert [count for count, *_ in chunks] == [
            IMPORT_TX_MESSAGES,
            IMPORT_TX_MESSAGES,
            1,
        ]
        assert sum(count for count, *_ in chunks) == total
        assert sum(count for _, count, *_ in chunks) == total
        # sessions in the first chunk only, cursor in the last chunk only
        assert [sessions for *_, sessions in chunks] == [1, 0, 0]
        assert [states for _, _, states, _ in chunks] == [0, 0, 1]
        # one yield per boundary, never after the final chunk
        assert yields == expected_chunks - 1
        assert first["sessions_created"] == 1
        assert first["messages_created"] == total
        assert first["parts_created"] == total

        # Re-running the same big batch is idempotent across chunks too.
        second = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=messages,
            parts=parts,
            states=[state_row(seq=12)],
        )
        assert second["sessions_created"] == 0
        assert second["sessions_updated"] == 1
        assert second["messages_created"] == 0
        assert second["messages_updated"] == total
        assert second["parts_created"] == 0
        assert second["parts_updated"] == total
        assert (await store.import_state(SOURCE, "ses_1"))["last_message_seq"] == 12
    finally:
        await store.close()


async def test_failed_later_chunk_does_not_advance_cursor_and_rerun_is_idempotent(
    tmp_path,
) -> None:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        total = IMPORT_TX_MESSAGES * 2
        messages = [message_row(i) for i in range(total)]
        # PK collision inside the second chunk: same local id as message 0.
        messages[-1] = message_row(total - 1, message_id="oc_msg_0")
        parts = [part_row(i) for i in range(total - 1)]
        with pytest.raises(sqlite3.IntegrityError):
            await store.import_upsert(
                source=SOURCE,
                sessions=[session_row()],
                messages=messages,
                parts=parts,
                states=[state_row()],
            )
        # The first chunk committed (rows are resumable), but the cursor did not
        # move: a re-run must rescan from the old position, never skip rows.
        assert await store.import_state(SOURCE, "ses_1") is None
        assert await store.imported_counts(SOURCE) == {
            "sessions": 1,
            "messages": IMPORT_TX_MESSAGES,
        }
        assert await store.count_messages("oc_ses_1") == IMPORT_TX_MESSAGES

        # Fixing the bad row and re-running converges: earlier rows are updated,
        # the rest created, cursor lands last.
        fixed = [message_row(i) for i in range(total)]
        result = await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=fixed,
            parts=parts,
            states=[state_row()],
        )
        assert result["messages_created"] == IMPORT_TX_MESSAGES
        assert result["messages_updated"] == IMPORT_TX_MESSAGES
        # chunk 1 committed its message rows and their parts before the
        # failure; chunk 2's parts were rolled back with the colliding row.
        assert result["parts_created"] == IMPORT_TX_MESSAGES - 1
        assert result["parts_updated"] == IMPORT_TX_MESSAGES
        assert await store.count_messages("oc_ses_1") == total
        assert (await store.import_state(SOURCE, "ses_1"))["last_message_seq"] == 11
    finally:
        await store.close()


async def test_small_batch_stays_one_transaction(tmp_path, monkeypatch) -> None:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        calls = 0
        original = store._import_apply_chunk

        async def spy(connection, **kwargs):
            nonlocal calls
            calls += 1
            return await original(connection, **kwargs)

        monkeypatch.setattr(store, "_import_apply_chunk", spy)
        await store.import_upsert(
            source=SOURCE,
            sessions=[session_row()],
            messages=[message_row(0)],
            parts=[part_row(0)],
            states=[state_row()],
        )
        assert calls == 1
    finally:
        await store.close()


async def test_yield_waits_only_while_a_write_is_waiting(tmp_path, monkeypatch) -> None:
    store = SqliteStore(tmp_path / "store.db")
    await store.open()
    try:
        real_sleep = asyncio.sleep
        slept: list[float] = []

        async def fake_sleep(delay: float) -> None:
            slept.append(delay)
            await real_sleep(0)

        monkeypatch.setattr(store_module.asyncio, "sleep", fake_sleep)

        # Nobody is waiting on the shared connection: no pause at all.
        await store._yield_for_waiting_writers()
        assert slept == []

        # A waiting write keeps the importer paused until that write lands
        # (or the bounded max wait expires); one poll per loop turn here.
        store._waiting_writes = 1
        loop = asyncio.get_running_loop()
        loop.call_later(0, setattr, store, "_waiting_writes", 0)
        await store._yield_for_waiting_writers()
        assert slept and set(slept) == {store_module.IMPORT_TX_YIELD_POLL_S}
    finally:
        await store.close()
