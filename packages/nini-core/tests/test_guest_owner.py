"""T803: `sessions.owner_code_id` — the guest that created a session.

The column exists so "my session" is a stored fact (the host reads it for audit;
the service uses it for the visibility rule), never something inferred from a
header. Two properties are pinned here:

* it round-trips through both stores (sqlite + the in-memory double) and through
  `build_session`;
* it **never reaches the model**: after a real turn the provider's request body
  contains no trace of the digest, system prompt included.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
from pathlib import Path

import pytest
from nini_core import MemoryRuntime
from nini_core.provider.echo import EchoProvider
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, SqliteStore

pytestmark = pytest.mark.asyncio

CODE = "code-id-abcdef0123456789"


def _runtime(tmp_path: Path, provider: EchoProvider | None = None) -> MemoryRuntime:
    return MemoryRuntime(
        workspace=tmp_path / "ws",
        identity_home=tmp_path / "home",
        provider=provider or EchoProvider(),
        model="echo",
    )


async def test_owner_code_id_round_trips_through_the_runtime(tmp_path: Path) -> None:
    runtime = _runtime(tmp_path)
    guest = await runtime.create_session(title="mine", owner_code_id=CODE)
    host = await runtime.create_session(title="theirs")

    # The wire model carries it (host audit) ...
    assert guest.owner_code_id == CODE
    assert host.owner_code_id is None
    # ... and so does the stored row.
    assert (await runtime.store.get_session(guest.id))["owner_code_id"] == CODE
    assert (await runtime.store.get_session(host.id))["owner_code_id"] is None
    # A reread through the store keeps the same answer.
    assert (await runtime.get_session(guest.id)).owner_code_id == CODE


async def test_owner_code_id_never_reaches_the_model(tmp_path: Path) -> None:
    """The digest is audit data, not context: no prompt may contain it."""
    provider = EchoProvider()
    runtime = _runtime(tmp_path, provider)
    session = await runtime.create_session(title="private", agent="echo", owner_code_id=CODE)
    # An echo session never calls the provider; switch it to nini so a real
    # request body exists to inspect.
    await runtime.bind_session_agent(session.id, None)
    await runtime.prompt(session.id, "hello")
    for _ in range(100):
        if provider.calls:
            break
        await asyncio.sleep(0.01)
    assert provider.calls, "the provider was never called"
    # The environment block legitimately names the workspace path, and pytest's
    # tmp_path includes the test function name (`owner_code_id`). Normalise that
    # one path before asserting the field/digest never reaches the model.
    for request in provider.calls:
        serialized = json.dumps(request, ensure_ascii=False)
        for prefix in (str(tmp_path), str(tmp_path.resolve())):
            serialized = serialized.replace(prefix, "<tmp>")
        assert CODE not in serialized
        assert "owner_code_id" not in serialized


def _create_v12_db(path: Path, session_id: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path)
    try:
        for version in range(1, 13):
            for statement in MIGRATIONS[version]:
                conn.execute(statement)
        conn.execute("PRAGMA user_version=12")
        conn.execute(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)"
            " VALUES (?, 'old', '/tmp/ws', 'echo', 'idle', '2026-01-01T00:00:00Z',"
            " '2026-01-01T00:00:00Z')",
            (session_id,),
        )
        conn.commit()
    finally:
        conn.close()


async def test_v12_database_gains_owner_code_id_and_keeps_rows(tmp_path: Path) -> None:
    db = tmp_path / "v12.db"
    _create_v12_db(db, "ses_old")

    store = SqliteStore(db)
    await store.open()
    try:
        assert SCHEMA_VERSION >= 12
        assert await store.schema_version() == SCHEMA_VERSION
        row = await store.get_session("ses_old")
        assert row is not None
        # A pre-T803 row is host-owned: `NULL`, not "" and not a guess.
        assert row["owner_code_id"] is None
    finally:
        await store.close()

    # Reopening is a no-op: `ADD COLUMN` must not be replayed.
    again = SqliteStore(db)
    await again.open()
    try:
        assert await again.schema_version() == SCHEMA_VERSION
        assert (await again.get_session("ses_old"))["owner_code_id"] is None
    finally:
        await again.close()

    conn = sqlite3.connect(db)
    try:
        columns = {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}
        indexes = {row[1] for row in conn.execute("PRAGMA index_list(sessions)")}
    finally:
        conn.close()
    assert "owner_code_id" in columns
    assert "idx_sessions_owner" in indexes


async def test_sqlite_store_writes_the_owner_column(tmp_path: Path) -> None:
    store = SqliteStore(tmp_path / "nini.db")
    await store.open()
    try:
        stamp = "2026-12-13T00:00:00+00:00"
        await store.insert_session(
            {
                "id": "ses_guest",
                "title": "guest",
                "cwd": "/tmp/ws",
                "model": None,
                "status": "idle",
                "created_at": stamp,
                "updated_at": stamp,
                "project_id": "echo",
                "owner_code_id": CODE,
            }
        )
        row = await store.get_session("ses_guest")
        assert row is not None and row["owner_code_id"] == CODE
        # The in-memory twin answers identically (no sqlite columns to fill in).
        from nini_core.store import MemoryStore  # noqa: PLC0415 - parity check

        twin = MemoryStore()
        await twin.insert_session(
            {
                "id": "ses_guest",
                "title": "guest",
                "cwd": "/tmp/ws",
                "created_at": stamp,
                "updated_at": stamp,
                "owner_code_id": CODE,
            }
        )
        assert (await twin.get_session("ses_guest"))["owner_code_id"] == CODE
        await twin.insert_session(
            {
                "id": "ses_host",
                "title": "host",
                "cwd": "/tmp/ws",
                "created_at": stamp,
                "updated_at": stamp,
            }
        )
        assert (await twin.get_session("ses_host"))["owner_code_id"] is None
    finally:
        await store.close()
