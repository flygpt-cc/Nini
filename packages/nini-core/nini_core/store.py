"""Persistence for sessions, messages, parts, events and permissions.

Two implementations are provided:

* :class:`SqliteStore` — durable, WAL, schema versioned through ``PRAGMA user_version``;
* :class:`MemoryStore` — pure in-process dicts (no sqlite, no files) used by
  :class:`nini_core.memory.MemoryRuntime` and by unit tests.

Both satisfy :class:`Store`, so the engine (bus/agent/runtime) is storage agnostic.

Canonical row shapes (all dicts, timestamps are ISO strings):

``session``     ``{id, title, cwd, model, status, created_at, updated_at}``
``message``     ``{id, session, role, content, data, created_at}``
``part``        ``{id, message_id, session, idx, type, text, tool, state, created_at}``
``event``       ``{seq, v, type, session, data, ts}``
``permission``  ``{id, session, message_id, tool, title, payload, status, decision,
                  by, created_at, expires_at, resolved_at}``
"""

from __future__ import annotations

import json
import re
import sqlite3
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

import aiosqlite

from ._compat import to_iso
from .errors import DuplicateEvent, PromptKeyConflict

# v2 adds `prompt_keys` (idempotency for POST .../prompt). v3 adds the import
# provenance columns (`source`/`source_id` on sessions/messages/parts) and the
# `import_state` cursor. v4 adds `sessions.pinned_at` (contract §32 — pinned
# sessions). v5 adds the `projects` table plus `sessions.project_id` /
# `sessions.path`, the shape one daemon needs to serve every project on the
# machine (docs/IDENTITY.md "Data migration (v5)"). Migrations are additive
# only: an existing v1..v4 database opens, gains the new columns/tables and is
# stamped v5 without touching a single row (see `_migrate`).
SCHEMA_VERSION = 5

#: Provenance recorded in ``sessions``/``messages``/``parts``. Local rows keep
#: ``source = NULL`` and are invisible to the partial unique index, so nothing
#: that existed before v3 can collide with an imported row.
IMPORT_SOURCE_OPENCODE = "opencode"

