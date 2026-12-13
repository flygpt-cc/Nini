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
mode ``0600`` (a user title is user content). **That file may have two live
writers inside one daemon** (T1038): the router's cache in multi-adapter mode and
a bare ``RemoteRuntime``'s ``owners_path`` store in single-adapter mode both point
at ``agent_sessions.json``. Every write is therefore a *merge* over a fresh read
of the file, never a snapshot of one instance's map — see
:meth:`SessionMetaCache.flush`::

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
import threading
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

_WRITER_LOCK = threading.Lock()
_PATH_LOCKS: dict[str, threading.Lock] = {}


def _path_lock(path: Path) -> threading.Lock:
    """One lock per metadata file, so a read-merge-write cannot interleave.

    Two instances over one file are the *supported* arrangement since T1038, and
    a merge only holds if no other writer slips between the read and the write.
    In-process only: the daemon is one process per ``$NINI_HOME``, and the write
    itself is still atomic (``tmp`` + ``os.replace``), so a second *process*
    sharing a home degrades to last-writer-wins rather than a torn file.
    """
    key = os.path.abspath(str(path))
    with _WRITER_LOCK:
        return _PATH_LOCKS.setdefault(key, threading.Lock())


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
    """``session id → UI metadata``, optionally persisted as one JSON file.

    The file can have **two live writers in one daemon** (T1038): the router's
    cache in multi-adapter mode and a ``RemoteRuntime`` wired with ``owners_path``
    in single-adapter mode point at the same ``agent_sessions.json``. Nothing here
    requires an instance to be the file's only owner: each write replays this
    instance's own changes over a fresh read instead of publishing its whole
    map (:meth:`flush`), so the arrangement is safe instead of silently lossy.
    """

    def __init__(self, path: str | Path | None = None, *, limit: int = LIMIT) -> None:
        self.path = Path(path).expanduser() if path is not None else None
        self.limit = max(int(limit), 1)
        self._rows: dict[str, SessionMeta] = {}
        #: Rows this instance changed since its last flush: ``id → row`` to write,
        #: or ``None`` to delete. The journal is what makes a write a *merge* —
        #: replaying it over a fresh read cannot publish a stale snapshot, and a
        #: recorded delete still deletes (so a merge never resurrects a row).
        self._dirty: dict[str, SessionMeta | None] = {}
        #: The file was read in an old shape: the next flush rewrites it even
        #: when no row changed.
        self._needs_rewrite = False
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
            self._dirty[session_id] = self._rows[session_id]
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
        """Forget one row — **on disk too**, even if this instance never saw it.

        A delete is journaled (``id → None``) rather than inferred from what is in
        memory, so deleting a row another writer added after our ``_load()`` still
        lands, and a later merge cannot resurrect it (T1038).
        """
        had = self._rows.pop(session_id, None) is not None
        if had or self.path is not None:
            self._dirty[session_id] = None
            self.flush()

    def flush(self) -> None:
        """Publish this instance's changes as a **merge** over the file (T1038).

        ``agent_sessions.json`` has more than one legitimate writer in a single
        daemon: the router keeps pin/title/model/owner there (multi-adapter
        mode), and a bare ``RemoteRuntime`` wired with ``owners_path`` keeps guest
        owners there (single-adapter mode, T1007). Publishing ``self._rows`` would
        rewrite the whole file from the snapshot taken at ``_load()``, so the
        instance that flushed last erased the other's rows — with no error, and a
        lost ``owner_code_id`` is a guest silently losing their own session
        (fail-closed: they stop seeing it, and nothing says why).

        So a write is a merge, not a snapshot: take the journal (:attr:`_dirty`),
        read the file as it is **now**, replay only this instance's changes over
        it, and write the union atomically. Rows this instance never touched
        survive byte for byte (``owner_since`` included, T1040), and a row it
        deleted stays deleted because the delete is in the journal too.
        """
        if self.path is None:
            return
        if not self._dirty and not self._needs_rewrite:
            return  # nothing changed here: no read, no write
        with _path_lock(self.path):
            fresh, _version, on_disk = self._read_file()
            pending = dict(self._dirty)
            merged = self._merge(fresh, pending)
            payload = _render(merged)
            if payload != on_disk:  # a hand-edited/absent file is normalised too
                self._write(payload)
            self._rows = merged
            self._needs_rewrite = False
            # Entries another thread added while we were writing stay pending.
            for session_id, meta in pending.items():
                if self._dirty.get(session_id, _UNSET) is meta:
                    self._dirty.pop(session_id, None)
            for session_id, meta in self._dirty.items():
                self._rows.pop(session_id, None)
                if meta is not None:
                    self._rows[session_id] = meta

    # ------------------------------------------------------------ internals
    def _write(self, payload: str) -> None:
        """Atomic write (``tmp`` + ``os.replace``), mode ``0600``."""
        assert self.path is not None
        tmp = self.path.with_name(self.path.name + ".tmp")
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(payload)
            os.chmod(tmp, 0o600)  # a pre-existing tmp must not keep looser bits
            os.replace(tmp, self.path)  # atomic: a crash never leaves half a file
        except Exception as exc:  # pragma: no cover - disk full / read-only home
            log.warning("could not persist session metadata to %s: %s", self.path, exc)

    def _merge(
        self,
        fresh: Mapping[str, SessionMeta],
        pending: Mapping[str, SessionMeta | None],
    ) -> dict[str, SessionMeta]:
        """The file's rows ∪ this instance's journal, with the budget applied.

        This is the whole T1038 fix: the base is what is on disk *now*, not what
        this cache loaded, so two writers no longer overwrite each other. The
        budget (and therefore the "owner rows are never evicted" rule, T845) is
        applied to the union, so a row another writer added cannot push an owner
        row out either.
        """
        merged = dict(fresh)
        deleted: set[str] = set()
        for session_id, meta in pending.items():
            merged.pop(session_id, None)
            if meta is None:
                deleted.add(session_id)
            else:
                merged[session_id] = meta  # an update is "most recently written"
        evicted = _drop_evictable(merged, self.limit)
        # The one thing a write may never do: drop a row it did not delete. A
        # whole-file write from a stale snapshot lands here (T1038) and is
        # refused instead of silently taking a guest's owner (or a pin) away.
        lost = set(fresh) - set(merged) - deleted - evicted
        if lost:  # pragma: no cover - defensive: merge cannot lose a row
            raise RuntimeError(
                f"refusing to write {self.path}: row(s) {sorted(lost)} are on disk and "
                "this cache did not delete them; publishing a snapshot from a stale "
                "in-memory map is the T1038 lost-update bug"
            )
        return merged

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
        self._dirty[updated.id] = updated
        return updated

    def _trim(self) -> int:
        """Drop the oldest evictable rows beyond :attr:`limit`, journal included.

        See :func:`_drop_evictable` for why pinned and owner rows are exempt.
        """
        dropped = _drop_evictable(self._rows, self.limit)
        for session_id in dropped:
            self._dirty[session_id] = None
        return len(dropped)

    def _load(self) -> None:
        assert self.path is not None
        rows, version, _text = self._read_file()
        self._rows = rows
        # A legacy file has extra keys and no guarantee about recency; the next
        # write rewrites it in the current shape (the merge keeps every row).
        self._needs_rewrite = version is not None and version != FORMAT_VERSION
        self._trim()

    def _read_file(self) -> tuple[dict[str, SessionMeta], Any, str | None]:
        """*The file as it is right now*: rows, format version, raw text.

        A missing, corrupt or unknown-shaped file reads as "no rows" with a
        warning — a cache must never keep the daemon from booting, and a later
        write still publishes the fact this instance holds.
        """
        assert self.path is not None
        try:
            text = self.path.read_text(encoding="utf-8")
        except FileNotFoundError:
            return {}, None, None
        except Exception as exc:  # a corrupt cache must not stop the daemon booting
            log.warning("ignoring unreadable session cache %s: %s", self.path, exc)
            return {}, None, None
        try:
            raw = json.loads(text)
        except Exception as exc:
            log.warning("ignoring unreadable session cache %s: %s", self.path, exc)
            return {}, None, None
        if not isinstance(raw, Mapping):
            log.warning("ignoring session cache %s with an unknown shape", self.path)
            return {}, None, text
        version = raw.get("version")
        if version not in (FORMAT_VERSION, LEGACY_FORMAT_VERSION):
            log.warning("ignoring session cache %s with an unknown version %r", self.path, version)
            return {}, version, text
        sessions = raw.get("sessions")
        if not isinstance(sessions, Mapping):
            log.warning("ignoring session cache %s with no `sessions` map", self.path)
            return {}, version, text
        rows: dict[str, SessionMeta] = {}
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
            rows[meta.id] = meta
        if skipped:
            log.warning("ignored %d malformed session metadata row(s) in %s", skipped, self.path)
        return rows, version, text


def _drop_evictable(rows: dict[str, SessionMeta], limit: int) -> set[str]:
    """Drop the oldest evictable rows beyond *limit*; return the ids dropped.

    Pinned rows always stay, and so do **owner rows** (T845): an evicted
    ``owner_code_id`` would take a guest's session away from them with no way to
    recover it (the agent never knew who asked), so an access-control fact is not
    subject to the recent-history budget.
    """
    evictable = [
        session_id
        for session_id, meta in rows.items()
        if meta.pinned_at is None and meta.owner_code_id is None
    ]
    excess = len(evictable) - limit
    if excess <= 0:
        return set()
    dropped = set(evictable[:excess])
    for session_id in dropped:
        rows.pop(session_id, None)
    return dropped


def _render(rows: Mapping[str, SessionMeta]) -> str:
    """The one serializer: a map of rows into the on-disk payload."""
    return json.dumps(
        {
            "version": FORMAT_VERSION,
            "sessions": {session_id: meta.to_row() for session_id, meta in rows.items()},
        },
        ensure_ascii=False,
        indent=2,
        sort_keys=False,
    )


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
