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
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

import aiosqlite

SCHEMA_VERSION = 1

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

MIGRATIONS: dict[int, list[str]] = {1: _DDL_V1}

_SESSION_FIELDS = {"title", "cwd", "model", "status", "updated_at"}
_MESSAGE_FIELDS = {"content", "role", "data", "created_at"}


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
# Store protocol
# ---------------------------------------------------------------------------


@runtime_checkable
class Store(Protocol):
    async def open(self) -> None: ...

    async def close(self) -> None: ...

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None: ...

    async def get_session(self, session_id: str) -> dict[str, Any] | None: ...

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]: ...

    async def update_session(self, session_id: str, **fields: Any) -> None: ...

    async def delete_session(self, session_id: str) -> None: ...

    # messages
    async def insert_message(self, row: dict[str, Any]) -> None: ...

    async def get_message(self, message_id: str) -> dict[str, Any] | None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[dict[str, Any]]: ...

    async def update_message(self, message_id: str, **fields: Any) -> None: ...

    # parts
    async def upsert_part(self, row: dict[str, Any]) -> None: ...

    async def list_parts(self, message_id: str) -> list[dict[str, Any]]: ...

    async def list_parts_for_session(self, session_id: str) -> list[dict[str, Any]]: ...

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
            for statement in MIGRATIONS[version]:
                await self.db.execute(statement)
            await self.db.execute(f"PRAGMA user_version={version}")
            current = version

    async def schema_version(self) -> int:
        cursor = await self.db.execute("PRAGMA user_version")
        row = await cursor.fetchone()
        return int(row[0]) if row else 0

    # -- sessions ----------------------------------------------------------
    async def insert_session(self, row: dict[str, Any]) -> None:
        await self.db.execute(
            "INSERT INTO sessions(id, title, cwd, model, status, created_at, updated_at)"
            " VALUES(?,?,?,?,?,?,?)",
            (
                row["id"],
                row.get("title") or "New session",
                row.get("cwd"),
                row.get("model"),
                row.get("status") or "idle",
                row["created_at"],
                row["updated_at"],
            ),
        )

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        cursor = await self.db.execute("SELECT * FROM sessions WHERE id=?", (session_id,))
        row = await cursor.fetchone()
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        cursor = await self.db.execute(
            "SELECT * FROM sessions ORDER BY updated_at DESC LIMIT ?", (max(int(limit), 0),)
        )
        return [dict(r) for r in await cursor.fetchall()]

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
        await self.db.execute("DELETE FROM parts WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM messages WHERE session=?", (session_id,))
        await self.db.execute("DELETE FROM permissions WHERE session=?", (session_id,))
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
        await self.db.execute(
            "INSERT INTO events(seq, v, type, session, data, ts) VALUES(?,?,?,?,?,?)",
            (seq, v, type, session, _dumps(data), ts),
        )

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
        self._message_order: list[str] = []
        self._part_order: list[str] = []
        self.opened = False

    async def open(self) -> None:
        self.opened = True

    async def close(self) -> None:
        self.opened = False

    # sessions
    async def insert_session(self, row: dict[str, Any]) -> None:
        self.sessions[row["id"]] = dict(row)

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        row = self.sessions.get(session_id)
        return dict(row) if row else None

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        rows = sorted(self.sessions.values(), key=lambda r: r.get("updated_at") or "", reverse=True)
        return [dict(r) for r in rows[: max(int(limit), 0)]]

    async def update_session(self, session_id: str, **fields: Any) -> None:
        row = self.sessions.get(session_id)
        if row is None:
            return
        row.update({k: v for k, v in fields.items() if k in _SESSION_FIELDS})

    async def delete_session(self, session_id: str) -> None:
        self.sessions.pop(session_id, None)
        for mid in [m["id"] for m in self.messages.values() if m.get("session") == session_id]:
            self.messages.pop(mid, None)
            self._message_order = [x for x in self._message_order if x != mid]
        for pid in [p["id"] for p in self.parts.values() if p.get("session") == session_id]:
            self.parts.pop(pid, None)
            self._part_order = [x for x in self._part_order if x != pid]
        for pid in [p["id"] for p in self.permissions.values() if p.get("session") == session_id]:
            self.permissions.pop(pid, None)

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
