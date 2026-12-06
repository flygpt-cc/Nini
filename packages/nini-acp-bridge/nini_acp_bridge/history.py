"""Durable transcript storage for the ACP bridge (stdlib ``sqlite3`` only).

ACP has no "give me the transcript" call: ``session/load`` **replays** the whole
conversation as ``session/update`` notifications. Holding that in a Python list
would put thousands of messages in memory for every session a user opens, and a
bridge restart would lose them again.

So the bridge appends what it sees into one sqlite file under ``--state-dir``
(``transcripts.db``) and answers ``messages.list`` / ``snapshot`` from it with
SQL ``LIMIT``/``OFFSET``-style keyset paging: only the requested page (≤1000
rows) is ever materialised. Layout::

    sessions(id, title, cwd, updated_at)
    messages(id, session, role, created_at, seq)      -- seq = 1..N per session
    parts(id, message_id, idx, type, text, data)      -- data = full Part JSON
    loaded_sessions(session, loaded_at, source)       -- "session/load" happened

``messages.seq`` is the per-session ordinal the wire already speaks
(``oldest_seq`` is 1-based), which makes ``before=<seq>`` a plain ``seq <``
comparison instead of an ``OFFSET`` scan.

A corrupt file (truncated copy, wrong format) is renamed aside and replaced with
an empty database: a broken cache must never stop the bridge from starting.
"""

from __future__ import annotations

import json
import logging
import os
import sqlite3
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from nini_protocol import Message, MessageRole, Part, Session, utcnow

from . import mapping

log = logging.getLogger("nini_acp_bridge.history")

DEFAULT_MESSAGE_PAGE = 200
"""One ``messages.list`` / ``snapshot`` page when the caller does not say."""
MAX_MESSAGE_PAGE = 1000
"""Hard cap per response: a page is never allowed to grow to a whole history."""

_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL DEFAULT '',
    cwd TEXT,
    updated_at TEXT
);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT,
    seq INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS messages_session_seq ON messages(session, seq);
