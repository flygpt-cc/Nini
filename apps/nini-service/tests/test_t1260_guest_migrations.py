"""T857 — the service `guest_db.ensure_schema` replays v15 DDL without core's migrator.

The stub runtime has no core store, so `ensure_schema` creates `guest_users` /
`guest_policy` itself from the *one* definition (`nini_core.store.statements_for`).
That is only safe while v15 is pure `CREATE TABLE` / `CREATE INDEX`: it is not a
second migration. These tests make the rule structural:

* v15's statements are additive only (no ALTER/DROP/UPDATE/DELETE);
* a later migration that touches `guest_users` / `guest_policy` must not be
  silently skipped by `ensure_schema` — it fails loudly instead;
* real v16..v19 ALTERs on *other* tables (permissions/questions/messages) are
  untouched, because those are core-store schema, not guest tables.
"""

from __future__ import annotations

import sqlite3

import pytest
from nini_core.store import MIGRATIONS
from nini_service import guest_db


def test_migrations_only_add_tables_and_indexes() -> None:
    """v15 (what `ensure_schema` replays) is pure CREATE TABLE / CREATE INDEX."""
    guest_db._validate_guest_migrations()
    statements = guest_db.statements_for(guest_db.GUEST_SCHEMA_VERSION, {})
    assert statements == MIGRATIONS[guest_db.GUEST_SCHEMA_VERSION]
    for statement in statements:
        cleaned = guest_db._strip_sql_comments(statement).lower()
        assert (
            cleaned.startswith("create table")
            or cleaned.startswith("create index")
            or cleaned.startswith("create unique index")
        ), statement
        for banned in ("alter ", "drop ", "update ", "delete "):
            assert banned not in cleaned, (banned, statement)


def test_a_future_guest_table_alter_is_rejected() -> None:
    fake = {**MIGRATIONS, 20: ["ALTER TABLE guest_users ADD COLUMN extra TEXT"]}
    with pytest.raises(RuntimeError, match="v20"):
        guest_db._validate_guest_migrations(fake)
    dropped = {**MIGRATIONS, 20: ["DROP TABLE guest_policy"]}
    with pytest.raises(RuntimeError, match="v20"):
        guest_db._validate_guest_migrations(dropped)
    rewritten = {**MIGRATIONS, 20: ["UPDATE guest_users SET enabled = 0"]}
    with pytest.raises(RuntimeError, match="v20"):
        guest_db._validate_guest_migrations(rewritten)


def test_non_guest_alters_in_real_migrations_are_still_allowed() -> None:
    """The gate is about guest tables, not a blanket ban (v16..v19 ALTER others)."""
    assert any(
        "alter table permissions" in guest_db._strip_sql_comments(stmt).lower()
        for stmt in MIGRATIONS[16]
    )
    fake = {**MIGRATIONS, 20: ["ALTER TABLE permissions ADD COLUMN extra TEXT"]}
    guest_db._validate_guest_migrations(fake)


def test_v15_itself_must_stay_additive() -> None:
    fake = {**MIGRATIONS, 15: [*MIGRATIONS[15], "ALTER TABLE guest_users ADD COLUMN x TEXT"]}
    with pytest.raises(RuntimeError):
        guest_db._validate_guest_migrations(fake)


def test_ensure_schema_refuses_a_future_guest_alter(monkeypatch: pytest.MonkeyPatch) -> None:
    """Red before the gate existed: ensure_schema ran v15 and silently ignored v20."""
    fake: dict[int, list[str]] = {
        **MIGRATIONS,
        20: ["ALTER TABLE guest_users ADD COLUMN extra TEXT"],
    }
    monkeypatch.setattr(guest_db, "MIGRATIONS", fake, raising=False)
    connection = sqlite3.connect(":memory:")
    try:
        with pytest.raises(RuntimeError, match="v20"):
            guest_db.ensure_schema(connection)
    finally:
        connection.close()


def test_ensure_schema_still_creates_the_guest_tables_on_a_clean_db() -> None:
    connection = sqlite3.connect(":memory:")
    try:
        guest_db.ensure_schema(connection)
        tables = {
            str(row[0])
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert {"guest_users", "guest_policy"} <= tables
    finally:
        connection.close()
