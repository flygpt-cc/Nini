"""Pinned sessions: store migration, ordering and the §32 list split.

`POST/DELETE /api/sessions/{id}/pin` is only as good as the two layers under it:

* the **store** must add `pinned_at` to an old database without touching rows,
  lift the pin block out of the keyset page, and pin/unpin atomically;
* the **runtime** must be idempotent and publish at most one `session.updated`.

Both stores are pinned here so sqlite and the in-memory double cannot drift.
"""

from __future__ import annotations

import asyncio
import sqlite3
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from core_helpers import event_type
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.errors import SessionNotFound
from nini_core.store import PINNED_LIMIT, SCHEMA_VERSION, MemoryStore, SqliteStore

BASE = datetime(2026, 4, 1, 9, 0, 0, tzinfo=UTC)


def row(
    session_id: str,
    at: datetime,
    *,
    pinned_at: datetime | None = None,
) -> dict[str, Any]:
    stamp = at.isoformat()
    return {
        "id": session_id,
        "title": session_id,
        "cwd": "/tmp/ws",
        "model": "m",
        "status": "idle",
        "pinned_at": pinned_at.isoformat() if pinned_at else None,
        "created_at": stamp,
        "updated_at": stamp,
    }


def ids(rows: list[dict[str, Any]]) -> list[str]:
    return [item["id"] for item in rows]


async def collect(store: Any, limit: int) -> list[str]:
    """Walk `list_sessions_page` to the end (resume from the last row)."""
    seen: list[str] = []
    before: tuple[str, str] | None = None
    for _ in range(200):
        rows, has_more = await store.list_sessions_page(limit, before)
        seen.extend(ids(rows))
        if not has_more:
            return seen
        last = rows[-1]
        before = (last["updated_at"], last["id"])
    raise AssertionError("paging never terminated")


async def open_store(kind: str, tmp_path: Path) -> Any:
    if kind == "sqlite":
        store = SqliteStore(tmp_path / "sessions.db")
    else:
        store = MemoryStore()
    await store.open()
    return store


# --------------------------------------------------------------------- migration
def test_v3_database_gains_pinned_at_without_losing_rows(tmp_path: Path) -> None:
    """An old database (user_version=3, no `pinned_at`) opens and is readable."""

    def seed_old_db(path: Path) -> None:
        # The pre-v4 shape: sessions without `pinned_at`, stamped v3.
        conn = sqlite3.connect(path)
        try:
            conn.executescript(
                """
                CREATE TABLE sessions (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL DEFAULT 'New session',
                    cwd TEXT,
                    model TEXT,
                    status TEXT NOT NULL DEFAULT 'idle',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    source TEXT,
                    source_id TEXT
                );
                CREATE TABLE messages (
                    id TEXT PRIMARY KEY, session TEXT NOT NULL, role TEXT NOT NULL,
                    content TEXT NOT NULL DEFAULT '', data TEXT NOT NULL DEFAULT '{}',
                    created_at TEXT NOT NULL, source TEXT, source_id TEXT
                );
                CREATE TABLE parts (
                    id TEXT PRIMARY KEY, message_id TEXT NOT NULL, session TEXT,
                    idx INTEGER NOT NULL DEFAULT 0, type TEXT NOT NULL, text TEXT,
                    data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL,
                    source TEXT, source_id TEXT
                );
                CREATE TABLE events (
                    seq INTEGER PRIMARY KEY, v INTEGER NOT NULL DEFAULT 1,
                    type TEXT NOT NULL, session TEXT,
                    data TEXT NOT NULL DEFAULT '{}', ts TEXT NOT NULL
                );
                CREATE TABLE permissions (
                    id TEXT PRIMARY KEY, session TEXT NOT NULL, message_id TEXT,
                    tool TEXT NOT NULL, title TEXT NOT NULL DEFAULT '',
                    payload TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending',
                    decision TEXT, by TEXT, created_at TEXT NOT NULL,
                    expires_at TEXT, resolved_at TEXT
                );
                CREATE TABLE import_state (
                    source TEXT NOT NULL, session_id TEXT NOT NULL,
                    last_message_seq INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                    PRIMARY KEY (source, session_id)
                );
                INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)
                VALUES ('ses_old', 'legacy', '/tmp/ws', 'm', 'idle',
                        '2026-01-01T00:00:00+00:00', '2026-01-01T00:00:00+00:00');
                PRAGMA user_version=3;
                """
            )
            conn.commit()
        finally:
            conn.close()

    async def scenario() -> None:
        path = tmp_path / "old.db"
        seed_old_db(path)
        store = SqliteStore(path)
        await store.open()
        try:
            assert await store.schema_version() == SCHEMA_VERSION
            columns = await store._session_columns()
            assert "pinned_at" in columns
            old = await store.get_session("ses_old")
            assert old is not None
            assert old["title"] == "legacy"
            assert old["pinned_at"] is None
            # The old row is pageable and can be pinned afterwards.
            page, has_more = await store.list_sessions_page(10)
            assert ids(page) == ["ses_old"] and has_more is False
            assert await store.set_session_pinned("ses_old", BASE.isoformat()) is True
            assert (await store.get_session("ses_old"))["pinned_at"] == BASE.isoformat()
        finally:
            await store.close()

    asyncio.run(scenario())