CREATE TABLE IF NOT EXISTS parts (
    id TEXT PRIMARY KEY,
    message_id TEXT NOT NULL,
    idx INTEGER NOT NULL,
    type TEXT,
    text TEXT,
    data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS parts_message ON parts(message_id, idx);
CREATE TABLE IF NOT EXISTS loaded_sessions (
    session TEXT PRIMARY KEY,
    loaded_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'session/load'
);
"""


def clamp_page(limit: Any, default: int = DEFAULT_MESSAGE_PAGE) -> int:
    """``limit`` → ``1..MAX_MESSAGE_PAGE`` (float/garbage fall back to default)."""
    try:
        value = int(limit)
    except (TypeError, ValueError):
        return default
    return max(1, min(value, MAX_MESSAGE_PAGE))


class TranscriptDB:
    """sqlite-backed transcript: sessions, messages and parts."""

    def __init__(self, path: str | Path | None = None) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self._conn: sqlite3.Connection | None = None
        self._in_batch = False
        if self.path is not None:
            self._conn = self._open(self.path)

    # ------------------------------------------------------------- lifecycle
    def _open(self, path: Path) -> sqlite3.Connection:
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(str(path), timeout=5.0, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        try:
            conn.executescript(_SCHEMA)
            conn.commit()
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            return conn
        except sqlite3.DatabaseError as exc:
            conn.close()
            log.warning("transcripts.db is unusable (%s); rebuilding an empty one", exc)
            self._quarantine(path)
            conn = sqlite3.connect(str(path), timeout=5.0, check_same_thread=False)
            conn.row_factory = sqlite3.Row
            conn.executescript(_SCHEMA)
            conn.commit()
            return conn

    @staticmethod
    def _quarantine(path: Path) -> None:
        target = path.with_name(path.name + ".corrupt")
        try:
            os.replace(path, target)
        except OSError:
            try:
                path.unlink()
            except OSError:
                pass

    def close(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            finally:
                self._conn = None

    def _db(self) -> sqlite3.Connection:
        if self._conn is None:
            # In-memory fallback (tests / throwaway adapters).
            self._conn = sqlite3.connect(":memory:", check_same_thread=False)
            self._conn.row_factory = sqlite3.Row
            self._conn.executescript(_SCHEMA)
        return self._conn

    # --------------------------------------------------------------- batches
    def writer(self) -> TranscriptDB:
        """A second connection on the same file, for a long replay transaction.

        The replay holds one write transaction for its whole duration; sharing the
        main connection would mean a failed replay rolls back whatever a live turn
        persisted in the meantime. A separate connection isolates them (WAL lets
        readers through while the writer waits, ≤ the replay time).
        """
        if self.path is None:
            return self
        return TranscriptDB(self.path)

    def begin(self) -> None:
        """Open one transaction for a replay; :meth:`commit` ends it."""
        if self._in_batch:
            return
        self._db().execute("BEGIN IMMEDIATE")
        self._in_batch = True

    def commit(self) -> None:
        if not self._in_batch:
            return
        self._in_batch = False
        self._db().commit()

    def rollback(self) -> None:
        if not self._in_batch:
            return
        self._in_batch = False
        try:
            self._db().rollback()
        except sqlite3.Error:
            pass

    # --------------------------------------------------------------- sessions
    def upsert_session(self, session: Session) -> None:
        self._db().execute(
            "INSERT INTO sessions(id, title, cwd, updated_at) VALUES(?,?,?,?) "
            "ON CONFLICT(id) DO UPDATE SET title=excluded.title, cwd=excluded.cwd, "
            "updated_at=excluded.updated_at",
            (session.id, session.title, session.cwd, _stamp(session.updated_at)),
        )
        if not self._in_batch:
            self._db().commit()

    def session(self, session_id: str) -> Session | None:
        row = (
            self._db()
            .execute("SELECT id, title, cwd, updated_at FROM sessions WHERE id=?", (session_id,))
            .fetchone()
        )
        if row is None:
            return None
        updated = mapping.parse_time(row["updated_at"])
        return Session(
            id=row["id"],
            title=row["title"] or "New session",
            cwd=row["cwd"],
            updated_at=updated or utcnow(),
            created_at=updated or utcnow(),
        )

    def delete_session(self, session_id: str) -> None:
        conn = self._db()
        ids = [
            row["id"]
            for row in conn.execute("SELECT id FROM messages WHERE session=?", (session_id,))
        ]
        for message_id in ids:
            conn.execute("DELETE FROM parts WHERE message_id=?", (message_id,))
        conn.execute("DELETE FROM messages WHERE session=?", (session_id,))
        conn.execute("DELETE FROM sessions WHERE id=?", (session_id,))
        conn.execute("DELETE FROM loaded_sessions WHERE session=?", (session_id,))
        if not self._in_batch:
            conn.commit()

    def is_loaded(self, session_id: str) -> bool:
        row = (
            self._db()
            .execute("SELECT 1 FROM loaded_sessions WHERE session=?", (session_id,))
            .fetchone()
        )
        return row is not None

    def mark_loaded(self, session_id: str, *, source: str = "session/load") -> None:
        self._db().execute(
            "INSERT OR REPLACE INTO loaded_sessions(session, loaded_at, source) VALUES(?,?,?)",
            (session_id, _stamp(utcnow()), source),
        )
        if not self._in_batch:
            self._db().commit()

    # --------------------------------------------------------------- messages
    def has_messages(self, session_id: str) -> bool:
        row = (
            self._db()
            .execute("SELECT 1 FROM messages WHERE session=? LIMIT 1", (session_id,))
            .fetchone()
        )
        return row is not None

    def count_messages(self, session_id: str) -> int:
        row = (
            self._db()
            .execute("SELECT COUNT(*) AS n FROM messages WHERE session=?", (session_id,))
            .fetchone()
        )
        return int(row["n"]) if row else 0

    def insert_message(self, message: Message) -> int:
        """Append one message and return its 1-based ``seq`` (idempotent by id)."""
        conn = self._db()
        existing = conn.execute("SELECT seq FROM messages WHERE id=?", (message.id,)).fetchone()
        if existing is not None:
            return int(existing["seq"])
        seq = int(
            conn.execute(
                "SELECT COALESCE(MAX(seq), 0) + 1 AS next FROM messages WHERE session=?",
                (message.session,),
            ).fetchone()["next"]
        )
        conn.execute(
            "INSERT OR IGNORE INTO messages(id, session, role, created_at, seq) VALUES(?,?,?,?,?)",
            (
                message.id,
                message.session,
                str(message.role),
                _stamp(message.created_at),
                seq,
            ),
        )
        if not self._in_batch:
            conn.commit()
        return seq

    def page_messages(
        self,
        session_id: str,
        limit: int = DEFAULT_MESSAGE_PAGE,
        before: str | int | None = None,
    ) -> tuple[list[Message], bool, int | None]:
        """One page ending *before* ``before`` (1-based seq or message id).

        Mirrors the original in-memory window exactly: the page is the last
        ``limit`` rows below ``before``, returned oldest-first, and ``has_more``
        says whether older rows exist above it.
        """
        limit = clamp_page(limit)
        conn = self._db()
        max_seq = int(
            conn.execute(
                "SELECT COALESCE(MAX(seq), 0) AS n FROM messages WHERE session=?",
                (session_id,),
            ).fetchone()["n"]
        )
        end = max_seq + 1
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                end = max(0, min(int(token), max_seq + 1))
            else:
                found = conn.execute(
                    "SELECT seq FROM messages WHERE id=? AND session=?", (token, session_id)
                ).fetchone()
                if found is not None:
                    end = int(found["seq"])
        rows = conn.execute(
            "SELECT id, session, role, created_at, seq FROM messages "
            "WHERE session=? AND seq < ? ORDER BY seq DESC LIMIT ?",
            (session_id, end, limit),
        ).fetchall()
        rows = list(reversed(rows))
        items = [self._message_of(row) for row in rows]
        oldest = int(rows[0]["seq"]) if rows else None
        has_more = bool(oldest is not None and oldest > 1)
        return items, has_more, oldest

    def latest(self, session_id: str, limit: int = DEFAULT_MESSAGE_PAGE) -> list[Message]:
        """The newest ``limit`` messages, oldest-first (``snapshot`` shape)."""
        limit = clamp_page(limit)
        rows = (
            self._db()
            .execute(
                "SELECT id, session, role, created_at, seq FROM messages "
                "WHERE session=? ORDER BY seq DESC LIMIT ?",
                (session_id, limit),
            )
            .fetchall()
        )
        return [self._message_of(row) for row in reversed(rows)]

    def _message_of(self, row: sqlite3.Row) -> Message:
        return Message(
            id=row["id"],
            session=row["session"],
            role=row["role"],
            created_at=mapping.parse_time(row["created_at"]) or utcnow(),
            parts=self.message_parts(row["id"]),
        )

    def session_id_of(self, message_id: str) -> str | None:
        row = (
            self._db().execute("SELECT session FROM messages WHERE id=?", (message_id,)).fetchone()
        )
        return str(row["session"]) if row else None

    # ------------------------------------------------------------------ parts
    def upsert_part(self, part: Part) -> None:
        conn = self._db()
        existing = conn.execute("SELECT idx FROM parts WHERE id=?", (part.id,)).fetchone()
        if existing is not None:
            idx = int(existing["idx"])
            conn.execute(
                "UPDATE parts SET type=?, text=?, data=? WHERE id=?",
                (str(part.type), part.text, part.model_dump_json(), part.id),
            )
        else:
            idx = int(
                conn.execute(
                    "SELECT COALESCE(MAX(idx), -1) + 1 AS next FROM parts WHERE message_id=?",
                    (part.message_id,),
                ).fetchone()["next"]
            )
            conn.execute(
                "INSERT INTO parts(id, message_id, idx, type, text, data) VALUES(?,?,?,?,?,?)",
                (part.id, part.message_id, idx, str(part.type), part.text, part.model_dump_json()),
            )
        if not self._in_batch:
            conn.commit()

    def message_parts(self, message_id: str) -> list[Part]:
        rows = (
            self._db()
            .execute("SELECT data FROM parts WHERE message_id=? ORDER BY idx", (message_id,))
            .fetchall()
        )
        parts: list[Part] = []
        for row in rows:
            try:
                parts.append(Part.model_validate(json.loads(row["data"])))
            except (ValueError, TypeError):
                continue
        return parts

    def part(self, part_id: str) -> Part | None:
        row = self._db().execute("SELECT data FROM parts WHERE id=?", (part_id,)).fetchone()
        if row is None:
            return None
        try:
            return Part.model_validate(json.loads(row["data"]))
        except (ValueError, TypeError):
            return None


def _stamp(value: Any) -> str:
    """Timestamps go into sqlite as ISO strings (sortable, readable)."""
    parsed = mapping.parse_time(value) or utcnow()
    return parsed.isoformat()


class ReplayRecorder:
    """Turn ACP ``session/update`` replay frames into durable messages/parts.

    No events are emitted: the host reads history through ``messages.list`` /
    ``snapshot``, and streaming thousands of WS events for a cold history would
    double-render against that snapshot.
    """

    def __init__(self, db: TranscriptDB, session_id: str) -> None:
        self.db = db
        self.session_id = session_id
        self._current: str | None = None
        self._synthetic = 0

    # -------------------------------------------------------------- dispatch
    def feed(self, update: Mapping[str, Any]) -> None:
        kind = mapping.update_kind(update)
        if kind == "user_message_chunk":
            self._chunk(update, "user", "text")
        elif kind == "agent_message_chunk":
            self._chunk(update, "assistant", "text")
        elif kind == "agent_thought_chunk":
            self._chunk(update, "assistant", "reasoning")
        elif kind in ("tool_call", "tool_call_update"):
            self._tool(update)
        elif kind == "plan":
            self._plan(update)
        # usage_update / available_commands_update / unknown: not history

    # ---------------------------------------------------------------- helpers
    def _message(self, update: Mapping[str, Any], role: str) -> str:
        message_id = mapping.message_id_of(update)
        if message_id is None:
            if self._current is not None and role == "user":
                # keep multi-chunk user messages on one row
                return self._current
            self._synthetic += 1
            message_id = f"msg_hist_{self._synthetic}"
            self.db.insert_message(
                Message(id=message_id, session=self.session_id, role=MessageRole(role))
            )
            self._current = message_id
            return message_id
        if message_id != self._current:
            self.db.insert_message(
                Message(id=message_id, session=self.session_id, role=MessageRole(role))
            )
            self._current = message_id
        return message_id

    def _chunk(self, update: Mapping[str, Any], role: str, part_type: str) -> None:
        text = mapping.text_of_content(update.get("content"))
        if not text:
            return
        message_id = self._message(update, role)
        part_id = f"prt_{message_id}_{part_type}"
        part = self.db.part(part_id)
        if part is None:
            part = Part(id=part_id, message_id=message_id, type=part_type, text="")
        part.text = (part.text or "") + text
        self.db.upsert_part(part)

    def _tool(self, update: Mapping[str, Any]) -> None:
        tool_call_id = mapping.tool_call_id_of(update) or f"hist_tool_{self._synthetic}"
        message_id = mapping.message_id_of(update) or self._current
        if message_id is None:
            message_id = self._message({}, "assistant")
        part_id = f"prt_tool_{tool_call_id}"
        part = self.db.part(part_id)
        status = mapping.tool_status_of(update)
        if part is None:
            part = Part(
                id=part_id,
                message_id=message_id,
                type="tool",
                tool=mapping.tool_name_of(update),
                state={"status": status, "input": mapping.tool_input_of(update)},
            )
        state = dict(part.state or {})
        state["status"] = status
        if mapping.tool_input_of(update):
            state["input"] = mapping.tool_input_of(update)
        output = mapping.tool_output_of(update)
        if output is not None and status in ("completed", "failed"):
            state["output"] = output
        part.state = state
        self.db.upsert_part(part)

    def _plan(self, update: Mapping[str, Any]) -> None:
        text = mapping.plan_text(update)
        if not text:
            return
        message_id = mapping.message_id_of(update) or self._current
        if message_id is None:
            message_id = self._message({}, "assistant")
        part_id = f"prt_{message_id}_plan"
        part = self.db.part(part_id)
        if part is None:
            part = Part(id=part_id, message_id=message_id, type="text", text="")
        part.text = text
        self.db.upsert_part(part)


__all__ = [
    "DEFAULT_MESSAGE_PAGE",
    "MAX_MESSAGE_PAGE",
    "ReplayRecorder",
    "TranscriptDB",
    "clamp_page",
]
