"""Last-known session rows, persisted next to ``agents.json`` (ADR-0006).

Listing must never cold-start an agent, so a session of a sleeping agent is
listed from the row the daemon last saw. In memory that is
``AgentRouter._sessions``; this file is the same cache across a restart. Without
it a daemon restart leaves that dict empty and every session of an agent that is
not currently up vanishes from ``GET /api/sessions`` — the user's whole history
disappears until something happens to wake each agent (the bug this module
exists to fix).

Two files, two different facts:

* ``agents.json`` (:class:`~nini_adapter.router.SessionBindings`) — the
  ``session id → agent id`` routing key;
* ``agent_sessions.json`` (this module) — the *row* behind that key.

What is stored is exactly what a **list** needs — ``id, title, status,
updated_at, agent, cwd, project_id, path, pinned_at`` — and *never* message
content: the agent's own store remains the single source of truth for a
conversation, and a list is an index fact. ``created_at`` is not kept either; it
is refreshed with the rest of the row by the first call that actually reaches
the agent.

The file is written atomically (tmp + ``os.replace``) with mode ``0600`` (session
titles are user content), capped at :data:`LIMIT` rows evicted by ``updated_at``,
and a corrupt file is ignored with a warning — a cache must never keep the
daemon from booting.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any

from nini_protocol import Session as WireSession

from .protocol import session_from_wire

log = logging.getLogger("nini_adapter.session_cache")

FILE_NAME = "agent_sessions.json"
"""The cache file, in the same directory as ``agents.json``."""

FORMAT_VERSION = 1
"""Bumped only for a breaking shape change; an unknown version is ignored."""

LIMIT = 500
"""Rows kept on disk. Older rows are evicted by ``updated_at``.