# --------------------------------------------------------------------- store pin
@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_pin_is_idempotent_and_order_is_pinned_at_desc(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        store = await open_store(kind, tmp_path)
        try:
            for index in range(3):
                await store.insert_session(row(f"ses_{index}", BASE + timedelta(seconds=index)))

            def minute(value: int) -> str:
                return (BASE + timedelta(minutes=value)).isoformat()

            assert await store.set_session_pinned("ses_1", minute(1))
            # Re-pin: stays pinned, timestamp unchanged, no "change".
            assert await store.set_session_pinned("ses_1", minute(9)) is False
            assert await store.set_session_pinned("ses_2", minute(2))
            assert await store.set_session_pinned("ses_0", minute(3))

            pinned = await store.list_pinned_sessions()
            assert ids(pinned) == ["ses_0", "ses_2", "ses_1"]  # pinned_at DESC
            assert pinned[0]["pinned_at"] == minute(3)

            # items excludes every pinned session, but has_more still describes items.
            page, has_more = await store.list_sessions_page(10)
            assert page == [] and has_more is False

            # Unpin is idempotent and the session returns to items.
            assert await store.set_session_pinned("ses_1", None) is True
            assert await store.set_session_pinned("ses_1", None) is False
            page, _ = await store.list_sessions_page(10)
            assert ids(page) == ["ses_1"]
            assert page[0]["pinned_at"] is None
        finally:
            await store.close()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_items_excludes_only_the_first_50_pinned(kind: str, tmp_path: Path) -> None:
    """55 pinned + 5 plain: pinned=50, the other 5 pinned stay in items."""

    async def scenario() -> None:
        store = await open_store(kind, tmp_path)
        try:
            pinned_ids = [f"ses_pin_{index:02d}" for index in range(PINNED_LIMIT + 5)]
            for offset, session_id in enumerate(pinned_ids):
                await store.insert_session(
                    row(
                        session_id,
                        BASE + timedelta(seconds=offset),
                        pinned_at=BASE + timedelta(minutes=offset),
                    )
                )
            for offset in range(5):
                await store.insert_session(
                    row(f"ses_plain_{offset}", BASE + timedelta(seconds=offset))
                )

            pinned = await store.list_pinned_sessions()
            assert len(pinned) == PINNED_LIMIT
            # Newest pins first; idx 54 was pinned 54 minutes after BASE.
            assert pinned[0]["id"] == "ses_pin_54"
            assert pinned[-1]["id"] == "ses_pin_05"

            seen: list[dict[str, Any]] = []
            before: tuple[str, str] | None = None
            for _ in range(50):
                page, has_more = await store.list_sessions_page(3, before)
                seen.extend(page)
                if not has_more:
                    break
                before = (page[-1]["updated_at"], page[-1]["id"])
            else:  # pragma: no cover - loop guard
                raise AssertionError("paging never terminated")

            seen_ids = ids(seen)
            assert len(seen_ids) == len(set(seen_ids)) == 10
            # The five overflow pins + five plain sessions, no top-50 pin leaked in.
            assert set(seen_ids) == {f"ses_pin_{index:02d}" for index in range(5)} | {
                f"ses_plain_{index}" for index in range(5)
            }
            # Overflow pins keep their pinned_at in items (still rendered as pinned).
            for item in seen:
                if item["id"].startswith("ses_pin_"):
                    assert item["pinned_at"] is not None
                else:
                    assert item["pinned_at"] is None
        finally:
            await store.close()

    asyncio.run(scenario())


# --------------------------------------------------------------------- runtime pin
@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_runtime_pin_events_and_persistence(kind: str, tmp_path: Path) -> None:
    async def make_runtime() -> Any:
        if kind == "sqlite":
            runtime = SqliteRuntime(
                tmp_path / "nini.db",
                workspace=tmp_path / "ws",
                provider=EchoProvider([]),
            )
        else:
            runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
        await runtime.start()
        return runtime

    async def scenario() -> None:
        runtime = await make_runtime()
        try:
            created = []
            for index in range(3):
                created.append(await runtime.create_session(title=f"s{index}"))
            # Deterministic history order (create_session uses the wall clock).
            for index, session in enumerate(created):
                stamp = (BASE + timedelta(seconds=index)).isoformat()
                await runtime.store.update_session(session.id, updated_at=stamp)
            session_id = created[0].id

            pinned = await runtime.pin_session(session_id)
            assert pinned.pinned_at is not None
            events = await runtime.replay(0)
            updates = [
                event
                for event in events
                if event_type(event) == "session.updated"
                and event.data.get("session", {}).get("id") == session_id
            ]
            assert len(updates) == 1
            assert updates[0].data["session"]["pinned_at"] is not None
            first_pin = pinned.pinned_at

            # Idempotent repeat: same timestamp, no second event.
            again = await runtime.pin_session(session_id)
            assert again.pinned_at == first_pin
            assert len(await runtime.replay(0)) == len(events)

            # items excludes the pinned session; pinned carries it.
            items, _, _ = await runtime.page_sessions(10)
            assert session_id not in [item.id for item in items]
            assert [item.id for item in await runtime.list_pinned_sessions()] == [session_id]

            # Unpin: back into items, one more event, detail reflects null.
            unpinned = await runtime.pin_session(session_id, pinned=False)
            assert unpinned.pinned_at is None
            assert (await runtime.get_session(session_id)).pinned_at is None
            assert len(await runtime.replay(0)) == len(events) + 1
            items, _, _ = await runtime.page_sessions(10)
            assert session_id in [item.id for item in items]

            # Unknown session → 404-class error on both directions.
            with pytest.raises(SessionNotFound):
                await runtime.pin_session("ses_missing")
            with pytest.raises(SessionNotFound):
                await runtime.pin_session("ses_missing", pinned=False)
        finally:
            await runtime.stop()

        if kind == "sqlite":
            # Persistence: a brand-new runtime over the same file sees the pin.
            runtime2 = await make_runtime()
            try:
                sessions = await runtime2.list_sessions(10)
                target = next(item for item in sessions if item.id == created[1].id)
                await runtime2.pin_session(target.id)
            finally:
                await runtime2.stop()
            runtime3 = await make_runtime()
            try:
                reopened = await runtime3.get_session(created[1].id)
                assert reopened.pinned_at is not None
                pinned_list = await runtime3.list_pinned_sessions()
                assert [item.id for item in pinned_list] == [created[1].id]
            finally:
                await runtime3.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_concurrent_pin_creates_one_state_and_one_event(kind: str, tmp_path: Path) -> None:
    """Two clients pinning at once: one stored timestamp, one event, no duplicate."""

    async def scenario() -> None:
        if kind == "sqlite":
            runtime = SqliteRuntime(
                tmp_path / "nini.db",
                workspace=tmp_path / "ws",
                provider=EchoProvider([]),
            )
        else:
            runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
        await runtime.start()
        try:
            session = await runtime.create_session(title="race")
            results = await asyncio.gather(
                runtime.pin_session(session.id),
                runtime.pin_session(session.id),
            )
            assert results[0].pinned_at == results[1].pinned_at
            pinned_list = await runtime.list_pinned_sessions()
            assert [item.id for item in pinned_list] == [session.id]
            updates = [
                event for event in await runtime.replay(0) if event_type(event) == "session.updated"
            ]
            assert len(updates) == 1
        finally:
            await runtime.stop()

    asyncio.run(scenario())