_DDL_V1: list[str] = [
    """
    CREATE TABLE IF NOT EXISTS sessions (
        id         TEXT PRIMARY KEY,
        title      TEXT NOT NULL DEFAULT 'New session',
        cwd        TEXT,
        model      TEXT,
        status     TEXT NOT NULL DEFAULT 'idle',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC)",
    """
    CREATE TABLE IF NOT EXISTS messages (
        id         TEXT PRIMARY KEY,
        session    TEXT NOT NULL,
        role       TEXT NOT NULL,
        content    TEXT NOT NULL DEFAULT '',
        data       TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session, created_at)",
    """
    CREATE TABLE IF NOT EXISTS parts (
        id         TEXT PRIMARY KEY,
        message_id TEXT NOT NULL,
        session    TEXT,
        idx        INTEGER NOT NULL DEFAULT 0,
        type       TEXT NOT NULL,
        text       TEXT,
        data       TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_parts_message ON parts(message_id, idx)",
    "CREATE INDEX IF NOT EXISTS idx_parts_session ON parts(session)",
    """
    CREATE TABLE IF NOT EXISTS events (
        seq     INTEGER PRIMARY KEY,
        v       INTEGER NOT NULL DEFAULT 1,
        type    TEXT NOT NULL,
        session TEXT,
        data    TEXT NOT NULL DEFAULT '{}',
        ts      TEXT NOT NULL
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_events_session ON events(session, seq)",
    "CREATE INDEX IF NOT EXISTS idx_events_type ON events(type)",
    """
    CREATE TABLE IF NOT EXISTS permissions (
        id          TEXT PRIMARY KEY,
        session     TEXT NOT NULL,
        message_id  TEXT,
        tool        TEXT NOT NULL,
        title       TEXT NOT NULL DEFAULT '',
        payload     TEXT NOT NULL DEFAULT '{}',
        status      TEXT NOT NULL DEFAULT 'pending',
        decision    TEXT,
        by          TEXT,
        created_at  TEXT NOT NULL,
        expires_at  TEXT,
        resolved_at TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_permissions_pending ON permissions(status, session)",
]

_DDL_V2: list[str] = [
    # Idempotency ledger for `POST /api/sessions/{id}/prompt`:
    # (session, client_request_id) -> the message that call produced. The
    # primary key is the cross-process guarantee: a retry (even one that lands
    # on another daemon sharing this database) can never insert a second row,
    # so it can never create a second user message.
    """
    CREATE TABLE IF NOT EXISTS prompt_keys (
        session    TEXT NOT NULL,
        key        TEXT NOT NULL,
        message_id TEXT NOT NULL,
        body_hash  TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        PRIMARY KEY (session, key)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_prompt_keys_expires ON prompt_keys(expires_at)",
]

_DDL_V3: list[str] = [
    # Import provenance (docs/IMPORT_OPENCODE.md §3). `source` stays NULL for
    # local rows; the partial unique indexes only constrain imported rows, so
    # an existing database gains these columns without a single row changing.
    "ALTER TABLE sessions ADD COLUMN source TEXT",
    "ALTER TABLE sessions ADD COLUMN source_id TEXT",
    "ALTER TABLE messages ADD COLUMN source TEXT",
    "ALTER TABLE messages ADD COLUMN source_id TEXT",
    "ALTER TABLE parts ADD COLUMN source TEXT",
    "ALTER TABLE parts ADD COLUMN source_id TEXT",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_sessions_source"
    " ON sessions(source, source_id) WHERE source IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_messages_source"
    " ON messages(source, source_id) WHERE source IS NOT NULL",
    "CREATE UNIQUE INDEX IF NOT EXISTS ux_parts_source"
    " ON parts(source, source_id) WHERE source IS NOT NULL",
    # Per-session cursor: an interrupted import resumes at `seq > last_message_seq`.
    """
    CREATE TABLE IF NOT EXISTS import_state (
        source           TEXT NOT NULL,
        session_id       TEXT NOT NULL,
        last_message_seq INTEGER NOT NULL DEFAULT 0,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (source, session_id)
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_import_state_updated ON import_state(source, updated_at DESC)",
]

_DDL_V4: list[str] = [
    # Contract §32: a session is pinned when `pinned_at` is set (ISO-8601 UTC).
    # NULL keeps the pre-§32 meaning, so every existing row stays unpinned. The
    # column is added behind an explicit `PRAGMA table_info` check in `_migrate`
    # because `ALTER TABLE ... ADD COLUMN` is not idempotent.
    "ALTER TABLE sessions ADD COLUMN pinned_at TEXT",
    "CREATE INDEX IF NOT EXISTS idx_sessions_pinned"
    " ON sessions(pinned_at DESC) WHERE pinned_at IS NOT NULL",
]

_DDL_V5: list[str] = [
    # One host, one database (docs/IDENTITY.md): a project is a row, not a
    # process. `path` is the normalised absolute root and is UNIQUE, so
    # registering the same tree twice can never fork a second project.
    """
    CREATE TABLE IF NOT EXISTS projects (
        id             TEXT PRIMARY KEY,
        path           TEXT UNIQUE,
        name           TEXT NOT NULL DEFAULT '',
        git_common_dir TEXT,
        remote         TEXT,
        created_at     TEXT NOT NULL,
        last_used      TEXT
    )
    """,
    "CREATE INDEX IF NOT EXISTS idx_projects_path ON projects(path)",
    # `path` is the session cwd relative to the project root ('' = root itself,
    # NULL = unknown / legacy project without a filesystem root).
    "ALTER TABLE sessions ADD COLUMN project_id TEXT",
    "ALTER TABLE sessions ADD COLUMN path TEXT",
    "CREATE INDEX IF NOT EXISTS idx_sessions_project_updated"
    " ON sessions(project_id, updated_at DESC)",
]

MIGRATIONS: dict[int, list[str]] = {1: _DDL_V1, 2: _DDL_V2, 3: _DDL_V3, 4: _DDL_V4, 5: _DDL_V5}


def statements_for(version: int, session_columns: set[str]) -> list[str]:
    """`MIGRATIONS[version]`, minus `ADD COLUMN`s whose column already exists.

    Shared by the async store migration and the offline v5 merge
    (:mod:`nini_core.migrate`), so both use exactly one definition of what a
    version upgrade does.
    """
    statements: list[str] = []
    for statement in MIGRATIONS[version]:
        match = _ADD_SESSION_COLUMN_RE.match(statement.strip())
        if match and match.group(1) in session_columns:
            continue
        statements.append(statement)
    return statements

_SESSION_FIELDS = {
    "title",
    "cwd",
    "model",
    "status",
    "pinned_at",
    "updated_at",
    "project_id",
    "path",
}
_MESSAGE_FIELDS = {"content", "role", "data", "created_at"}

#: ``ALTER TABLE sessions ADD COLUMN <name>`` — the statements that are not
#: idempotent and therefore must be skipped when the column already exists.
_ADD_SESSION_COLUMN_RE = re.compile(r"ALTER TABLE sessions ADD COLUMN (\w+)")


def _dumps(value: Any) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False, default=str)


def _loads(raw: str | None) -> dict[str, Any]:
    if not raw:
        return {}
    try:
        value = json.loads(raw)
    except (TypeError, ValueError):
        return {}
    return value if isinstance(value, dict) else {"value": value}


# ---------------------------------------------------------------------------
# import upserts (docs/IMPORT_OPENCODE.md §3)
#
# Every statement is idempotent by construction: the conflict target is the
# partial unique index on (source, source_id), so re-importing the same opencode
# session updates the same row instead of adding a second one. `created` vs
# `updated` is decided by a prefetch of the ids in the batch (SQLite cannot tell
# an ON CONFLICT-updated row from a freshly inserted one).
# ---------------------------------------------------------------------------

_IMPORT_SESSION_SQL = """
    INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at, source, source_id)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        title=excluded.title,
        cwd=excluded.cwd,
        model=excluded.model,
        updated_at=excluded.updated_at,
        status=excluded.status
"""

_IMPORT_MESSAGE_SQL = """
    INSERT INTO messages(id, session, role, content, data, created_at, source, source_id)
    VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        session=excluded.session,
        role=excluded.role,
        content=excluded.content,
        data=excluded.data,
        created_at=excluded.created_at
"""

_IMPORT_PART_SQL = """
    INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at, source,
                      source_id)
    VALUES(?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(source, source_id) WHERE source IS NOT NULL DO UPDATE SET
        message_id=excluded.message_id,
        session=excluded.session,
        idx=excluded.idx,
        type=excluded.type,
        text=excluded.text,
        data=excluded.data,
        created_at=excluded.created_at
"""

_IMPORT_STATE_SQL = """
    INSERT INTO import_state(source, session_id, last_message_seq, updated_at)
    VALUES(?,?,?,?)
    ON CONFLICT(source, session_id) DO UPDATE SET
        last_message_seq=MAX(import_state.last_message_seq, excluded.last_message_seq),
        updated_at=excluded.updated_at
"""


# ---------------------------------------------------------------------------
# Store protocol
# ---------------------------------------------------------------------------

#: Keyset cursor for `list_sessions_page`: the `(updated_at, id)` of the last row
#: an earlier page returned. Both halves are the *stored* strings, so the SQL
#: comparison stays exact (the wire timestamp is truncated to milliseconds and
#: must not be used to resume a page).
SessionCursor = tuple[str, str]

#: What `list_sessions_page` accepts as a resume point.
#:
#: * `SessionCursor` — keyset cursor (exact: timestamp **and** id);
#: * `datetime` — a *legacy* cursor: the value a pre-cursor client sent as
#:   `?before=<updated_at>`. It names an instant, not a row, so there is no id to
#:   break ties with: every row at or after that instant is skipped. Clients that
#:   send the timestamp of the last session they rendered have already seen the
#:   rows at that exact instant, so the only loss is "sessions written in the same
#:   millisecond as the boundary" (bounded and documented in contract §27.5).
SessionBefore = SessionCursor | datetime

#: Total order of the session list: newest first, `id` breaks ties so two rows
#: sharing a timestamp can never be skipped or repeated across pages.
SESSION_ORDER_BY = "updated_at DESC, id DESC"

#: Contract §32: how many pinned sessions the `pinned` array may carry. Pinned
#: rows beyond this window stay in `items` (with `pinned_at` intact), so a user
#: with hundreds of pinned sessions never loses access to the rest of the list.
PINNED_LIMIT = 50

#: Order inside the pinned block: most recently pinned first, `updated_at` then
#: `id` break ties (same total-order discipline as `SESSION_ORDER_BY`, so the
#: array is stable between two reads of an unchanged database).
PINNED_ORDER_BY = "pinned_at DESC, updated_at DESC, id DESC"

#: SQLite allows at most 999 bound variables per statement; stay under it while
#: keeping the number of round-trips low for large pages.
_PARTS_ID_CHUNK = 900


def _as_utc(value: Any) -> datetime | None:
    """Parse a stored ISO timestamp into an aware UTC datetime (`None` if junk).

    Only the in-memory store needs this (sqlite compares the stored text against
    `to_iso(...)`, which is dialect-free); a row written by hand with an
    unparseable `updated_at` cannot be placed relative to a legacy instant and is
    therefore left out of a legacy page.
    """
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=UTC)
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=UTC)


@runtime_checkable
class Store(Protocol):
    async def open(self) -> None: ...

    async def close(self) -> None: ...

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None: ...

    async def get_session(self, session_id: str) -> dict[str, Any] | None: ...

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]: ...

    async def list_sessions_page(
        self, limit: int = 50, before: SessionBefore | None = None
    ) -> tuple[list[dict[str, Any]], bool]: ...

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> list[dict[str, Any]]: ...

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool: ...

    async def update_session(self, session_id: str, **fields: Any) -> None: ...

    async def delete_session(self, session_id: str) -> None: ...

    # messages
    async def insert_message(self, row: dict[str, Any]) -> None: ...

    async def get_message(self, message_id: str) -> dict[str, Any] | None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]: ...

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]: ...

    async def update_message(self, message_id: str, **fields: Any) -> None: ...

    # parts
    async def upsert_part(self, row: dict[str, Any]) -> None: ...

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]: ...

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]: ...

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]: ...

    # events
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None: ...

    async def max_seq(self) -> int: ...

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]: ...

    async def count_since(self, since: int) -> int: ...

    # permissions
    async def insert_permission(self, row: dict[str, Any]) -> None: ...

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None: ...

    async def resolve_permission(
        self, permission_id: str, decision: str, by: str, resolved_at: str
    ) -> bool: ...

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]: ...

    # idempotency (POST .../prompt)
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]: ...

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None: ...

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None: ...

    # import provenance (docs/IMPORT_OPENCODE.md §3)
    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]: ...

    async def imported_session_ids(self, source: str) -> set[str]: ...

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None: ...

    async def imported_counts(self, source: str) -> dict[str, int]: ...

    async def import_cursor(self, source: str) -> dict[str, Any] | None: ...

    # uploads (contract §30)
    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]: ...


# ---------------------------------------------------------------------------
# sqlite implementation
# ---------------------------------------------------------------------------


class SqliteStore:
    """Durable store. Single writer (the service owns the file)."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path).expanduser()
        self._db: aiosqlite.Connection | None = None

    # -- lifecycle ---------------------------------------------------------
    async def open(self) -> None:
        if self._db is not None:
            return
        if str(self.path) != ":memory:":
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self._db = await aiosqlite.connect(str(self.path), isolation_level=None)
        self._db.row_factory = aiosqlite.Row
        await self._db.execute("PRAGMA journal_mode=WAL")
        await self._db.execute("PRAGMA foreign_keys=ON")
        await self._db.execute("PRAGMA busy_timeout=5000")
        await self._migrate()

    async def close(self) -> None:
        if self._db is not None:
            await self._db.close()
            self._db = None

    @property
    def db(self) -> aiosqlite.Connection:
        if self._db is None:
            raise RuntimeError("SqliteStore.open() has not been called")
        return self._db

    async def _migrate(self) -> None:
        cursor = await self.db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        current = int(row[0]) if row else 0
        for version in sorted(MIGRATIONS):
            if version <= current:
                continue
            # One immediate transaction per version: v3's `ALTER TABLE ... ADD
            # COLUMN` is not idempotent, so a crash halfway must not leave a
            # database stamped v2 that already has some v3 columns. The version
            # is re-read *inside* the lock because a second process may have
            # migrated the file while this one was waiting for the write lock.
            await self.db.execute("BEGIN IMMEDIATE")
            try:
                cursor = await self.db.execute("PRAGMA user_version")
                row = await cursor.fetchone()
                locked_version = int(row[0]) if row else 0
                if locked_version >= version:
                    await self.db.execute("COMMIT")
                    current = locked_version
                    continue
                for statement in self._statements_for(version, await self._session_columns()):
                    await self.db.execute(statement)
                await self.db.execute(f"PRAGMA user_version={version}")
                await self.db.execute("COMMIT")
            except BaseException:
                await self.db.execute("ROLLBACK")
                raise
            current = version

    async def schema_version(self) -> int:
        cursor = await self.db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def _session_columns(self) -> set[str]:
        """Column names of `sessions` (the v4 guard: `ADD COLUMN` is not idempotent)."""
        cursor = await self.db.execute("PRAGMA table_info(sessions)")
        return {str(row[1]) for row in await cursor.fetchall()}

    @staticmethod
    def _statements_for(version: int, columns: set[str]) -> list[str]:
        """Migration statements for `version`, minus ones whose end state exists.

        A database can legitimately carry a column while still stamped one
        version lower (a hand-fixed file, a split-brain backup, or a resumed
        v3→v4→v5 upgrade). Re-running ``ALTER TABLE ... ADD COLUMN`` would abort
        the migration, so every added session column is checked with
        ``PRAGMA table_info`` first (v4 `pinned_at`; v5 `project_id`/`path`).
        """
        return statements_for(version, columns)

    # -- sessions ----------------------------------------------------------
    async def insert_session(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at,"
            " pinned_at, project_id, path) VALUES(?,?,?,?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("title") or "New session",
                row.get("cwd"),
                row.get("model"),
                row.get("status") or "idle",
                row["created_at"],
                row["updated_at"],
                row.get("pinned_at"),
                row.get("project_id"),
                row.get("path"),
            ),
        )

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM sessions WHERE id=?", (session_id,))
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        rows, _ = await self.list_sessions_page(limit)
        return rows

    async def list_sessions_page(
        self, limit: int = 50, before: SessionBefore | None = None
    ) -> tuple[list[dict[str, Any]], bool]:
        """One page of sessions, newest first, resuming strictly after `before`.

        `LIMIT ?` asks for `limit + 1` rows: the extra row is only there to
        answer `has_more` exactly (a page that happens to end on the last row
        must say `False`). Keyset paging (`< ts OR (= ts AND id <)`) keeps the
        `idx_sessions_updated` index usable and cannot skip rows when several
        sessions share an `updated_at`.

        A `datetime` boundary is the legacy `?before=<updated_at>` form: it has
        no id, so the whole instant it names is excluded (`updated_at < ts`).
        `to_iso` renders it in the same canonical text the runtime stores, which
        keeps the comparison exact instead of comparing two timestamp dialects.
        """
        size = max(int(limit), 0)
        if size == 0:
            return [], False
        # Contract §32: the pinned block is *not* part of this page. Only the
        # first PINNED_LIMIT pinned rows are lifted out; pinned rows beyond that
        # window remain in `items` (with `pinned_at` intact), so a client that
        # pages through items can still reach them.
        sql = "SELECT * FROM sessions WHERE id NOT IN ("
        sql += "SELECT id FROM sessions WHERE pinned_at IS NOT NULL"
        sql += f" ORDER BY {PINNED_ORDER_BY} LIMIT {PINNED_LIMIT})"
        args: list[Any] = []
        if isinstance(before, datetime):
            sql += " AND updated_at < ?"
            args.append(to_iso(before))
        elif before is not None:
            ts, session_id = before
            sql += " AND (updated_at < ? OR (updated_at = ? AND id < ?))"
            args.extend([ts, ts, session_id])
        sql += f" ORDER BY {SESSION_ORDER_BY} LIMIT ?"
        args.append(size + 1)
        cursor = await self.db.execute(sql, args)
        rows = [dict(row) for row in await cursor.fetchall()]
        return rows[:size], len(rows) > size

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> list[dict[str, Any]]:
        """Contract §32: pinned sessions, most recently pinned first."""
        size = max(int(limit), 0)
        if size == 0:
            return []
        cursor = await self.db.execute(
            f"SELECT * FROM sessions WHERE pinned_at IS NOT NULL"
            f" ORDER BY {PINNED_ORDER_BY} LIMIT ?",
            (size,),
        )
        return [dict(row) for row in await cursor.fetchall()]

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool:
        """Atomically pin (`pinned_at` set) or unpin (`None`); `True` if changed.

        The `AND pinned_at IS [NOT] NULL` guard is the idempotency/concurrency
        guarantee: two clients pinning the same session at once both run this
        UPDATE, exactly one sees `rowcount == 1`, and the stored timestamp is the
        first one — no second timestamp, no duplicate row.
        """
        if pinned_at is None:
            cursor = await self.db.execute(
                "UPDATE sessions SET pinned_at=NULL WHERE id=? AND pinned_at IS NOT NULL",
                (session_id,),
            )
        else:
            cursor = await self.db.execute(
                "UPDATE sessions SET pinned_at=? WHERE id=? AND pinned_at IS NULL",
                (pinned_at, session_id),
            )
        changed = cursor.rowcount > 0
        await cursor.close()
        return changed

    async def update_session(self, session_id: str, **fields: Any) -> None:
        updates = {k: v for k, v in fields.items() if k in _SESSION_FIELDS}
        if not updates:
            return
        assignments = ", ".join(f"{key}=?" for key in updates)
        await self.db.execute(
            f"UPDATE sessions SET {assignments} WHERE id=?",
            (*updates.values(), session_id),
        )

    async def delete_session(self, session_id: str) -> None:
        row = await self.get_session(session_id)
        if row and row.get("source") and row.get("source_id"):
            await self.db.execute(
                "DELETE FROM import_state WHERE source=? AND session_id=?",
                (row["source"], row["source_id"]),
            )
        await self.db.execute("DELETE FROM parts WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM messages WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM permissions WHERE session=?", (session_id,))
        # Contract §30: a delete is physical — no event of the dead session may
        # survive it. The runtime publishes `session.deleted` *after* this call,
        # so exactly one row (the tombstone clients need) remains for the id.
        await self.db.execute("DELETE FROM events WHERE session=?", (session_id,))
        # Idempotency ledger: a deleted session must not answer a later retry
        # with the message id of a row that no longer exists.
        await self.db.execute("DELETE FROM prompt_keys WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM sessions WHERE id=?", (session_id,))

    # -- messages ----------------------------------------------------------
    async def insert_message(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT INTO messages(id, session, role, content, data, created_at)"
            " VALUES(?,?,?,?,?,?)",
            (
                row["id"],
                row.get("session") or row.get("session_id"),
                row.get("role") or "assistant",
                row.get("content") or "",
                _dumps(row.get("data")),
                row["created_at"],
            ),
        )

    async def get_message(self, message_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM messages WHERE id=?", (message_id,))
        row = await cursor.fetchone()
        return self._message_row(row) if row else None

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM messages WHERE session=? ORDER BY rowid DESC LIMIT ?",
            (session_id, max(int(limit), 0)),
        )
        rows = [self._message_row(r) for r in await cursor.fetchall()]
        rows.reverse()
        return rows

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]:
        """Every message of one session, oldest first (no page limit).

        Contract §30 needs the *whole* history to know which uploads a deleted
        session referenced; :meth:`list_messages` is paged for the REST layer.
        """
        cursor = await self.db.execute(
            "SELECT * FROM messages WHERE session=? ORDER BY rowid", (session_id,)
        )
        return [self._message_row(r) for r in await cursor.fetchall()]

    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]:
        """Subset of `needles` still present in any message/part payload (§30).

        ``instr`` is used instead of ``LIKE`` so no character of a sha256 or an
        upload id is a wildcard; a hit only *keeps* a file (a false positive
        leaks bytes, it never deletes something another row still uses).
        """
        found: set[str] = set()
        for needle in {value for value in needles if value}:
            for table in ("messages", "parts"):
                cursor = await self.db.execute(
                    f"SELECT 1 FROM {table} WHERE instr(data, ?) > 0 LIMIT 1", (needle,)
                )
                if await cursor.fetchone() is not None:
                    found.add(needle)
                    break
        return found

    async def update_message(self, message_id: str, **fields: Any) -> None:
        updates = {k: v for k, v in fields.items() if k in _MESSAGE_FIELDS}
        if not updates:
            return
        if "data" in updates:
            updates["data"] = _dumps(updates["data"])
        assignments = ", ".join(f"{key}=?" for key in updates)
        await self.db.execute(
            f"UPDATE messages SET {assignments} WHERE id=?", (*updates.values(), message_id)
        )

    @staticmethod
    def _message_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["data"] = _loads(data.get("data"))
        return data

    # -- parts -------------------------------------------------------------
    async def upsert_part(self, row: dict[str, Any]) -> None:
        payload = _dumps({"tool": row.get("tool"), "state": row.get("state")})
        await self.db.execute(
            "INSERT INTO parts(id, message_id, session, idx, type, text, data, created_at)"
            " VALUES(?,?,?,?,?,?,?,?)"
            " ON CONFLICT(id) DO UPDATE SET text=excluded.text, data=excluded.data,"
            " idx=excluded.idx, type=excluded.type",
            (
                row["id"],
                row["message_id"],
                row.get("session"),
                int(row.get("idx") or 0),
                row.get("type") or "text",
                row.get("text"),
                payload,
                row["created_at"],
            ),
        )

    @staticmethod
    def _part_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        blob = _loads(data.pop("data", None))
        data["tool"] = blob.get("tool")
        data["state"] = blob.get("state")
        return data

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM parts WHERE message_id=? ORDER BY idx, rowid", (message_id,)
        )
        return [self._part_row(r) for r in await cursor.fetchall()]

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM parts WHERE session=? ORDER BY message_id, idx, rowid", (session_id,)
        )
        return [self._part_row(r) for r in await cursor.fetchall()]

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]:
        """Parts of exactly the given messages, in the same total order as
        :meth:`list_parts_for_session` (``message_id, idx, rowid``).

        Ids are deduplicated first (callers may pass a page with repeats when
        paginating) and queried in chunks because a single ``IN (...)`` is
        bounded by SQLite's variable limit (999 by default). ``rowid`` is
        selected explicitly so the merged chunks can be re-sorted into the
        global order a one-shot query would have produced.
        """
        ids = list(dict.fromkeys(message_ids))
        if not ids:
            return []
        rows: list[tuple[Any, ...]] = []
        for start in range(0, len(ids), _PARTS_ID_CHUNK):
            chunk = ids[start : start + _PARTS_ID_CHUNK]
            placeholders = ",".join("?" * len(chunk))
            cursor = await self.db.execute(
                f"SELECT *, rowid AS _rowid FROM parts"
                f" WHERE message_id IN ({placeholders})"
                " ORDER BY message_id, idx, rowid",
                chunk,
            )
            rows.extend(await cursor.fetchall())
        rows.sort(key=lambda r: (r["message_id"], int(r["idx"] or 0), r["_rowid"]))
        parts = []
        for row in rows:
            data = dict(row)
            data.pop("_rowid", None)
            parts.append(self._part_row(data))
        return parts

    # -- events ------------------------------------------------------------
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None:
        """Persist one event; a repeated ``seq`` is refused, never overwritten."""
        try:
            await self.db.execute(
                "INSERT INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)",
                (seq, v, type, session, _dumps(data), ts),
            )
        except sqlite3.IntegrityError as exc:
            if "UNIQUE" not in str(exc).upper():
                raise
            raise DuplicateEvent(
                f"event seq {seq} already exists ({type}); refusing to overwrite"
            ) from None

    async def max_seq(self) -> int:
        cursor = await self.db.execute("SELECT COALESCE(MAX(seq), 0) FROM events")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
            (max(int(since), 0), max(int(limit), 0)),
        )
        return [self._event_row(r) for r in await cursor.fetchall()]

    async def count_since(self, since: int) -> int:
        cursor = await self.db.execute(
            "SELECT COUNT(*) FROM events WHERE seq > ?", (max(int(since), 0),)
        )
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    @staticmethod
    def _event_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["data"] = _loads(data.get("data"))
        return data

    # -- permissions -------------------------------------------------------
    async def insert_permission(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT OR REPLACE INTO permissions(id, session, message_id, tool, title, payload,"
            " status, decision, by, created_at, expires_at, resolved_at)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("session"),
                row.get("message_id"),
                row.get("tool"),
                row.get("title") or "",
                _dumps(row.get("payload")),
                row.get("status") or "pending",
                row.get("decision"),
                row.get("by"),
                row["created_at"],
                row.get("expires_at"),
                row.get("resolved_at"),
            ),
        )

    @staticmethod
    def _permission_row(row: Any) -> dict[str, Any]:
        data = dict(row)
        data["payload"] = _loads(data.get("payload"))
        return data

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM permissions WHERE id=?", (permission_id,))
        row = await cursor.fetchone()
        return self._permission_row(row) if row else None

    async def resolve_permission(
        self, permission_id: str, decision: str, by: str, resolved_at: str
    ) -> bool:
        cursor = await self.db.execute(
            "UPDATE permissions SET status='resolved', decision=?, by=?, resolved_at=?"
            " WHERE id=? AND status='pending'",
            (decision, by, resolved_at, permission_id),
        )
        return cursor.rowcount > 0

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        clauses, params = [], []
        if session is not None:
            clauses.append("session=?")
            params.append(session)
        if status is not None:
            clauses.append("status=?")
            params.append(status)
        where = f" WHERE {' AND '.join(clauses)}" if clauses else ""
        cursor = await self.db.execute(
            f"SELECT * FROM permissions{where} ORDER BY created_at", tuple(params)
        )
        return [self._permission_row(r) for r in await cursor.fetchall()]

    # -- prompt idempotency ------------------------------------------------
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]:
        """Atomically reserve ``(session, key)`` for ``message_id``.

        Returns ``(message_id, created)``. ``created`` is False when the key was
        already claimed and still valid, in which case the stored message id is
        returned and the caller must not create anything. An expired row is
        replaced in the same statement, so the 24 h window never needs a
        cleanup job to stay correct.

        The whole decision is one ``INSERT … ON CONFLICT``: SQLite holds the
        write lock for the statement, so two processes racing on the same
        database cannot both get ``created=True``.

        Timestamps come from ``_compat.iso_now`` (one fixed ISO-8601 UTC shape),
        which is why the expiry comparison can be done in SQL as text.
        """
        cursor = await self.db.execute(
            "INSERT INTO prompt_keys(session, key, message_id, body_hash, created_at, expires_at)"
            " VALUES(?,?,?,?,?,?)"
            " ON CONFLICT(session, key) DO UPDATE SET"
            "   message_id=excluded.message_id,"
            "   body_hash=excluded.body_hash,"
            "   created_at=excluded.created_at,"
            "   expires_at=excluded.expires_at"
            " WHERE prompt_keys.expires_at <= excluded.created_at",
            (session, key, message_id, body_hash, created_at, expires_at),
        )
        created = cursor.rowcount > 0
        if created:
            # Opportunistic hygiene: the ledger only has to answer for 24 h, so
            # drop expired rows while we are already writing. Never touches the
            # row we just claimed (its expiry is in the future).
            await self.db.execute(
                "DELETE FROM prompt_keys WHERE expires_at <= ? AND NOT (session=? AND key=?)",
                (created_at, session, key),
            )
        cursor = await self.db.execute(
            "SELECT message_id, body_hash FROM prompt_keys WHERE session=? AND key=?",
            (session, key),
        )
        row = await cursor.fetchone()
        if row is None:  # pragma: no cover - the insert above always leaves a row
            return message_id, created
        if not created and row["body_hash"] and body_hash and row["body_hash"] != body_hash:
            raise PromptKeyConflict(
                f"client_request_id {key!r} was already used for a different prompt"
            )
        return str(row["message_id"]), created

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None:
        """Give the key back when the original attempt failed before it landed."""
        await self.db.execute(
            "DELETE FROM prompt_keys WHERE session=? AND key=? AND message_id=?",
            (session, key, message_id),
        )

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT * FROM prompt_keys WHERE session=? AND key=?", (session, key)
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    # -- import provenance -------------------------------------------------
    async def _existing_import_ids(
        self, table: str, source: str, source_ids: Sequence[str]
    ) -> set[str]:
        """Source ids already present, queried in chunks small enough for sqlite."""
        found: set[str] = set()
        values = [value for value in source_ids if value]
        for start in range(0, len(values), 900):
            chunk = values[start : start + 900]
            marks = ",".join("?" for _ in chunk)
            cursor = await self.db.execute(
                f"SELECT source_id FROM {table} WHERE source=? AND source_id IN ({marks})",
                (source, *chunk),
            )
            found.update(str(row[0]) for row in await cursor.fetchall())
        return found

    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]:
        """Upsert one import batch atomically; return created/updated counters.

        One ``BEGIN … COMMIT`` per call is what makes an interrupted import
        resumable: either the whole batch (rows + state cursor) lands or nothing
        does, so the cursor never claims a seq that was not written.
        """
        counts = {
            "sessions_created": 0,
            "sessions_updated": 0,
            "messages_created": 0,
            "messages_updated": 0,
            "parts_created": 0,
            "parts_updated": 0,
        }
        await self.db.execute("BEGIN IMMEDIATE")
        try:
            if sessions:
                existing = await self._existing_import_ids(
                    "sessions", source, [row["source_id"] for row in sessions]
                )
                await self.db.executemany(
                    _IMPORT_SESSION_SQL,
                    [
                        (
                            row["id"],
                            row.get("title") or "New session",
                            row.get("cwd"),
                            row.get("model"),
                            row.get("status") or "idle",
                            row["created_at"],
                            row["updated_at"],
                            source,
                            row["source_id"],
                        )
                        for row in sessions
                    ],
                )
                counts["sessions_created"] = len(sessions) - len(existing)
                counts["sessions_updated"] = len(existing)
            if messages:
                existing = await self._existing_import_ids(
                    "messages", source, [row["source_id"] for row in messages]
                )
                await self.db.executemany(
                    _IMPORT_MESSAGE_SQL,
                    [
                        (
                            row["id"],
                            row["session"],
                            row.get("role") or "assistant",
                            row.get("content") or "",
                            _dumps(row.get("data")),
                            row["created_at"],
                            source,
                            row["source_id"],
                        )
                        for row in messages
                    ],
                )
                counts["messages_created"] = len(messages) - len(existing)
                counts["messages_updated"] = len(existing)
            if parts:
                existing = await self._existing_import_ids(
                    "parts", source, [row["source_id"] for row in parts]
                )
                await self.db.executemany(
                    _IMPORT_PART_SQL,
                    [
                        (
                            row["id"],
                            row["message_id"],
                            row.get("session"),
                            int(row.get("idx") or 0),
                            row.get("type") or "text",
                            row.get("text"),
                            _dumps({"tool": row.get("tool"), "state": row.get("state")}),
                            row["created_at"],
                            source,
                            row["source_id"],
                        )
                        for row in parts
                    ],
                )
                counts["parts_created"] = len(parts) - len(existing)
                counts["parts_updated"] = len(existing)
            if states:
                await self.db.executemany(
                    _IMPORT_STATE_SQL,
                    [
                        (
                            source,
                            row["session_id"],
                            int(row.get("last_message_seq") or 0),
                            row["updated_at"],
                        )
                        for row in states
                    ],
                )
            await self.db.execute("COMMIT")
        except BaseException:
            await self.db.execute("ROLLBACK")
            raise
        return counts

    async def imported_session_ids(self, source: str) -> set[str]:
        cursor = await self.db.execute(
            "SELECT source_id FROM sessions WHERE source=? AND source_id IS NOT NULL", (source,)
        )
        return {str(row[0]) for row in await cursor.fetchall()}

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT * FROM import_state WHERE source=? AND session_id=?", (source, session_id)
        )
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def imported_counts(self, source: str) -> dict[str, int]:
        cursor = await self.db.execute(
            "SELECT (SELECT COUNT(*) FROM sessions WHERE source=?),"
            " (SELECT COUNT(*) FROM messages WHERE source=?)",
            (source, source),
        )
        row = await cursor.fetchone()
        return {"sessions": int(row[0]) if row else 0, "messages": int(row[1]) if row else 0}

    async def import_cursor(self, source: str) -> dict[str, Any] | None:
        cursor = await self.db.execute(
            "SELECT session_id, last_message_seq, updated_at FROM import_state"
            " WHERE source=? ORDER BY updated_at DESC LIMIT 1",
            (source,),
        )
        row = await cursor.fetchone()
        if row is None:
            return None
        return {
            "cursor": str(row[0]),
            "last_message_seq": int(row[1]),
            "last_run_at": str(row[2]),
        }


