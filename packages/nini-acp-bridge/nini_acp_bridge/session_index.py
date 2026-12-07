"""Durable index of the sessions **Nini created** through this bridge.

An ACP agent keeps its own global history (``opencode`` alone has hundreds of CLI
sessions). ``session/list`` returns *that* history, so using it as the source of
``sessions.list`` leaks sessions Nini never created into the app — they open onto
"no messages" because the bridge has no transcript for them.

The bridge therefore owns the list: every ``sessions.create`` registers a row
here, and ``sessions.list`` reads this index. Storage is a small JSON file under
``--state-dir`` (atomic ``tmp`` + ``os.replace``), so the list survives a bridge
restart instead of emptying out.

Shape (``<state-dir>/sessions.json``)::

    {"version": 1, "sessions": [
      {"id": "ses_…", "title": "…", "cwd": "…", "model": "…",
       "pinned_at": "…", "created_at": "…", "updated_at": "…", "adopted": true}
    ]}

``adopted`` is present only for a session that came from the agent's *own* store
(``sessions.adopt``) instead of ``sessions.create``: it is the bridge's record of
provenance, and a plain create row simply omits that key.

``title`` / ``pinned_at`` / ``model`` are **bridge-local metadata**: ACP has no
rename, pin or per-session model on the agent side, so the row here is the only
place they live. ``pinned_at`` is ``null`` when the session is not pinned;
``model`` is whatever ACP last reported as the effective model.

A missing or corrupt file is *not* fatal: the bridge starts with an empty index
and refills it on the next ``sessions.create``. Capacity matches the in-memory
transcript LRU (500); eviction drops the oldest ``updated_at`` first.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Mapping
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from nini_protocol import Session, SessionStatus, utcnow

from .mapping import parse_time

log = logging.getLogger("nini_acp_bridge.session_index")

SESSION_INDEX_CAPACITY = 500
"""Same bound as the transcript LRU: a long-lived bridge must not grow forever."""

INDEX_VERSION = 1


def _iso(value: datetime) -> str:
    """Serialize like the wire timestamps: UTC ISO-8601 with ms and ``Z``."""
    if value.tzinfo is None:
        value = value.replace(tzinfo=UTC)
    return value.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _session_of(raw: Any) -> Session | None:
    """One stored row → :class:`Session`; junk rows are skipped, never raised."""
    if not isinstance(raw, Mapping):
        return None
    session_id = raw.get("id")
    if not isinstance(session_id, str) or not session_id.strip():
        return None
    created = parse_time(raw.get("created_at"))
    updated = parse_time(raw.get("updated_at"))
    title = raw.get("title")
    cwd = raw.get("cwd")
    model = raw.get("model")
    pinned_at = parse_time(raw.get("pinned_at"))
    return Session(
        id=session_id,
        title=title if isinstance(title, str) and title else "New session",
        cwd=cwd if isinstance(cwd, str) and cwd else None,
        model=model if isinstance(model, str) and model else None,
        status=SessionStatus.IDLE,
        pinned_at=pinned_at,
        created_at=created or updated or utcnow(),
        updated_at=updated or created or utcnow(),
    )


def _row(session: Session, *, adopted: bool = False) -> dict[str, Any]:
    row = {
        "id": session.id,
        "title": session.title,
        "cwd": session.cwd,
        "model": session.model,
        # Bridge-local (§32): ACP has no pin concept, so the row is the store.
        "pinned_at": _iso(session.pinned_at) if session.pinned_at is not None else None,
        "created_at": _iso(session.created_at),
        "updated_at": _iso(session.updated_at),
    }
    if adopted:
        row["adopted"] = True
    return row


class SessionIndex:
    """Bounded, atomically persisted map of ``session id → Session``."""

    def __init__(self, path: str | Path | None = None, *, capacity: int = SESSION_INDEX_CAPACITY):
        self.path = Path(path).expanduser() if path is not None else None
        self.capacity = max(1, int(capacity))
        self._rows: dict[str, Session] = {}
        self._adopted: set[str] = set()
        if self.path is not None:
            self._load()

    # ------------------------------------------------------------------ reads
    def __len__(self) -> int:
        return len(self._rows)

    def __contains__(self, session_id: object) -> bool:
        return session_id in self._rows

    def get(self, session_id: str) -> Session | None:
        return self._rows.get(session_id)

    def is_adopted(self, session_id: str) -> bool:
        """True for a session imported from the agent's own store."""
        return session_id in self._adopted

    def adopted_ids(self) -> set[str]:
        return set(self._adopted)

    def sessions(self) -> list[Session]:
        """Newest first by ``updated_at`` (matches ``sessions.list``)."""
        return sorted(
            self._rows.values(),
            key=lambda session: (session.updated_at, session.id),
            reverse=True,
        )

    def pinned(self, limit: int = 50) -> list[Session]:
        """The `pinned` block (contract §32): newest pin first, at most *limit*.

        Order is ``pinned_at DESC, updated_at DESC, id DESC`` — exactly core's
        ``PINNED_ORDER_BY``. A row is pinned iff ``pinned_at`` is set; pinning is
        bridge-local state (§32 over ACP has no agent-side equivalent).
        """
        rows = [session for session in self._rows.values() if session.pinned_at is not None]
        rows.sort(
            key=lambda session: (session.pinned_at, session.updated_at, session.id),
            reverse=True,
        )
        return rows[: max(1, int(limit))]

    def _load(self) -> None:
        assert self.path is not None
        try:
            raw = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return
        except OSError as exc:  # unreadable file: behave like a first run
            log.warning("cannot read %s (%s); starting with an empty session index", self.path, exc)
            return
        try:
            payload = json.loads(raw or "{}")
        except ValueError as exc:
            log.warning("%s is not valid JSON (%s); starting with an empty index", self.path, exc)
            return
        rows = payload.get("sessions") if isinstance(payload, Mapping) else payload
        if not isinstance(rows, list):
            log.warning("%s has no session list; starting with an empty index", self.path)
            return
        for item in rows:
            session = _session_of(item)
            if session is not None:
                self._rows[session.id] = session
                if isinstance(item, Mapping) and item.get("adopted"):
                    self._adopted.add(session.id)
        self._shrink()

    # ----------------------------------------------------------------- writes
    def upsert(self, session: Session, *, adopted: bool = False) -> None:
        """Record (or refresh) one Nini session and persist the index.

        Refreshing a row (a turn finished, a title changed) never unsets the
        ``adopted`` flag: provenance survives every later write.
        """
        self._rows[session.id] = session
        if adopted:
            self._adopted.add(session.id)
        self._shrink()
        self._persist()

    def remove(self, session_id: str) -> None:
        self._adopted.discard(session_id)
        if self._rows.pop(session_id, None) is not None:
            self._persist()

    def _shrink(self) -> None:
        while len(self._rows) > self.capacity:
            oldest = min(self._rows.values(), key=lambda session: (session.updated_at, session.id))
            del self._rows[oldest.id]
            self._adopted.discard(oldest.id)

    def _persist(self) -> None:
        if self.path is None:
            return
        payload = {
            "version": INDEX_VERSION,
            "sessions": [
                _row(session, adopted=session.id in self._adopted) for session in self.sessions()
            ],
        }
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(self.path.suffix + ".tmp")
            tmp.write_text(json.dumps(payload, ensure_ascii=False) + "\n", encoding="utf-8")
            os.replace(tmp, self.path)
        except OSError as exc:  # a read-only state dir must not kill the bridge
            log.warning("cannot persist %s (%s); the list stays in memory", self.path, exc)


__all__ = ["INDEX_VERSION", "SESSION_INDEX_CAPACITY", "SessionIndex"]
