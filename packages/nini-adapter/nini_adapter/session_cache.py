"""UI metadata for sessions the **agent** owns (ADR-0006, agent mode v2).

The agent is the source of truth for its own sessions. ``sessions.list`` (the
bridge's ACP ``session/list``, or ``--session-db`` index) decides *which*
sessions exist, and every row fact — ``title``, ``cwd``, ``status``,
``updated_at``, ``project_id``, ``path`` — comes from that live row. This file
only keeps the things an agent has no concept of:

* ``pinned_at``      — contract §32 pin (the agent neither knows nor is told);
* ``title_override`` — a **user** rename (§35), a string or ``null``; ``null``
                       means "use the agent's own title";
* ``model``          — the last model ACP reported as effective (§35.5);
* ``agent``          — the id that claimed the session, so an id whose routing
                       entry was lost can be re-bound to the right agent;
* ``owner_code_id``  — T845: the pairing digest of the **guest** that created
                       the session (``null`` = the host), so the T803 rule
                       ("guest sees ``project_id == "echo"`` or its own rows")
                       still answers after a restart or an agent reap. It is a
                       host-side access-control fact: the agent has no concept
                       of a pairing code and is never sent one, so this file is
                       its only durable home;
* ``owner_since``    — T1040: the **birth instant of the row the owner was
                       stamped on** (the ``created_at`` the agent answered when
                       the session was created). The agent mints the ids, and an
                       id the agent recycles would make an access-control fact
                       apply to a *different* session — the guard compares this
                       stamp with the live row before stamping (see
                       :func:`birth_stamp_allows`).

``cwd`` / ``status`` / ``updated_at`` / ``project_id`` / ``path`` are **not**
written and never read any more: they are the agent's to report. An old file
(``version: 1``) is still *read* — only the keys above are taken from it — and
the next write normalises it to the current shape, dropping the extras.

A session that the agent no longer lists is simply absent from the list; its
metadata row survives (so a pin comes back if the agent lists the id again), but
it does **not** keep the session alive. A corrupt or unreadable file is ignored
with a warning: a cache must never keep the daemon from booting.

Storage is one JSON file, written atomically (``tmp`` + ``os.replace``) with
mode ``0600`` (a user title is user content)::

    {"version": 2,
     "sessions": {
       "ses_…": {"id": "ses_…", "agent": "opencode",
                  "pinned_at": "…", "title_override": "my name", "model": "…",
                  "owner_code_id": "…", "owner_since": "…"}
     }}

Capacity: every pinned row and every row that carries an ``owner_code_id`` is
always kept, plus the most recently written other rows up to :data:`LIMIT`.
Recency is the insertion order of the file's ``sessions`` map (an update moves
an id to the end), so no extra ``updated_at`` field is needed — that field no
longer means anything here.
"""

from __future__ import annotations

import json
import logging
import os
from collections.abc import Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

log = logging.getLogger("nini_adapter.session_cache")

FILE_NAME = "agent_sessions.json"
"""The cache file, in the same directory as ``agents.json``."""

FORMAT_VERSION = 2
"""Current shape: a map of ``session id → UI metadata``."""

LEGACY_FORMAT_VERSION = 1
"""Pre-agent-mode shape (full list rows). Read once, then rewritten as v2."""

LIMIT = 500
"""Non-pinned metadata rows kept on disk.

A session list is a *recent history* index, and pinned rows are always kept, so
500 non-pinned rows is years of a normal user's pins/renames. An evicted row is
not lost data — its agent still owns the conversation and the row reappears with
the agent's own facts; only the local pin/rename/model override for an old,
unpinned session is dropped. **Owner rows are never evicted** (T845): dropping
``owner_code_id`` would silently take a guest's session away from them, and an
access-control fact must not be a function of how many newer sessions exist.
"""

UI_FIELDS: tuple[str, ...] = (
    "id",
    "agent",
    "pinned_at",
    "title_override",
    "model",
    "owner_code_id",
    "owner_since",
)
"""The only fields written to disk (a whitelist, so a message body — or an
agent-owned fact we no longer own — can never leak into the cache)."""

BIRTH_STAMP_TOLERANCE = 60.0
"""Seconds of slack when the owner's birth stamp is compared with a live row.

The two instants come from different clocks (the agent's reply at create time
vs. whatever the agent reports later), so equality is not the question; the
question is whether the live row can *predate* the row the owner was stamped on.
A session's ``created_at`` only ever moves forward (an agent that reports no
``createdAt`` derives it from ``updatedAt``, which advances with every turn), so
a live instant earlier than the stamp by more than this tolerance proves the row
is a **different incarnation** of a recycled id. The same slack absorbs a
sub-second clock difference on a slow create round trip.
"""


