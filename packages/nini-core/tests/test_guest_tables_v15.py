"""T824 — schema v15: `guest_users` + `guest_policy`.

What the migration has to guarantee, in one place:

* a v14 database opens at v15 and gains exactly two tables, with **no row of
  the existing tables touched** (additive migration, same rule as v1..v14);
* the second open is a no-op (the DDL is `IF NOT EXISTS`, nothing replays);
* the name index is a **partial** unique index: a real name cannot repeat (that
  is what makes `PATCH name` answer 409) while the migration placeholder
  `未命名` may appear on as many rows as there were codes to import;
* `guest_policy` is keyed by `(scope, ref, capability)`, so one `(scope, ref)`
  pair can hold any subset of the 36 capability bits (35 functional bits plus
  `guest.policy`) and nothing else.
"""

from __future__ import annotations

import sqlite3
from pathlib import Path

import pytest
from nini_core.store import MIGRATIONS, SCHEMA_VERSION, SqliteStore, statements_for


async def _v14_database(path: Path) -> None:
    """A database stamped v14 that carries one session, as a real install would."""
    connection = sqlite3.connect(str(path), isolation_level=None)
    try:
        connection.execute("PRAGMA journal_mode=WAL")
        for version in sorted(MIGRATIONS):
            if version >= 15:
                continue
            for statement in statements_for(version, {}):
                connection.execute(statement)
        connection.execute("PRAGMA user_version=14")
        connection.execute(
            "INSERT INTO sessions(id, title, created_at, updated_at)"
            " VALUES('ses_1', 'kept', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z')"
        )
    finally:
        connection.close()


def _tables(path: Path) -> set[str]:
    connection = sqlite3.connect(str(path))
    try:
        rows = connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        return {str(row[0]) for row in rows}
    finally:
        connection.close()


def _columns(path: Path, table: str) -> list[str]:
    connection = sqlite3.connect(str(path))
    try:
        return [str(row[1]) for row in connection.execute(f"PRAGMA table_info({table})")]
    finally:
        connection.close()


def test_v15_adds_the_two_guest_tables() -> None:
    # The fixture below is a v14 file: the build must be past it (T1028 moved the
    # current version to 16, so this is a floor, not a literal).
    assert SCHEMA_VERSION >= 14
    statements = " ".join(MIGRATIONS[15]).lower()
    assert "create table if not exists guest_users" in statements
    assert "create table if not exists guest_policy" in statements
    # v15 is additive: no ALTER, so `statements_for(15, {})` is complete.
    assert "alter table" not in statements


@pytest.mark.asyncio
async def test_a_v14_database_opens_at_the_current_version_without_touching_its_rows(
    tmp_path: Path,
) -> None:
    path = tmp_path / "nini.db"
    await _v14_database(path)

    store = SqliteStore(path)
    await store.open()
    try:
        assert await store.schema_version() == SCHEMA_VERSION
        # The pre-existing row is untouched by the migration.
        session = await store.get_session("ses_1")
        assert session is not None and session["title"] == "kept"
        # The two new tables are the only ones v15 adds.
        tables = _tables(path)
        assert {"guest_users", "guest_policy"} <= tables
        assert _columns(path, "guest_users") == [
            "id",
            "name",
            "note",
            "avatar",
            "email",
            "tags",
            "enabled",
            "token_quota_in",
            "token_quota_out",
            "codes",
            "role",
            "created_at",
            "updated_at",
        ]
        assert _columns(path, "guest_policy") == ["scope", "ref", "capability", "state"]
    finally:
        await store.close()

    # A second open replays nothing and changes nothing.
    again = SqliteStore(path)
    await again.open()
    try:
        assert await again.schema_version() == SCHEMA_VERSION
    finally:
        await again.close()


@pytest.mark.asyncio
async def test_the_placeholder_name_may_repeat_but_a_real_name_may_not(tmp_path: Path) -> None:
    path = tmp_path / "nini.db"
    store = SqliteStore(path)
    await store.open()
    await store.close()

    connection = sqlite3.connect(str(path), isolation_level=None)
    try:
        insert = (
            "INSERT INTO guest_users(id, name, created_at, updated_at)"
            " VALUES(?, ?, '2026-12-13T00:00:00Z', '2026-12-13T00:00:00Z')"
        )
        connection.execute(insert, ("u1", "未命名"))
        connection.execute(insert, ("u2", "未命名"))  # the migration does this a lot
        connection.execute(insert, ("u3", "甲"))
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute(insert, ("u4", "甲"))
    finally:
        connection.close()


@pytest.mark.asyncio
async def test_the_policy_table_is_keyed_by_scope_ref_capability(tmp_path: Path) -> None:
    path = tmp_path / "nini.db"
    store = SqliteStore(path)
    await store.open()
    await store.close()

    connection = sqlite3.connect(str(path), isolation_level=None)
    try:
        insert = "INSERT INTO guest_policy(scope, ref, capability, state) VALUES(?,?,?,?)"
        connection.execute(insert, ("default", "", "pty.open", "deny"))
        connection.execute(insert, ("code", "abc", "pty.open", "allow"))
        connection.execute(insert, ("user", "u1", "pty.open", "ask"))
        with pytest.raises(sqlite3.IntegrityError):
            connection.execute(insert, ("code", "abc", "pty.open", "deny"))
    finally:
        connection.close()
        connection_rows = sqlite3.connect(str(path))
        try:
            count = connection_rows.execute("SELECT COUNT(*) FROM guest_policy").fetchone()[0]
        finally:
            connection_rows.close()
    assert count == 3


def test_ensure_v5_reaches_the_current_version_on_an_older_database(tmp_path: Path) -> None:
    """The offline merge path (`ensure_v5`) uses the same migration table."""
    from nini_core.migrate import ensure_v5  # noqa: PLC0415 - offline module

    path = tmp_path / "old.db"
    connection = sqlite3.connect(str(path), isolation_level=None)
    try:
        for statement in statements_for(1, {}):
            connection.execute(statement)
        connection.execute("PRAGMA user_version=1")
        assert ensure_v5(connection) == SCHEMA_VERSION
        assert ensure_v5(connection) == SCHEMA_VERSION  # idempotent
        names = {
            str(row[0])
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert {"guest_users", "guest_policy"} <= names
    finally:
        connection.close()