# ---------------------------------------------------------------------------
# in-memory implementation
# ---------------------------------------------------------------------------


class MemoryStore:
    """Volatile store with the same surface as :class:`SqliteStore`."""

    def __init__(self) -> None:
        self.sessions: dict[str, dict[str, Any]] = {}
        self.messages: dict[str, dict[str, Any]] = {}
        self.parts: dict[str, dict[str, Any]] = {}
        self.events: list[dict[str, Any]] = []
        self.permissions: dict[str, dict[str, Any]] = {}
        # (session, client_request_id) -> claim row; same contract as the sqlite
        # table, kept in dict form because a MemoryStore never outlives a process.
        self.prompt_keys: dict[tuple[str, str], dict[str, Any]] = {}
        # Import provenance indexes: (source, source_id) -> local row id.
        self._import_sessions: dict[tuple[str, str], str] = {}
        self._import_messages: dict[tuple[str, str], str] = {}
        self._import_parts: dict[tuple[str, str], str] = {}
        self.import_states: dict[tuple[str, str], dict[str, Any]] = {}
        self._message_order: list[str] = []
        self._part_order: list[str] = []
        self.opened = False

    async def open(self) -> None:
        self.opened = True

    async def close(self) -> None:
        self.opened = False

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None:
        stored = dict(row)
        stored.setdefault("pinned_at", None)
        self.sessions[row["id"]] = stored

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        row = self.sessions.get(session_id)
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        rows, _ = await self.list_sessions_page(limit)
        return rows

    async def list_sessions_page(
        self, limit: int = 50, before: SessionBefore | None = None
    ) -> tuple[list[dict[str, Any]], bool]:
        """Same keyset contract as :meth:`SqliteStore.list_sessions_page`."""
        size = max(int(limit), 0)
        if size == 0:
            return [], False
        # Contract §32: lift only the top PINNED_LIMIT pinned rows out of the
        # page; pinned rows beyond that window stay in `items` like sqlite does.
        pinned_ids = {row["id"] for row in await self.list_pinned_sessions(PINNED_LIMIT)}
        rows = sorted(
            (row for row in self.sessions.values() if row["id"] not in pinned_ids),
            key=lambda r: (r.get("updated_at") or "", r["id"]),
            reverse=True,
        )
        if isinstance(before, datetime):
            # Legacy instant: parse the stored strings instead of comparing two
            # possible timestamp dialects textually.
            rows = [
                row
                for row in rows
                if (stamp := _as_utc(row.get("updated_at"))) is not None and stamp < before
            ]
        elif before is not None:
            rows = [row for row in rows if (row.get("updated_at") or "", row["id"]) < before]
        page = [dict(row) for row in rows[: size + 1]]
        return page[:size], len(page) > size

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> list[dict[str, Any]]:
        """Contract §32: pinned sessions, most recently pinned first."""
        size = max(int(limit), 0)
        if size == 0:
            return []
        rows = [row for row in self.sessions.values() if row.get("pinned_at")]
        rows.sort(
            key=lambda row: (
                row.get("pinned_at") or "",
                row.get("updated_at") or "",
                row["id"],
            ),
            reverse=True,
        )
        return [dict(row) for row in rows[:size]]

    async def set_session_pinned(self, session_id: str, pinned_at: str | None) -> bool:
        """Same atomic pin/unpin contract as :meth:`SqliteStore.set_session_pinned`."""
        row = self.sessions.get(session_id)
        if row is None:
            return False
        if pinned_at is None:
            if row.get("pinned_at") is None:
                return False
            row["pinned_at"] = None
            return True
        if row.get("pinned_at") is not None:
            return False
        row["pinned_at"] = pinned_at
        return True

    async def update_session(self, session_id: str, **fields: Any) -> None:
        row = self.sessions.get(session_id)
        if row is None:
            return
        row.update({k: v for k, v in fields.items() if k in _SESSION_FIELDS})

    async def delete_session(self, session_id: str) -> None:
        imported = self.sessions.get(session_id) or {}
        self.sessions.pop(session_id, None)
        for mid in [m["id"] for m in self.messages.values() if m.get("session") == session_id]:
            self.messages.pop(mid, None)
            self._message_order = [x for x in self._message_order if x != mid]
        for pid in [p["id"] for p in self.parts.values() if p.get("session") == session_id]:
            self.parts.pop(pid, None)
            self._part_order = [x for x in self._part_order if x != pid]
        for pid in [p["id"] for p in self.permissions.values() if p.get("session") == session_id]:
            self.permissions.pop(pid, None)
        # Contract §30: physical delete — no event or idempotency row survives.
        self.events = [event for event in self.events if event.get("session") != session_id]
        self.prompt_keys = {
            slot: value for slot, value in self.prompt_keys.items() if slot[0] != session_id
        }
        if imported.get("source") and imported.get("source_id"):
            slot = (str(imported["source"]), str(imported["source_id"]))
            self._import_sessions.pop(slot, None)
            self.import_states.pop(slot, None)
        self._import_sessions = {
            key: value for key, value in self._import_sessions.items() if value != session_id
        }
        self._import_messages = {
            key: value for key, value in self._import_messages.items() if value in self.messages
        }
        self._import_parts = {
            key: value for key, value in self._import_parts.items() if value in self.parts
        }
        self.import_states = {
            key: value
            for key, value in self.import_states.items()
            if value["session_id"] != session_id
        }

    # messages
    async def insert_message(self, row: dict[str, Any]) -> None:
        self.messages[row["id"]] = dict(row)
        self._message_order.append(row["id"])

    async def get_message(self, message_id: str) -> dict[str, Any] | None:
        row = self.messages.get(message_id)
        return dict(row) if row else None

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]:
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        ids = ids[-max(int(limit), 0) :] if limit else []
        return [dict(self.messages[mid]) for mid in ids]

    async def list_all_messages(self, session_id: str) -> list[dict[str, Any]]:
        ids = [
            mid for mid in self._message_order if self.messages[mid].get("session") == session_id
        ]
        return [dict(self.messages[mid]) for mid in ids]

    async def referenced_uploads(self, needles: Iterable[str]) -> set[str]:
        blobs = [
            json.dumps(row, ensure_ascii=False, default=str)
            for row in (*self.messages.values(), *self.parts.values())
        ]
        found: set[str] = set()
        for needle in {value for value in needles if value}:
            if any(needle in blob for blob in blobs):
                found.add(needle)
        return found

    async def update_message(self, message_id: str, **fields: Any) -> None:
        row = self.messages.get(message_id)
        if row is None:
            return
        row.update({k: v for k, v in fields.items() if k in _MESSAGE_FIELDS})

    # parts
    async def upsert_part(self, row: dict[str, Any]) -> None:
        if row["id"] not in self.parts:
            self._part_order.append(row["id"])
        self.parts[row["id"]] = dict(row)

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]:
        rows = [
            dict(self.parts[pid])
            for pid in self._part_order
            if self.parts[pid].get("message_id") == message_id
        ]
        return sorted(rows, key=lambda r: (int(r.get("idx") or 0),))

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]:
        return [
            dict(self.parts[pid])
            for pid in self._part_order
            if self.parts[pid].get("session") == session_id
        ]

    async def list_parts_for_messages(self, message_ids: Sequence[str]) -> list[dict[str, Any]]:
        wanted = set(message_ids)
        rows = [
            (pos, dict(self.parts[pid]))
            for pos, pid in enumerate(self._part_order)
            if self.parts[pid].get("message_id") in wanted
        ]
        rows.sort(key=lambda item: (item[1]["message_id"], int(item[1].get("idx") or 0), item[0]))
        return [row for _, row in rows]

    # events
    async def append_event(
        self,
        *,
        seq: int,
        v: int,
        type: str,
        session: str | None,
        data: dict[str, Any],
        ts: str,
    ) -> None:
        if any(event["seq"] == seq for event in self.events):
            raise DuplicateEvent(f"event seq {seq} already exists ({type}); refusing to overwrite")
        self.events.append(
            {"seq": seq, "v": v, "type": type, "session": session, "data": data, "ts": ts}
        )

    async def max_seq(self) -> int:
        return self.events[-1]["seq"] if self.events else 0

    async def events_since(self, since: int, limit: int) -> list[dict[str, Any]]:
        rows = [e for e in self.events if e["seq"] > int(since)]
        return [dict(e) for e in rows[: max(int(limit), 0)]]

    async def count_since(self, since: int) -> int:
        return sum(1 for e in self.events if e["seq"] > int(since))

    # permissions
    async def insert_permission(self, row: dict[str, Any]) -> None:
        self.permissions[row["id"]] = dict(row)

    async def get_permission(self, permission_id: str) -> dict[str, Any] | None:
        row = self.permissions.get(permission_id)
        return dict(row) if row else None

    async def resolve_permission(
        self, permission_id: str, decision: str, by: str, resolved_at: str
    ) -> bool:
        row = self.permissions.get(permission_id)
        if row is None or row.get("status") != "pending":
            return False
        row.update(
            {"status": "resolved", "decision": decision, "by": by, "resolved_at": resolved_at}
        )
        return True

    async def list_permissions(
        self, session: str | None = None, status: str | None = None
    ) -> list[dict[str, Any]]:
        rows = list(self.permissions.values())
        if session is not None:
            rows = [r for r in rows if r.get("session") == session]
        if status is not None:
            rows = [r for r in rows if r.get("status") == status]
        return [dict(r) for r in rows]

    # -- prompt idempotency ------------------------------------------------
    async def claim_prompt_key(
        self,
        *,
        session: str,
        key: str,
        message_id: str,
        body_hash: str,
        created_at: str,
        expires_at: str,
    ) -> tuple[str, bool]:
        slot = (session, key)
        claim = self.prompt_keys.get(slot)
        if claim is not None and str(claim["expires_at"]) > str(created_at):
            if claim["body_hash"] and body_hash and claim["body_hash"] != body_hash:
                raise PromptKeyConflict(
                    f"client_request_id {key!r} was already used for a different prompt"
                )
            return str(claim["message_id"]), False
        # Same opportunistic pruning as the sqlite store.
        for stale in [
            other
            for other, row in self.prompt_keys.items()
            if str(row["expires_at"]) <= str(created_at)
        ]:
            self.prompt_keys.pop(stale, None)
        self.prompt_keys[slot] = {
            "session": session,
            "key": key,
            "message_id": message_id,
            "body_hash": body_hash,
            "created_at": created_at,
            "expires_at": expires_at,
        }
        return message_id, True

    async def release_prompt_key(self, session: str, key: str, message_id: str) -> None:
        claim = self.prompt_keys.get((session, key))
        if claim is not None and claim["message_id"] == message_id:
            self.prompt_keys.pop((session, key), None)

    async def get_prompt_key(self, session: str, key: str) -> dict[str, Any] | None:
        claim = self.prompt_keys.get((session, key))
        return dict(claim) if claim else None

    # -- import provenance -------------------------------------------------
    async def import_upsert(
        self,
        *,
        source: str,
        sessions: Sequence[dict[str, Any]] = (),
        messages: Sequence[dict[str, Any]] = (),
        parts: Sequence[dict[str, Any]] = (),
        states: Sequence[dict[str, Any]] = (),
    ) -> dict[str, int]:
        counts = {
            "sessions_created": 0,
            "sessions_updated": 0,
            "messages_created": 0,
            "messages_updated": 0,
            "parts_created": 0,
            "parts_updated": 0,
        }
        for row in sessions:
            key = (source, row["source_id"])
            local_id = self._import_sessions.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            if local_id is not None:
                current = self.sessions[local_id]
                for field in ("title", "cwd", "model", "status", "updated_at"):
                    if field in stored:
                        current[field] = stored[field]
                counts["sessions_updated"] += 1
                continue
            self.sessions[row["id"]] = stored
            self._import_sessions[key] = row["id"]
            counts["sessions_created"] += 1
        for row in messages:
            key = (source, row["source_id"])
            local_id = self._import_messages.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            if local_id is not None:
                self.messages[local_id].update(stored)
                counts["messages_updated"] += 1
                continue
            self.messages[row["id"]] = stored
            self._message_order.append(row["id"])
            self._import_messages[key] = row["id"]
            counts["messages_created"] += 1
        for row in parts:
            key = (source, row["source_id"])
            local_id = self._import_parts.get(key)
            stored = dict(row)
            stored["source"] = source
            stored["source_id"] = row["source_id"]
            if local_id is not None:
                self.parts[local_id].update(stored)
                counts["parts_updated"] += 1
                continue
            self.parts[row["id"]] = stored
            self._part_order.append(row["id"])
            self._import_parts[key] = row["id"]
            counts["parts_created"] += 1
        for row in states:
            key = (source, row["session_id"])
            current = self.import_states.get(key)
            seq = int(row.get("last_message_seq") or 0)
            if current is None:
                self.import_states[key] = {
                    "source": source,
                    "session_id": row["session_id"],
                    "last_message_seq": seq,
                    "updated_at": row["updated_at"],
                }
            else:
                current["last_message_seq"] = max(int(current["last_message_seq"]), seq)
                current["updated_at"] = row["updated_at"]
        return counts

    async def imported_session_ids(self, source: str) -> set[str]:
        return {
            source_id for (row_source, source_id) in self._import_sessions if row_source == source
        }

    async def import_state(self, source: str, session_id: str) -> dict[str, Any] | None:
        row = self.import_states.get((source, session_id))
        return dict(row) if row else None

    async def imported_counts(self, source: str) -> dict[str, int]:
        sessions = sum(1 for key in self._import_sessions if key[0] == source)
        messages = sum(1 for key in self._import_messages if key[0] == source)
        return {"sessions": sessions, "messages": messages}

    async def import_cursor(self, source: str) -> dict[str, Any] | None:
        rows = [row for (row_source, _), row in self.import_states.items() if row_source == source]
        if not rows:
            return None
        latest = max(rows, key=lambda row: str(row["updated_at"]))
        return {
            "cursor": latest["session_id"],
            "last_message_seq": int(latest["last_message_seq"]),
            "last_run_at": latest["updated_at"],
        }