class _Unset:
    """Sentinel distinguishing "clear this field" from "leave it alone"."""

    def __repr__(self) -> str:  # pragma: no cover - debug only
        return "<unset>"


_UNSET = _Unset()


@dataclass(frozen=True)
class SessionMeta:
    """One session's adapter-local UI metadata (agent-owned facts excluded)."""

    id: str
    agent: str | None = None
    pinned_at: str | None = None
    title_override: str | None = None
    model: str | None = None
    owner_code_id: str | None = None
    """T845: the pairing digest of the guest that created the row (host = None)."""

    owner_since: str | None = None
    """T1040: the birth instant (the row's ``created_at``) the owner was stamped
    on, ISO-8601. ``None`` on a legacy row written before this field existed."""

    def to_row(self) -> dict[str, Any]:
        row: dict[str, Any] = {"id": self.id}
        if self.agent:
            row["agent"] = self.agent
        if self.pinned_at is not None:
            row["pinned_at"] = self.pinned_at
        if self.title_override is not None:
            row["title_override"] = self.title_override
        if self.model is not None:
            row["model"] = self.model
        if self.owner_code_id is not None:
            row["owner_code_id"] = self.owner_code_id
        if self.owner_since is not None:
            row["owner_since"] = self.owner_since
        return row

    @classmethod
    def from_row(cls, raw: Mapping[str, Any]) -> SessionMeta | None:
        """Take the known keys from one stored row; ignore every other key."""
        session_id = raw.get("id")
        if not isinstance(session_id, str) or not session_id.strip():
            return None

        def _text(key: str) -> str | None:
            value = raw.get(key)
            return value if isinstance(value, str) and value else None

        return cls(
            id=session_id,
            agent=_text("agent"),
            pinned_at=_text("pinned_at"),
            title_override=_text("title_override"),
            model=_text("model"),
            owner_code_id=_text("owner_code_id"),
            owner_since=_text("owner_since"),
        )