A session list is a *recent history* index: 500 rows is years of a normal
user's conversations, and an unbounded file would grow with every agent in a
long-lived home. An evicted row is not lost data — its agent still owns the
conversation, and it reappears the moment that agent is listed.
"""

ROW_FIELDS: tuple[str, ...] = (
    "id",
    "title",
    "status",
    "updated_at",
    "agent",
    "cwd",
    "project_id",
    "path",
    "pinned_at",
)
"""The only fields written to disk (a whitelist, so a message body can never
leak into a list index). ``project_id`` / ``path`` are protocol *extra* fields
core stamps on a row; pydantic keeps them on the model, so they round-trip."""


def row_of(session: Any) -> dict[str, Any]:
    """The persisted shape of one session row (list fields only, ``None`` dropped)."""
    dumped = session.model_dump(mode="json") if hasattr(session, "model_dump") else dict(session)
    return {
        field: dumped[field]
        for field in ROW_FIELDS
        if field in dumped and dumped[field] is not None
    }


def _updated_key(row: Mapping[str, Any]) -> str:
    """``updated_at`` as a sort key.

    Timestamps are ISO-8601 with a ``Z`` suffix and fixed precision (the wire
    format), so they sort correctly as strings — no clock or timezone parsing.
    """
    return str(row.get("updated_at") or "")


class SessionRowCache:
    """``session id → last known row``, optionally persisted as one JSON file."""

    def __init__(self, path: str | Path | None = None, *, limit: int = LIMIT) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self.limit = max(int(limit), 1)
        self._rows: dict[str, dict[str, Any]] = {}
        #: Last payload written, so a repeated ``put`` of an identical row (every
        #: ``get_session`` remembers the row again) costs no disk write.
        self._written: str | None = None
        if self.path is not None:
            self._load()

    @classmethod
    def beside(cls, bindings_path: str | Path | None) -> SessionRowCache:
        """The cache that belongs to a bindings file (``<home>/agent_sessions.json``).

        No bindings path means no home to persist to: the cache then lives for
        the lifetime of the router only, which is what every in-memory test
        constructs.
        """
        if bindings_path is None:
            return cls(None)
        return cls(Path(bindings_path).expanduser().with_name(FILE_NAME))

    # ------------------------------------------------------------- protocol
    def __len__(self) -> int:
        return len(self._rows)

    def __contains__(self, session_id: object) -> bool:
        return session_id in self._rows

    def get(self, session_id: str) -> WireSession | None:
        row = self._rows.get(session_id)
        if row is None:
            return None
        try:
            return session_from_wire(row)
        except Exception:  # noqa: BLE001 - one junk row must not blind the cache
            return None

    def rows(self) -> dict[str, WireSession]:
        """Every cached row, parsed — the seed for ``AgentRouter._sessions``."""
        out: dict[str, WireSession] = {}
        for session_id, row in self._rows.items():
            try:
                out[session_id] = session_from_wire(row)
            except Exception as exc:  # noqa: BLE001 - skip, never fail the boot
                log.warning("ignoring unparsable cached session %s: %s", session_id, exc)
        return out

    def put(self, session: Any) -> None:
        """Remember one row; a row that did not change is not rewritten."""
        row = row_of(session)
        session_id = row.get("id")
        if not isinstance(session_id, str) or not session_id:
            return
        if self._rows.get(session_id) == row:
            return
        self._rows[session_id] = row
        self._trim()
        self.flush()

    def drop(self, session_id: str) -> None:
        if self._rows.pop(session_id, None) is not None:
            self.flush()

    def flush(self) -> None:
        """Write the file if it changed (atomic tmp + replace, mode ``0600``)."""
        if self.path is None:
            return
        payload = self._payload()
        if payload == self._written:
            return
        tmp = self.path.with_name(self.path.name + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.chmod(tmp, 0o600)  # a pre-existing tmp must not keep looser bits
            os.replace(tmp, self.path)  # atomic: a crash never leaves half a file
            self._written = payload
        except Exception as exc:  # pragma: no cover - disk full / read-only home
            log.warning("could not persist session rows to %s: %s", self.path, exc)

    # ------------------------------------------------------------ internals
    def _payload(self) -> str:
        return json.dumps(
            {"version": FORMAT_VERSION, "sessions": self._rows},
            ensure_ascii=False,
            indent=2,
            sort_keys=True,
        )

    def _trim(self) -> int:
        """Evict the oldest rows beyond :attr:`limit`; returns how many went."""
        excess = len(self._rows) - self.limit
        if excess <= 0:
            return 0
        ordered = sorted(self._rows.items(), key=lambda item: _updated_key(item[1]), reverse=True)
        kept = dict(ordered[: self.limit])
        dropped = len(self._rows) - len(kept)
        self._rows = kept
        return dropped

    def _load(self) -> None:
        assert self.path is not None
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except Exception as exc:  # a corrupt cache must not stop the daemon booting
            log.warning("ignoring unreadable session cache %s: %s", self.path, exc)
            return
        if not isinstance(raw, Mapping) or raw.get("version") != FORMAT_VERSION:
            log.warning("ignoring session cache %s with an unknown shape", self.path)
            return
        sessions = raw.get("sessions")
        if not isinstance(sessions, Mapping):
            log.warning("ignoring session cache %s with no `sessions` map", self.path)
            return
        skipped = 0
        for key, value in sessions.items():
            if not isinstance(key, str) or not isinstance(value, Mapping):
                skipped += 1
                continue
            if value.get("id") != key:
                skipped += 1
                continue
            try:
                session = session_from_wire(value)
            except Exception:  # noqa: BLE001 - one junk row is not a boot failure
                skipped += 1
                continue
            self._rows[session.id] = row_of(session)
        if skipped:
            log.warning("ignored %d malformed session row(s) in %s", skipped, self.path)
        if self._trim():
            self._written = None  # the file is stale now; the next flush rewrites it
        else:
            self._written = self._payload()


__all__ = ["FILE_NAME", "FORMAT_VERSION", "LIMIT", "ROW_FIELDS", "SessionRowCache", "row_of"]