class SessionMetaCache:
    """``session id → UI metadata``, optionally persisted as one JSON file."""

    def __init__(self, path: str | Path | None = None, *, limit: int = LIMIT) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self.limit = max(int(limit), 1)
        self._rows: dict[str, SessionMeta] = {}
        #: Last payload written, so a repeated no-op write costs no disk I/O.
        self._written: str | None = None
        if self.path is not None:
            self._load()

    @classmethod
    def beside(cls, bindings_path: str | Path | None) -> SessionMetaCache:
        """The cache that belongs to a bindings file (``<home>/agent_sessions.json``).

        No bindings path means no home to persist to: the cache then lives for the
        lifetime of the router only.
        """
        if bindings_path is None:
            return cls(None)
        return cls(Path(bindings_path).expanduser().with_name(FILE_NAME))

    # ------------------------------------------------------------- protocol
    def __len__(self) -> int:
        return len(self._rows)

    def __contains__(self, session_id: object) -> bool:
        return session_id in self._rows

    def get(self, session_id: str) -> SessionMeta | None:
        return self._rows.get(session_id)

    def agent_of(self, session_id: str) -> str | None:
        meta = self._rows.get(session_id)
        return meta.agent if meta is not None else None

    def owner_of(self, session_id: str) -> str | None:
        """The pairing digest of the guest that created the row (T845), or None."""
        meta = self._rows.get(session_id)
        return meta.owner_code_id if meta is not None else None

    def pinned(self, limit: int = 50) -> list[SessionMeta]:
        """Pinned metadata rows, newest pin first (the pin block's candidate set)."""
        rows = [meta for meta in self._rows.values() if meta.pinned_at is not None]
        rows.sort(key=lambda meta: (str(meta.pinned_at), meta.id), reverse=True)
        return rows[: max(int(limit), 1)]

    def pinned_ids(self) -> set[str]:
        return {meta.id for meta in self._rows.values() if meta.pinned_at is not None}

    def all(self) -> dict[str, SessionMeta]:
        return dict(self._rows)

    # -------------------------------------------------------------- writers
    def touch(self, session_id: str, *, agent: str | None = None) -> None:
        """Remember that *session_id* exists (and which agent claimed it).

        Called for every row a live list reports: the ``agent`` mapping is the
        only fact kept for a plain session. Nothing else about the row is
        written; a no-op costs no disk write.
        """
        if not session_id:
            return
        changed = False
        meta = self._rows.get(session_id)
        if meta is None:
            self._rows.pop(session_id, None)  # re-insert to mark it most recent
            self._rows[session_id] = SessionMeta(id=session_id, agent=agent)
            changed = True
        elif agent and meta.agent != agent:
            self._replace(meta, agent=agent)
            changed = True
        if changed:
            self._trim()
            self.flush()

    def set_pin(self, session_id: str, *, pinned_at: str | None) -> None:
        """Persist (or clear) a pin instant. The agent is never told."""
        self.set_fields(session_id, pinned_at=pinned_at)

    def set_title_override(self, session_id: str, title: str | None) -> None:
        """Persist a user rename (``None`` clears it back to the agent's title)."""
        self.set_fields(session_id, title_override=title)

    def set_model(self, session_id: str, model: str | None) -> None:
        """Persist the last model the agent reported as effective."""
        self.set_fields(session_id, model=model)

    def set_owner(
        self,
        session_id: str,
        owner_code_id: str | None,
        *,
        since: str | None = None,
    ) -> None:
        """Persist the guest that created the row (T845; ``None`` = the host).

        Written once, on the create path: the owner never changes afterwards
        (a session is not handed to another visitor), so the only other writer
        is the T1040 guard **clearing** it when the live row proves to be a
        different incarnation of a recycled id.

        ``since`` (T1040) is the row's ``created_at`` as the agent answered at
        create time — the birth stamp :func:`birth_stamp_allows` compares a later
        live row against. The agent is never told any of this (see the module
        docstring).
        """
        if owner_code_id is None and session_id not in self._rows:
            return  # nothing to clear; do not invent an empty row
        self.set_fields(session_id, owner_code_id=owner_code_id, owner_since=since)

    def set_fields(
        self,
        session_id: str,
        *,
        agent: str | None = None,
        pinned_at: Any = _UNSET,
        title_override: Any = _UNSET,
        model: Any = _UNSET,
        owner_code_id: Any = _UNSET,
        owner_since: Any = _UNSET,
    ) -> None:
        """Update the named metadata keys and persist (an update means recent)."""
        if not session_id:
            return
        meta = self._rows.get(session_id) or SessionMeta(id=session_id)
        changes: dict[str, Any] = {}
        if agent is not None:
            changes["agent"] = agent
        if pinned_at is not _UNSET:
            changes["pinned_at"] = pinned_at or None
        if title_override is not _UNSET:
            clean = title_override.strip() if isinstance(title_override, str) else None
            changes["title_override"] = clean or None
        if model is not _UNSET:
            changes["model"] = model or None
        if owner_code_id is not _UNSET:
            clean_owner = owner_code_id.strip() if isinstance(owner_code_id, str) else None
            changes["owner_code_id"] = clean_owner or None
            if not clean_owner:
                # A cleared owner has no birth stamp: the fact is gone, and a
                # stamp without an owner would be a landmine for the next id.
                changes["owner_since"] = None
        if owner_since is not _UNSET:
            clean_since = owner_since.strip() if isinstance(owner_since, str) else None
            changes["owner_since"] = clean_since or None
        candidate = SessionMeta(
            id=meta.id,
            agent=changes.get("agent", meta.agent),
            pinned_at=changes.get("pinned_at", meta.pinned_at),
            title_override=changes.get("title_override", meta.title_override),
            model=changes.get("model", meta.model),
            owner_code_id=changes.get("owner_code_id", meta.owner_code_id),
            owner_since=changes.get("owner_since", meta.owner_since),
        )
        if candidate == meta and session_id in self._rows:
            return
        self._replace(candidate)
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
            log.warning("could not persist session metadata to %s: %s", self.path, exc)

    # ------------------------------------------------------------ internals
    def _replace(self, meta: SessionMeta, **changes: Any) -> SessionMeta:
        """Update one row and move it to the end (most recently written)."""
        values = {
            "id": meta.id,
            "agent": meta.agent,
            "pinned_at": meta.pinned_at,
            "title_override": meta.title_override,
            "model": meta.model,
            "owner_code_id": meta.owner_code_id,
            "owner_since": meta.owner_since,
        }
        values.update(changes)
        updated = SessionMeta(**values)
        self._rows.pop(updated.id, None)
        self._rows[updated.id] = updated
        return updated

    def _payload(self) -> str:
        return json.dumps(
            {
                "version": FORMAT_VERSION,
                "sessions": {session_id: meta.to_row() for session_id, meta in self._rows.items()},
            },
            ensure_ascii=False,
            indent=2,
            sort_keys=False,
        )

    def _trim(self) -> int:
        """Drop the oldest evictable rows beyond :attr:`limit`.

        Pinned rows always stay, and so do **owner rows** (T845): an evicted
        ``owner_code_id`` would take a guest's session away from them with no
        way to recover it (the agent never knew who asked), so an access-control
        fact is not subject to the recent-history budget.
        """
        evictable = [
            sid
            for sid, meta in self._rows.items()
            if meta.pinned_at is None and meta.owner_code_id is None
        ]
        excess = len(evictable) - self.limit
        if excess <= 0:
            return 0
        for session_id in evictable[:excess]:
            self._rows.pop(session_id, None)
        return excess

    def _load(self) -> None:
        assert self.path is not None
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        except Exception as exc:  # a corrupt cache must not stop the daemon booting
            log.warning("ignoring unreadable session cache %s: %s", self.path, exc)
            return
        if not isinstance(raw, Mapping):
            log.warning("ignoring session cache %s with an unknown shape", self.path)
            return
        version = raw.get("version")
        if version not in (FORMAT_VERSION, LEGACY_FORMAT_VERSION):
            log.warning("ignoring session cache %s with an unknown version %r", self.path, version)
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
            # A legacy row used `id` too; accept either the map key or the row.
            row = dict(value)
            row.setdefault("id", key)
            meta = SessionMeta.from_row(row)
            if meta is None or meta.id != key:
                skipped += 1
                continue
            self._rows[meta.id] = meta
        if skipped:
            log.warning("ignored %d malformed session metadata row(s) in %s", skipped, self.path)
        # A legacy file has extra keys and no guarantee about recency; mark the
        # file stale so the next flush rewrites it in the current shape.
        self._written = None if version == LEGACY_FORMAT_VERSION else self._payload()
        if self._trim():
            self._written = None


#: Backwards-compatible name: the class no longer stores list *rows*, only UI
#: metadata, but an older import path keeps working.
SessionRowCache = SessionMetaCache


def _as_instant(value: Any) -> datetime | None:
    """A datetime or an ISO-8601 string as an aware datetime, or ``None``."""
    if isinstance(value, datetime):
        moment = value
    elif isinstance(value, str) and value.strip():
        try:
            moment = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
        except ValueError:
            return None
    else:
        return None
    return moment if moment.tzinfo is not None else moment.replace(tzinfo=UTC)


def birth_stamp_allows(
    owner_since: Any,
    created_at: Any,
    *,
    tolerance: float = BIRTH_STAMP_TOLERANCE,
) -> bool:
    """May an owner stamped at *owner_since* be applied to a row born *created_at*?

    The guard reads "no" only when the live row **provably predates** the row the
    owner was stamped on: a session cannot have been created before it existed,
    so a live ``created_at`` earlier than the stamp (by more than *tolerance*)
    means the agent handed out the same id for a **different** session — the
    access-control fact must not follow it (fail closed).

    Everything else answers "yes", on purpose:

    * a **newer** live instant is *not* evidence of a different session. The
      agent is free to report no ``createdAt`` at all (the shipped ACP path for
      ``opencode`` reports only ``updatedAt``, and the bridge derives
      ``created_at`` from it), so the instant legitimately moves forward on
      every turn and on every restart. Failing closed there would take a guest's
      own used session away — the exact regression this guard must not create;
    * no stamp (a row written before T1040) or no live instant means there is
      nothing to compare, so the owner is kept (an unknown is not a mismatch).
    """
    stamp = _as_instant(owner_since)
    live = _as_instant(created_at)
    if stamp is None or live is None:
        return True
    return (stamp - live).total_seconds() <= tolerance


__all__ = [
    "BIRTH_STAMP_TOLERANCE",
    "FILE_NAME",
    "FORMAT_VERSION",
    "LEGACY_FORMAT_VERSION",
    "LIMIT",
    "SessionMeta",
    "SessionMetaCache",
    "SessionRowCache",
    "UI_FIELDS",
    "birth_stamp_allows",
]
