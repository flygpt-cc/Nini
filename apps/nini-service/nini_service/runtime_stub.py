"""Minimal in-memory Runtime — the tests' double for `nini_core.api.Runtime`.

Contract §9 makes the runtime the only seam between the daemon and the engine.
This module implements that protocol without a model: sessions, messages, parts
and permissions live in memory (optionally mirrored to sqlite), and a canned
assistant turn streams a few deltas so clients can exercise the event stream.

Event `seq` stays inside the service `EventBus`; the runtime emits ordered
`(type, session, data)` triples and the bus assigns the wire sequence.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import time
import uuid
from collections import deque
from collections.abc import AsyncIterator, Sequence
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import aiosqlite

from nini_service.errors import ApiError
from nini_service.models import (
    ECHO_ENGINE,
    NINI_ENGINE,
    Message,
    Part,
    PermissionRequest,
    QuestionRequest,
    Session,
    dump,
    dump_message,
    iso,
    now,
    parse_ts,
    session_wire,
)

# Mirrors `nini_core.runtime.PROMPT_KEY_TTL_SECONDS`; duplicated on purpose so
# the stub keeps working when nini-core is not installed (see module docstring).
PROMPT_KEY_TTL_SECONDS = 24 * 3600
# Contract §28: mirrors `nini_core.runtime.QUEUE_MAX` for the in-memory double.
QUEUE_MAX = 10
# Contract §32: mirrors `nini_core.store.PINNED_LIMIT` for the in-memory double.
PINNED_LIMIT = 50
# Contract §35: mirrors `nini_core.runtime.SESSION_TITLE_MAX` for the stub.
SESSION_TITLE_MAX = 200


def _attachment_summary(attachment: Any) -> dict[str, Any]:
    item = attachment if isinstance(attachment, dict) else {}
    return {"name": item.get("name"), "mime": item.get("mime"), "size": item.get("size")}


def _body_hash(text: str, attachments: list[dict[str, Any]] | None) -> str:
    payload = json.dumps(
        {"text": text, "attachments": list(attachments or [])},
        ensure_ascii=False,
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()[:32]


_SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL,
    model TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    pinned_at TEXT,
    parent_id TEXT,
    kind TEXT NOT NULL DEFAULT 'root',
    label TEXT,
    agent TEXT,
    engine TEXT,
    project_id TEXT,
    path TEXT,
    metadata TEXT,
    owner_code_id TEXT
);
CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    session TEXT NOT NULL,
    role TEXT NOT NULL,
    created_at TEXT NOT NULL,
    parts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_session_idx ON messages (session, created_at);
"""


class Runtime(Protocol):
    """The contract §9 protocol, restated so the service can type against it."""

    async def start(self) -> None: ...

    async def stop(self) -> None: ...

    async def list_sessions(self, limit: int = 50) -> list[Session]: ...

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> list[Session]: ...

    async def pin_session(self, session_id: str, pinned: bool = True) -> Session: ...

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session: ...

    async def get_session(self, session_id: str) -> Session: ...

    async def rename_session(self, session_id: str, title: str) -> Session: ...

    async def delete_session(self, session_id: str) -> None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]: ...

    async def search_messages(self, query: str, limit: int = 20) -> dict[str, Any]:
        """Additive (non-contract) extension — see `nini_core.runtime`."""
        ...

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """One-shot cold-start payload: session + every message with its parts."""
        session = await self.get_session(session_id)
        messages = list(self._messages.get(session_id, []))
        return {"session": session, "messages": messages}

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        client_request_id: str | None = None,
    ) -> str: ...

    async def abort(self, session_id: str) -> bool: ...

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any]: ...

    async def replay(self, since: int, limit: int = 5000) -> list[dict[str, Any]]: ...

    def subscribe(self) -> AsyncIterator[dict[str, Any]]: ...


def _new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex[:24]}"


class StubModelError(Exception):
    """`set_default_model` failure carrying the same `code` core would use."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


class MemoryRuntime:
    """Session engine with no model behind it (`NINI_RUNTIME=stub`)."""

    kind = "stub"

    def __init__(
        self,
        workspace: str | Path,
        db_path: str | Path | None = None,
        *,
        echo: bool = True,
    ) -> None:
        self.workspace = str(Path(workspace).expanduser().resolve())
        self.db_path = Path(db_path) if db_path is not None else None
        self.echo = echo
        self._sessions: dict[str, Session] = {}
        self._messages: dict[str, list[Message]] = {}
        self._permissions: dict[str, PermissionRequest] = {}
        self._decisions: dict[str, str] = {}
        self._deciders: dict[str, str] = {}
        self._sources: dict[str, str | None] = {}
        # Decision cards (contract §40), keyed by `qst_…`.
        self._questions: dict[str, QuestionRequest] = {}
        # (session, client_request_id) -> {message_id, body_hash, expires_at}
        self._prompt_keys: dict[tuple[str, str], dict[str, Any]] = {}
        # Contract §28: in-process FIFO per session (+ idempotent queue ids).
        self._prompt_queues: dict[str, list[dict[str, Any]]] = {}
        self._queue_keys: dict[tuple[str, str], str] = {}
        self._draining: set[str] = set()
        self._aborting: set[str] = set()
        self._tasks: dict[str, asyncio.Task[None]] = {}
        # session -> monotonic start of the current stub turn (`409 running_ms`).
        self._task_started: dict[str, float] = {}
        self._events: deque[dict[str, Any]] = deque(maxlen=10000)
        self._seq = 0
        self._subs: set[asyncio.Queue[dict[str, Any]]] = set()
        self._conn: aiosqlite.Connection | None = None
        # `providers.json` default mirrored here so /api/info and the WS hello
        # stay truthful after `PUT /api/providers/default` (the stub has no model).
        self._default_ref: str | None = None
        # R1 writable roots: path -> project row (in-memory; the stub has no
        # `projects` table, a real daemon uses SqliteRuntime's rows).
        self._roots: dict[str, dict[str, Any]] = {}

    # ------------------------------------------------------------------ info
    def info(self) -> dict[str, Any]:
        """Minimal `server.hello`-shaped payload (the stub never calls a model)."""
        if self._default_ref:
            provider_id, _, model_id = self._default_ref.partition("/")
            return {
                "model": model_id or self._default_ref,
                "model_source": "file",
                "provider_id": provider_id or None,
            }
        return {"model": "echo", "model_source": "echo", "provider_id": None}

    # -- writable roots (R1) -----------------------------------------------
    async def workspace_roots(self) -> list[dict[str, Any]]:
        return sorted(
            (dict(row) for row in self._roots.values()),
            key=lambda row: (str(row.get("last_used") or row.get("created_at") or ""), row["path"]),
            reverse=True,
        )

    async def register_workspace(self, path: str | Path, name: str | None = None) -> dict[str, Any]:
        from nini_core.roots import project_row, real_path

        resolved = real_path(path)
        key = str(resolved)
        stamp = iso(now())
        row = self._roots.get(key)
        if row is None:
            row = project_row(resolved, created_at=stamp, last_used=stamp)
        else:
            row = {**row, "last_used": stamp}
        if name:
            row["name"] = name
        self._roots[key] = row
        return row

    def set_default_model(self, ref: str) -> dict[str, Any]:
        """Validate against ``providers.json``, then remember the new default.

        Mirrors `nini_core.runtime.RuntimeBase.set_default_model` so the service
        tests (which run the stub) exercise the same request/response path.
        """
        from nini_core.providers import ProviderConfigError, load, split_model_ref

        try:
            provider_id, model_id = split_model_ref(ref)
        except ProviderConfigError as exc:
            raise StubModelError("invalid_model_ref", str(exc)) from exc
        config = load()
        entry = config.providers.get(provider_id)
        if entry is None:
            raise StubModelError("provider_not_found", f"unknown provider {provider_id!r}")
        if not entry.base_url:
            raise StubModelError("provider_incomplete", f"provider {provider_id!r} has no base_url")
        if entry.models and entry.model(model_id) is None:
            raise StubModelError(
                "model_not_found", f"provider {provider_id!r} does not list {model_id!r}"
            )
        self._default_ref = ref
        return self.info()

    def validate_model_ref(self, ref: str) -> None:
        """T812 hook: the stub has no provider catalogue, so any ref is fine.

        The real catalogue validation lives in `nini_core` (`SqliteRuntime`); the
        in-repo double keeps accepting arbitrary model strings exactly as it did
        before, which is what the session-shape tests rely on.
        """
        return None

    def clear_default_model(self) -> dict[str, Any]:
        """Fall back to echo after the default provider is deleted (contract §26)."""
        self._default_ref = None
        return self.info()

    # ------------------------------------------------------------------ lifecycle
    async def start(self) -> None:
        if self.db_path is None:
            return
        self.db_path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        self._conn = await aiosqlite.connect(self.db_path)
        await self._conn.executescript(_SCHEMA)
        # Contract §32: a stub database written before the pin column existed
        # gains it here (the same additive migration core performs). `CREATE
        # TABLE IF NOT EXISTS` does not alter an existing table.
        async with self._conn.execute("PRAGMA table_info(sessions)") as cur:
            columns = {str(row[1]) for row in await cur.fetchall()}
        if "pinned_at" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN pinned_at TEXT")
        # Contract §33: same additive upgrade the core store performs.
        if "parent_id" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN parent_id TEXT")
        if "kind" not in columns:
            await self._conn.execute(
                "ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'root'"
            )
        if "label" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN label TEXT")
        if "agent" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN agent TEXT")
        if "engine" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN engine TEXT")
        if "project_id" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN project_id TEXT")
        if "path" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN path TEXT")
        if "metadata" not in columns:
            await self._conn.execute("ALTER TABLE sessions ADD COLUMN metadata TEXT")
        await self._conn.execute(
            "CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_id)"
        )
        await self._conn.commit()
        await self._load()

    async def stop(self) -> None:
        self._prompt_queues.clear()
        self._queue_keys.clear()
        for task in list(self._tasks.values()):
            task.cancel()
        self._tasks.clear()
        self._task_started.clear()
        if self._conn is not None:
            await self._conn.close()
            self._conn = None

    # ------------------------------------------------------------------ sessions
    async def list_sessions(self, limit: int = 50) -> list[Session]:
        rows, _, _ = await self.page_sessions(limit)
        return rows

    async def page_sessions(
        self,
        limit: int = 50,
        before: tuple[str, str] | datetime | None = None,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> tuple[list[Session], bool, tuple[str, str] | None]:
        """Keyset page over the in-memory sessions (same contract as nini-core).

        `before` is either the raw `(updated_at, id)` pair encoded by the
        service, or a bare `datetime` for a pre-cursor client's
        `?before=<updated_at>` (exclusive instant, no id tie-break). The stub
        stores whole `Session` models, so comparisons run on the models'
        timestamps and stay exact regardless of the text dialect.

        Contract §32: the top `PINNED_LIMIT` pinned sessions are lifted into the
        separate `pinned` block and therefore excluded here; pinned sessions
        beyond that window stay in this page.
        """
        size = max(int(limit), 0)
        if size == 0:
            return [], False, None
        pinned_ids = {session.id for session in self._ranked_pinned()[:PINNED_LIMIT]}
        ordered = sorted(
            (
                session
                for session in self._sessions.values()
                if session.id not in pinned_ids
                and (
                    session.parent_id == parent_id
                    if parent_id is not None
                    else (include_all or not session.parent_id)
                )
            ),
            key=lambda session: (iso(session.updated_at), session.id),
            reverse=True,
        )
        if isinstance(before, datetime):
            boundary = before if before.tzinfo else before.replace(tzinfo=UTC)
            ordered = [session for session in ordered if session.updated_at < boundary]
        elif before is not None:
            ordered = [
                session for session in ordered if (iso(session.updated_at), session.id) < before
            ]
        page = ordered[: size + 1]
        items = page[:size]
        cursor = (iso(items[-1].updated_at), items[-1].id) if items else None
        return items, len(page) > size, cursor

    def _ranked_pinned(self) -> list[Session]:
        """All pinned sessions in contract §32 order (before the 50 cap)."""
        pinned = [session for session in self._sessions.values() if session.pinned_at is not None]
        pinned.sort(
            key=lambda session: (iso(session.pinned_at), iso(session.updated_at), session.id),
            reverse=True,
        )
        return pinned

    async def list_pinned_sessions(self, limit: int = PINNED_LIMIT) -> list[Session]:
        """Contract §32: the `pinned` block (`pinned_at DESC, updated_at DESC`)."""
        size = max(int(limit), 0)
        return self._ranked_pinned()[:size] if size else []

    async def pin_session(self, session_id: str, pinned: bool = True) -> Session:
        """Pin/unpin idempotently and mirror core's `session.updated` contract §32."""
        session = await self.get_session(session_id)
        changed = False
        if pinned and session.pinned_at is None:
            session.pinned_at = now()
            changed = True
        elif not pinned and session.pinned_at is not None:
            session.pinned_at = None
            changed = True
        if changed:
            await self._save_session(session)
            await self._emit("session.updated", session.id, {"session": dump(session)})
        return session

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
        *,
        parent_id: str | None = None,
        label: str | None = None,
        agent: str | None = None,
        project_marker: str | None = None,
        owner_code_id: str | None = None,
    ) -> Session:
        if parent_id is not None and parent_id not in self._sessions:
            raise LookupError(f"unknown session {parent_id}")
        echo = agent == ECHO_ENGINE
        engine = ECHO_ENGINE if echo else (agent or NINI_ENGINE)
        echo_project = echo or project_marker == ECHO_ENGINE
        session = Session(
            id=_new_id("ses"),
            title=title or "New session",
            cwd=None if echo_project else (cwd or self.workspace),
            model=None if echo else model,
            parent_id=parent_id or None,
            kind="subagent" if parent_id else "root",
            label=label,
            # The stub has no agent column; keep the reserved marker internally
            # (prompt short-circuits on it) and let `session_wire` mask it.
            agent=agent,
            engine=engine,
            project_id=ECHO_ENGINE if echo_project else None,
            path=None if echo_project else None,
            # T803: the pairing digest of a guest that opened it (`None` = host).
            owner_code_id=owner_code_id,
        )
        self._sessions[session.id] = session
        self._messages[session.id] = []
        await self._save_session(session)
        await self._emit("session.created", session.id, {"session": session_wire(session)})
        if session.parent_id:
            await self.publish_subagents(session.parent_id)
        return session

    async def get_session(self, session_id: str) -> Session:
        try:
            return self._sessions[session_id]
        except KeyError:
            raise LookupError(f"unknown session {session_id}") from None

    async def rename_session(self, session_id: str, title: str) -> Session:
        """Contract §35: only the title changes; `updated_at` stays put."""
        clean = title.strip()
        if not 1 <= len(clean) <= SESSION_TITLE_MAX:
            raise ValueError(f"title must be 1..{SESSION_TITLE_MAX} characters")
        session = await self.get_session(session_id)
        if session.title != clean:
            session.title = clean
            await self._save_session(session)
            await self._emit("session.updated", session.id, {"session": session_wire(session)})
        return session

    async def update_session(
        self,
        session_id: str,
        *,
        title: str | None = None,
        cwd: str | None = None,
    ) -> Session:
        """R2: rename and/or move the cwd; `updated_at` stays put (like §35).

        The in-memory double has no `projects` table, so a move only rewrites
        ``cwd`` here; the real ``SqliteRuntime`` also refreshes
        ``project_id``/``path``. One ``session.updated`` covers both fields.
        """
        if title is None and cwd is None:
            raise ValueError("update_session needs a title or a cwd")
        session = await self.get_session(session_id)
        changed = False
        if title is not None:
            clean = title.strip()
            if not 1 <= len(clean) <= SESSION_TITLE_MAX:
                raise ValueError(f"title must be 1..{SESSION_TITLE_MAX} characters")
            if session.title != clean:
                session.title = clean
                changed = True
        if cwd is not None and session.cwd != cwd:
            session.cwd = cwd
            changed = True
        if changed:
            await self._save_session(session)
            await self._emit("session.updated", session.id, {"session": session_wire(session)})
        return session

    async def bind_session_agent(
        self,
        session_id: str,
        agent: str | None,
        model: str | None = None,
    ) -> Session:
        """T812: host-only rebinding (the stub's mirror of the core hook).

        ``agent=None`` is the built-in nini engine; ``echo`` is reserved and
        refused like core does. Other agents keep the model the caller resolved.
        """
        session = await self.get_session(session_id)
        if agent == ECHO_ENGINE:
            raise ApiError(400, "invalid_agent", "echo is a server-side fallback")
        if agent:
            session.agent = agent
            session.engine = agent
            session.model = model
        else:
            session.agent = None
            session.engine = NINI_ENGINE
            session.model = model
        await self._save_session(session)
        await self._emit("session.updated", session.id, {"session": session_wire(session)})
        return session

    async def unregister_workspace(self, path: str | Path) -> bool:
        from nini_core.roots import real_path

        return self._roots.pop(str(real_path(path)), None) is not None

    async def sessions_under(self, root: str | Path, limit: int = 5) -> dict[str, Any]:
        from nini_core.roots import real_path

        base = str(real_path(root))
        prefix = f"{base.rstrip('/')}/"
        found = [
            session
            for session in self._sessions.values()
            if isinstance(session.cwd, str)
            and (session.cwd == base or session.cwd.startswith(prefix))
        ]
        found.sort(key=lambda item: (iso(item.updated_at), item.id), reverse=True)
        rows = [
            {
                "id": item.id,
                "title": item.title,
                "cwd": item.cwd,
                "updated_at": iso(item.updated_at),
            }
            for item in found[: max(0, limit)]
        ]
        return {"total": len(found), "sessions": rows}

    async def delete_session(self, session_id: str) -> None:
        session = await self.get_session(session_id)
        parent_id = session.parent_id
        # Contract §33: cascade to every descendant, then the parent.
        descendants = self._descendant_ids(session_id)
        for target in [*descendants, session_id]:
            self._delete_session_rows(target)
        if self._conn is not None:
            for target in [*descendants, session_id]:
                await self._conn.execute("DELETE FROM messages WHERE session = ?", (target,))
                await self._conn.execute("DELETE FROM sessions WHERE id = ?", (target,))
            await self._conn.commit()
        for target in descendants:
            await self._emit("session.deleted", target, {"session_id": target})
        await self._emit("session.deleted", session_id, {"session_id": session.id})
        if parent_id and parent_id in self._sessions:
            await self.publish_subagents(parent_id)

    def _descendant_ids(self, session_id: str) -> list[str]:
        found: list[str] = []
        frontier = [session_id]
        while frontier:
            parent = frontier.pop(0)
            for child in sorted(
                item.id for item in self._sessions.values() if item.parent_id == parent
            ):
                found.append(child)
                frontier.append(child)
        return found

    def _delete_session_rows(self, session_id: str) -> None:
        self._take_queue(session_id)
        task = self._tasks.pop(session_id, None)
        if task is not None:
            task.cancel()
        self._task_started.pop(session_id, None)
        self._sessions.pop(session_id, None)
        self._messages.pop(session_id, None)
        for qid in [
            qid for qid, request in self._questions.items() if request.session == session_id
        ]:
            self._questions.pop(qid, None)

    async def publish_subagents(self, parent_id: str) -> dict[str, Any]:
        """Emit `session.subagents` for a parent (contract §33)."""
        summary = await self.subagent_summary(parent_id)
        await self._emit("session.subagents", parent_id, {"session_id": parent_id, **summary})
        return summary

    async def subagent_summary(self, parent_id: str) -> dict[str, Any]:
        return (await self.subagent_summaries([parent_id])).get(
            parent_id, {"total": 0, "running": 0, "descendants": 0, "children": []}
        )

    async def subagent_summaries(self, parent_ids: Sequence[str]) -> dict[str, dict[str, Any]]:
        wanted = [item for item in parent_ids if item]
        children: dict[str, list[Session]] = {}
        for session in self._sessions.values():
            if session.parent_id in wanted:
                children.setdefault(str(session.parent_id), []).append(session)
        result: dict[str, dict[str, Any]] = {}
        for parent_id, rows in children.items():
            rows.sort(key=lambda item: (iso(item.created_at), item.id))
            tool_calls = {
                row.id: sum(
                    1
                    for message in self._messages.get(row.id, [])
                    for part in message.parts
                    if part.type == "tool"
                )
                for row in rows
            }
            tokens = {
                row.id: sum(
                    int(getattr(part, "state", None).get("tokens", 0) or 0)
                    if isinstance(getattr(part, "state", None), dict)
                    else 0
                    for message in self._messages.get(row.id, [])
                    for part in message.parts
                )
                for row in rows
            }
            items = [
                {
                    "id": row.id,
                    "label": row.label or "subagent",
                    "status": row.status,
                    "started_at": iso(row.created_at),
                    "finished_at": None if row.status == "running" else iso(row.updated_at),
                    "tool_calls": tool_calls[row.id],
                    "tokens": tokens[row.id],
                }
                for row in rows
            ]
            result[parent_id] = {
                "total": len(items),
                "running": sum(1 for item in items if item["status"] == "running"),
                "descendants": len(self._descendant_ids(parent_id)),
                "children": items,
            }
        return result

    async def relink_import_sessions(  # pragma: no cover - stub has no import
        self, source: str, rows: Sequence[dict[str, Any]]
    ) -> dict[str, int]:
        return {"updated": 0, "unchanged": 0, "matched": 0}

    # ------------------------------------------------------------------ messages
    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]:
        if session_id not in self._sessions:
            raise LookupError(f"unknown session {session_id}")
        messages = self._messages.get(session_id, [])
        if limit and len(messages) > limit:
            messages = messages[-limit:]
        return messages

    async def search_messages(self, query: str, limit: int = 20) -> dict[str, Any]:
        """Substring search over the live in-memory transcript.

        Same answer shape as `nini_core.store`: `{items, has_more, degraded}`
        with `{session, message_id, body, score}` per hit, best/newest first.
        Only `text` parts are searched (a reasoning trace or a tool call is not
        conversation text), and each message contributes at most one hit.
        """
        needle = (query or "").strip()
        capped = max(1, min(int(limit or 20), 50))
        if not needle:
            return {"items": [], "has_more": False, "degraded": False}
        folded = needle.casefold()
        hits: list[dict[str, Any]] = []
        for session_id, messages in self._messages.items():
            for message in messages:
                for part in message.parts:
                    text = part.text or ""
                    if part.type != "text" or not text:
                        continue
                    if folded in text.casefold():
                        hits.append(
                            {
                                "session": session_id,
                                "message_id": message.id,
                                "body": text,
                                "score": 0.0,
                            }
                        )
                        break
        # `_messages` holds the newest message last, so reverse for newest-first
        # (the in-memory double has no index to rank by).
        hits.reverse()
        return {"items": hits[:capped], "has_more": len(hits) > capped, "degraded": False}

    async def snapshot(self, session_id: str) -> dict[str, Any]:
        """One-shot cold-start payload: session + every message with its parts."""
        session = await self.get_session(session_id)
        messages = list(self._messages.get(session_id, []))
        return {"session": session, "messages": messages}

    async def prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None = None,
        *,
        client_request_id: str | None = None,
        queue: bool = False,
        priority: bool = False,
    ) -> str | dict[str, Any]:
        """Stub turn. Honours `client_request_id` like the real runtime does.

        The ledger is process-local here (the stub is a test double, not a
        durable engine), but the *contract* is identical: same key ⇒ same
        `message_id`, no second message, no second turn. The check and the
        insert are separated by no `await`, so `asyncio.gather` of N identical
        prompts still creates exactly one message.

        ``queue=True`` mirrors contract §28: a busy session gets a 202-shaped
        receipt and the prompt starts automatically when the current turn ends.
        """
        session = await self.get_session(session_id)
        if session.engine == ECHO_ENGINE or session.agent == ECHO_ENGINE:
            # T812: echo stores the question and settles the turn; no canned
            # assistant reply, no usage, no `provider` work.
            return await self._echo_prompt(session_id, text, attachments, client_request_id)
        key = (client_request_id or "").strip()
        if queue and (self.is_running(session_id) or self._prompt_queues.get(session_id)):
            return await self._enqueue_prompt(session_id, text, attachments, key, priority=priority)
        if key:
            claim = self._prompt_keys.get((session_id, key))
            if claim is not None and claim["expires_at"] > time.time():
                if claim["body_hash"] != _body_hash(text, attachments):
                    raise ApiError(
                        409,
                        "prompt_key_conflict",
                        f"client_request_id {key!r} was already used for a different prompt",
                    )
                return claim["message_id"]  # type: ignore[no-any-return]
        message = await self._persist_user_message(session_id, text, attachments, key)
        if key:
            self._prompt_keys[(session_id, key)] = {
                "message_id": message.id,
                "body_hash": _body_hash(text, attachments),
                "expires_at": time.time() + PROMPT_KEY_TTL_SECONDS,
            }
        await self._start_turn(session, text)
        return message.id

    async def _echo_prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None,
        client_request_id: str | None,
    ) -> str:
        """Store the question, settle the turn with reason `echo`, no reply."""
        key = (client_request_id or "").strip()
        if key:
            claim = self._prompt_keys.get((session_id, key))
            if claim is not None and claim["expires_at"] > time.time():
                if claim["body_hash"] != _body_hash(text, attachments):
                    raise ApiError(
                        409,
                        "prompt_key_conflict",
                        f"client_request_id {key!r} was already used for a different prompt",
                    )
                return claim["message_id"]  # type: ignore[no-any-return]
        message = await self._persist_user_message(session_id, text, attachments, key)
        if key:
            self._prompt_keys[(session_id, key)] = {
                "message_id": message.id,
                "body_hash": _body_hash(text, attachments),
                "expires_at": time.time() + PROMPT_KEY_TTL_SECONDS,
            }
        started_at = iso(now())
        await self._emit(
            "turn.started",
            session_id,
            {"message_id": message.id, "started_at": started_at, "enqueued_at": None},
        )
        await self._emit(
            "turn.finished",
            session_id,
            {
                "message_id": message.id,
                "reason": ECHO_ENGINE,
                "duration_ms": 0,
                "steps": 0,
                "steers": 0,
                "steers_evicted": 0,
            },
        )
        return message.id

    async def _persist_user_message(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None,
        client_request_id: str | None = None,
    ) -> Message:
        message = Message(
            id=_new_id("msg"),
            session=session_id,
            role="user",
            client_request_id=client_request_id or None,
        )
        message.parts.append(Part(id=_new_id("prt"), message_id=message.id, type="text", text=text))
        for item in attachments or []:
            message.parts.append(
                Part(
                    id=_new_id("prt"),
                    message_id=message.id,
                    type="file",
                    state=dict(item),
                )
            )
        self._messages[session_id].append(message)
        await self._save_message(message)
        await self._emit(
            "message.created", session_id, {"message": dump_message(message, with_parts=False)}
        )
        for part in message.parts:
            await self._emit(
                "part.updated",
                session_id,
                {"message_id": message.id, "part": dump(part)},
            )
        return message

    async def _start_turn(self, session: Session, text: str) -> None:
        await self._set_status(session, "running")
        task = asyncio.create_task(self._run_turn(session.id, text))
        self._tasks[session.id] = task
        self._task_started[session.id] = time.monotonic()
        task.add_done_callback(lambda finished: self._forget_task(session.id, finished))

    def _forget_task(self, session_id: str, task: asyncio.Task[None]) -> None:
        if self._tasks.get(session_id) is task:
            self._tasks.pop(session_id, None)
        self._task_started.pop(session_id, None)
        if session_id not in self._aborting and self._prompt_queues.get(session_id):
            self._schedule_drain(session_id)

    # ------------------------------------------------------------------ queue
    def queue_len(self, session_id: str) -> int:
        return len(self._prompt_queues.get(session_id) or [])

    def queue_items(self, session_id: str) -> list[dict[str, Any]]:
        return [
            {
                "queue_id": item["queue_id"],
                "position": index + 1,
                "text": item["text"],
                "attachments": [
                    _attachment_summary(attachment) for attachment in item["attachments"]
                ],
                "created_at": item["created_at"],
            }
            for index, item in enumerate(self._prompt_queues.get(session_id) or [])
        ]

    def _forget_queue_key(self, session_id: str, item: dict[str, Any]) -> None:
        key = item.get("client_request_id")
        if key and self._queue_keys.get((session_id, key)) == item.get("queue_id"):
            self._queue_keys.pop((session_id, key), None)

    async def _enqueue_prompt(
        self,
        session_id: str,
        text: str,
        attachments: list[dict[str, Any]] | None,
        key: str,
        *,
        priority: bool = False,
    ) -> dict[str, Any]:
        waiting = self._prompt_queues.setdefault(session_id, [])
        if key:
            existing_id = self._queue_keys.get((session_id, key))
            if existing_id is not None:
                for index, item in enumerate(waiting):
                    if item["queue_id"] == existing_id:
                        return {
                            "queued": True,
                            "queue_id": existing_id,
                            "position": index + 1,
                            "message_id": None,
                        }
                self._queue_keys.pop((session_id, key), None)
        if len(waiting) >= QUEUE_MAX:
            raise ApiError(429, "queue_full", f"prompt queue is full ({QUEUE_MAX} items)")
        item = {
            "queue_id": _new_id("q"),
            "text": text,
            "attachments": [dict(attachment) for attachment in attachments or []],
            "client_request_id": key,
            "skill_append": None,
            "created_at": iso(now()),
        }
        if priority:
            waiting.insert(0, item)
            position = 1
        else:
            waiting.append(item)
            position = len(waiting)
        if key:
            self._queue_keys[(session_id, key)] = item["queue_id"]
        await self._emit(
            "prompt.queued",
            session_id,
            {
                "queue_id": item["queue_id"],
                "position": position,
                "text": text,
                "attachments": [
                    _attachment_summary(attachment) for attachment in item["attachments"]
                ],
                "created_at": item["created_at"],
            },
        )
        if not self.is_running(session_id):
            self._schedule_drain(session_id)
        return {
            "queued": True,
            "queue_id": item["queue_id"],
            "position": position,
            "message_id": None,
        }

    def _take_queue(self, session_id: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
        waiting = self._prompt_queues.pop(session_id, None) or []
        for item in waiting:
            self._forget_queue_key(session_id, item)
        rest = [
            {
                "queue_id": item["queue_id"],
                "position": index + 1,
                "text": item["text"],
                "attachments": [
                    _attachment_summary(attachment) for attachment in item["attachments"]
                ],
                "created_at": item["created_at"],
            }
            for index, item in enumerate(waiting)
        ]
        cleared = [{"queue_id": item["queue_id"], "text": item["text"]} for item in waiting]
        return rest, cleared

    async def clear_queue(
        self, session_id: str, *, reason: str = "user", publish: bool = True
    ) -> dict[str, Any]:
        items, cleared = self._take_queue(session_id)
        if cleared and publish:
            await self._emit("queue.cleared", session_id, {"reason": reason, "items": cleared})
        return {"removed": len(items), "items": items, "cleared": cleared}

    async def remove_queue_item(
        self, session_id: str, queue_id: str, *, reason: str = "user"
    ) -> bool:
        waiting = self._prompt_queues.get(session_id)
        if not waiting:
            return False
        for index, item in enumerate(list(waiting)):
            if item["queue_id"] != queue_id:
                continue
            waiting.pop(index)
            self._forget_queue_key(session_id, item)
            if not waiting:
                self._prompt_queues.pop(session_id, None)
            await self._emit(
                "queue.cleared",
                session_id,
                {"reason": reason, "items": [{"queue_id": queue_id, "text": item["text"]}]},
            )
            return True
        return False

    async def promote_queue_item(self, session_id: str, queue_id: str) -> dict[str, Any] | None:
        waiting = self._prompt_queues.get(session_id)
        if not waiting:
            return None
        for index, item in enumerate(waiting):
            if item["queue_id"] != queue_id:
                continue
            if index != 0:
                waiting.insert(0, waiting.pop(index))
            items = [entry["queue_id"] for entry in waiting]
            await self._emit("queue.reordered", session_id, {"items": items, "reason": "promote"})
            return {"ok": True, "queue_id": queue_id, "position": 1, "items": items}
        return None

    def _schedule_drain(self, session_id: str) -> None:
        asyncio.get_running_loop().create_task(self._drain_queue(session_id))

    async def _drain_queue(self, session_id: str) -> None:
        if session_id in self._aborting or session_id in self._draining:
            return
        self._draining.add(session_id)
        try:
            while True:
                waiting = self._prompt_queues.get(session_id)
                if not waiting or self.is_running(session_id):
                    return
                item = waiting.pop(0)
                self._forget_queue_key(session_id, item)
                if not waiting:
                    self._prompt_queues.pop(session_id, None)
                try:
                    session = await self.get_session(session_id)
                except LookupError:
                    return
                message = await self._persist_user_message(
                    session_id,
                    item["text"],
                    item["attachments"],
                    item.get("client_request_id"),
                )
                if item.get("client_request_id"):
                    self._prompt_keys[(session_id, item["client_request_id"])] = {
                        "message_id": message.id,
                        "body_hash": _body_hash(item["text"], item["attachments"]),
                        "expires_at": time.time() + PROMPT_KEY_TTL_SECONDS,
                    }
                await self._emit(
                    "prompt.dequeued",
                    session_id,
                    {"queue_id": item["queue_id"], "position": 1, "message_id": message.id},
                )
                await self._start_turn(session, item["text"])
                return
        finally:
            self._draining.discard(session_id)

    async def abort_with_cleared(self, session_id: str) -> dict[str, Any]:
        session = await self.get_session(session_id)
        _, first_cleared = self._take_queue(session_id)
        self._aborting.add(session_id)
        try:
            task = self._tasks.pop(session_id, None)
            self._task_started.pop(session_id, None)
            live = task is not None and not task.done()
            if task is not None:
                task.cancel()
            _, second_cleared = self._take_queue(session_id)
        finally:
            self._aborting.discard(session_id)
        cleared = first_cleared + second_cleared
        if session.status != "idle":
            await self._set_status(session, "idle")
        if cleared:
            await self._emit("queue.cleared", session_id, {"reason": "abort", "items": cleared})
        return {"aborted": live, "cleared": cleared}

    def is_running(self, session_id: str) -> bool:
        task = self._tasks.get(session_id)
        return task is not None and not task.done()

    def running_info(self, session_id: str) -> dict[str, Any]:
        running = self.is_running(session_id)
        started = self._task_started.get(session_id)
        running_ms = 0
        if running and started is not None:
            running_ms = max(0, int((time.monotonic() - started) * 1000))
        return {"running": running, "running_ms": running_ms}

    async def force_idle(self, session_id: str) -> dict[str, Any]:
        """Reset a stuck stub row; a live stub turn keeps its 409 (see routes)."""
        session = await self.get_session(session_id)
        if self.is_running(session_id):
            info = self.running_info(session_id)
            raise ApiError(
                409,
                "session_busy",
                f"a turn is still running for this session ({info['running_ms'] // 1000}s)",
                extra={"running_ms": int(info["running_ms"])},
            )
        self._tasks.pop(session_id, None)
        self._task_started.pop(session_id, None)
        previous = session.status
        if previous != "idle":
            await self._set_status(session, "idle")
        return {
            "ok": True,
            "session_id": session_id,
            "status": "idle",
            "previous_status": previous,
            "reset": previous != "idle",
            "running": False,
        }

    async def abort(self, session_id: str) -> bool:
        """Cancel the stub turn + clear its queue (§28). Idle ⇒ ``False``."""
        result = await self.abort_with_cleared(session_id)
        return bool(result["aborted"])

    async def _run_turn(self, session_id: str, text: str) -> None:
        session = self._sessions[session_id]
        message = Message(id=_new_id("msg"), session=session_id, role="assistant")
        part = Part(id=_new_id("prt"), message_id=message.id, type="text", text="")
        message.parts.append(part)
        self._messages[session_id].append(message)
        await self._save_message(message)
        await self._emit(
            "message.created", session_id, {"message": dump_message(message, with_parts=False)}
        )
        await self._emit("part.updated", session_id, {"message_id": message.id, "part": dump(part)})

        reply = f"nini stub: {text}" if self.echo else "nini stub: ok"
        for chunk in _chunks(reply):
            part.text = (part.text or "") + chunk
            await self._emit(
                "part.delta",
                session_id,
                {"message_id": message.id, "part_id": part.id, "delta": chunk},
            )
            await asyncio.sleep(0)
        await self._save_message(message)
        await self._emit("part.updated", session_id, {"message_id": message.id, "part": dump(part)})
        await self._emit(
            "message.completed",
            session_id,
            {
                "message_id": message.id,
                "usage": {
                    "input_tokens": _tokens(text),
                    "output_tokens": _tokens(reply),
                },
            },
        )
        await self._set_status(session, "idle")

    # ------------------------------------------------------------------ permissions
    async def permission_row(self, request_id: str) -> dict[str, Any] | None:
        """The attribution read the approval gate asks (T1028/T1109).

        The stub **is** the daemon's ledger — in memory, but this process — so its
        answer carries the same authority core's row does: ``attributed`` stays
        true and ``author`` is ``None`` because this runtime has no agent loop to
        attribute a turn to (the same statement core makes for a direct
        ``start()``). ``None`` (no such row) is what the gate fails closed on.

        Nothing here executes a tool, so a visitor's ``permissions.approve`` over a
        stub dialog settles a canned echo — and keeps the documented
        "settleable by anyone the host granted" behaviour on an install without
        nini-core. An **adapter**, whose rows live in another process, answers
        with ``attributed: False`` until its agent echoes the initiator.
        """
        request = self._permissions.get(request_id)
        if request is None:
            return None
        decision = self._decisions.get(request_id)
        return {
            "id": request.id,
            "session": request.session,
            "message_id": request.message_id,
            "tool": request.tool,
            "title": request.title,
            "status": "resolved" if decision is not None else "pending",
            "decision": decision,
            "by": self._deciders.get(request_id),
            "resolved_by_source": self._sources.get(request_id),
            "created_at": iso(request.created_at),
            "expires_at": iso(request.expires_at) if request.expires_at else None,
            "author": None,
            "attributed": True,
        }

    async def create_permission(
        self,
        session_id: str,
        tool: str,
        *,
        title: str = "",
        payload: dict[str, Any] | None = None,
        message_id: str | None = None,
    ) -> PermissionRequest:
        request = PermissionRequest(
            id=_new_id("perm"),
            session=session_id,
            message_id=message_id,
            tool=tool,
            title=title or tool,
            payload=payload or {},
        )
        self._permissions[request.id] = request
        await self._emit("permission.requested", session_id, {"request": dump(request)})
        return request

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        by: str = "cli",
        scope: str = "once",
        tool: str | None = None,
        source: str | None = None,
    ) -> dict[str, Any]:
        """Resolve once; duplicates are no-ops that report the effective state.

        The stub has no agent loop, so a ``turn``/``session`` scope cannot change
        future behaviour here — it is echoed on the event (contract §23) so the
        API surface behaves like the core runtime.
        """
        if decision not in {"allow", "deny"}:
            raise ValueError(f"invalid decision {decision!r}")
        if scope not in {"once", "turn", "session"}:
            raise ValueError(f"invalid scope {scope!r}")
        request = self._permissions.get(request_id)
        if request is None:
            raise LookupError(f"unknown permission request {request_id}")
        # T930: the in-memory twin sits behind the same conditional-write seam
        # as the real store — duplicate resolutions are LOST and stay silent.
        from nini_core import settle_conditionally

        # Contract §2: `by` records which client approved (cli | web | mobile).
        if by not in {"cli", "web", "mobile"}:
            by = "cli"

        async def read_row(rid: str) -> dict[str, Any] | None:
            already = self._decisions.get(rid)
            if already is None:
                return {"id": rid, "session": request.session, "status": "pending"}
            return {
                "id": rid,
                "session": request.session,
                "tool": request.tool,
                "status": "resolved",
                "decision": already,
                "by": self._deciders.get(rid, by),
                "resolved_by_source": self._sources.get(rid),
            }

        async def write() -> bool:
            if request_id in self._decisions:
                return False  # conditional write lost: first decision wins
            self._decisions[request_id] = decision
            self._deciders[request_id] = by
            self._sources[request_id] = source
            return True

        settled = await settle_conditionally(
            write,
            read_back=read_row,
            row_id=request_id,
            what=f"permission {request_id}",
        )
        if not settled.may_announce:
            return await read_row(request_id) or {
                "id": request_id,
                "session": request.session,
                "tool": request.tool,
                "status": "resolved",
                "decision": self._decisions.get(request_id, decision),
                "by": self._deciders.get(request_id, by),
                "resolved_by_source": self._sources.get(request_id),
            }
        payload: dict[str, Any] = {
            "request_id": request_id,
            "decision": decision,
            "by": by,
        }
        if decision == "allow":
            # §23: echo the granted scope (and the requested wildcard).
            payload["scope"] = scope
            payload["tool"] = tool or request.tool
        if source is not None:
            payload["source"] = source
        await self._emit("permission.resolved", request.session, payload)
        return {
            "id": request_id,
            "session": request.session,
            "tool": request.tool,
            "status": "resolved",
            "decision": decision,
            "by": by,
            "resolved_by_source": source,
        }

    async def pending_permissions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        """Pending approvals in the same shape core's store returns (T929)."""
        rows: list[dict[str, Any]] = []
        for request in self._permissions.values():
            if self._decisions.get(request.id) is not None:
                continue
            if session_id is not None and request.session != session_id:
                continue
            created = request.created_at
            expires = request.expires_at
            rows.append(
                {
                    "id": request.id,
                    "session": request.session,
                    "message_id": request.message_id,
                    "tool": request.tool,
                    "title": request.title,
                    "payload": dict(request.payload or {}),
                    "status": "pending",
                    "created_at": created if isinstance(created, str) else iso(created),
                    "expires_at": None
                    if expires is None
                    else (expires if isinstance(expires, str) else iso(expires)),
                    "author": {"kind": "unknown"},
                }
            )
        return rows

    # -------------------------------------------------------------- questions
    @staticmethod
    def _question_view(request: QuestionRequest) -> dict[str, Any]:
        return {
            "id": request.id,
            "session": request.session,
            "tool_call_id": request.tool_call_id,
            "created_at": iso(request.created_at),
            "expires_at": iso(request.expires_at) if request.expires_at else None,
            "questions": request.questions,
        }

    def _question_state(self, request: QuestionRequest) -> dict[str, Any]:
        """Internal row the route renders after a submission (status + echo)."""
        return {
            **self._question_view(request),
            "status": request.status,
            "answers": request.answers,
            "by": request.by,
            "reason": request.reason,
            "message_id": request.message_id,
        }

    async def create_question(
        self,
        session_id: str,
        questions: list[dict[str, Any]],
        *,
        tool_call_id: str | None = None,
        message_id: str | None = None,
        author: dict[str, Any] | None = None,
    ) -> QuestionRequest:
        """Open a decision card (test/demo hook; there is no model in the stub).

        ``author`` (T1124) is who initiated the turn that asked — the stub has no
        turns, so a caller building a card says it explicitly; ``None`` reads
        back as ``{"kind": "unknown"}`` (host-only) exactly like a pre-v17 row.
        """
        try:
            from nini_core.question import normalize_questions

            questions = normalize_questions(questions)
        except ImportError:  # pragma: no cover - stub must boot without nini-core
            pass
        request = QuestionRequest(
            id=_new_id("qst"),
            session=session_id,
            message_id=message_id,
            tool_call_id=tool_call_id,
            questions=questions,
            author=author,
        )
        self._questions[request.id] = request
        await self._emit(
            "question.requested",
            session_id,
            {"request": self._question_view(request)},
        )
        return request

    async def question_row(self, request_id: str) -> dict[str, Any] | None:
        """The card's ledger row, `author` included (T1124).

        The same read the real runtime serves from `questions.author`, so the
        answer gate has one input shape whichever runtime is behind it. An
        absent card answers ``None`` (the route has already 404'd that case).
        """
        request = self._questions.get(request_id)
        if request is None:
            return None
        row = self._question_state(request)
        author = request.author if isinstance(request.author, dict) else None
        row["author"] = author or {"kind": "unknown"}
        return row

    async def list_questions(self, session_id: str | None = None) -> list[dict[str, Any]]:
        rows = [
            request
            for request in self._questions.values()
            if request.status == "pending" and (session_id is None or request.session == session_id)
        ]
        rows.sort(key=lambda request: (request.created_at, request.id))
        return [self._question_view(request) for request in rows]

    async def resolve_question(
        self,
        request_id: str,
        answers: list[list[str]],
        by: str = "cli",
        *,
        reason: str | None = None,
    ) -> dict[str, Any]:
        """Answer once; a duplicate reads back the stored answer (contract §40).

        ``reason="no_channel"`` (T806) is the one reason a client may send: the
        card was never shown to a person, so it closes ``expired`` instead of
        ``resolved`` — 「已过期 · 无人可答」, not 「已在其它设备回答」. Every other
        outcome of this method stays ``resolved`` with ``reason=None``.
        """
        request = self._questions.get(request_id)
        if request is None:
            from nini_core.errors import QuestionNotFound

            raise QuestionNotFound(request_id)
        if request.status != "pending":
            return self._question_state(request)
        if by not in {"cli", "web", "mobile"}:
            by = "cli"
        normalized: list[list[str]] = []
        for index, item in enumerate(answers or []):
            if not isinstance(item, list) or any(not isinstance(entry, str) for entry in item):
                raise ValueError(f"answers[{index}] must be an array of strings")
            normalized.append([str(entry) for entry in item])
        while len(normalized) < len(request.questions):
            normalized.append([])
        if reason:
            # "Nobody was asked" is the whole statement: an answer cannot ride
            # along with it, so the stored answers are the empty ones (§40.4).
            normalized = [[] for _ in request.questions]
        # T930: same conditional-write seam as the real store (status='pending'
        # is the guard; a closed card is LOST and cannot be rewritten).
        from nini_core import settle_conditionally

        async def read_row(rid: str) -> dict[str, Any] | None:
            card = self._questions.get(rid)
            return None if card is None else self._question_state(card)

        async def write() -> bool:
            if request.status != "pending":
                return False
            request.status = "expired" if reason else "resolved"
            request.answers = normalized[: len(request.questions)]
            request.by = by
            request.reason = reason
            return True

        settled = await settle_conditionally(
            write,
            read_back=read_row,
            row_id=request_id,
            what=f"question {request_id}",
        )
        if not settled.may_announce:
            return self._question_state(request)
        payload = {
            "request_id": request.id,
            "answers": request.answers,
            "by": by,
            "tool_call_id": request.tool_call_id,
            "reason": reason,
        }
        await self._emit("question.resolved", request.session, payload)
        return self._question_state(request)

    # ------------------------------------------------------------------ events
    async def replay(self, since: int, limit: int = 5000) -> list[dict[str, Any]]:
        events = [event for event in self._events if event["seq"] > since]
        return events[:limit]

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._subs.add(queue)
        try:
            while True:
                yield await queue.get()
        finally:
            self._subs.discard(queue)

    async def _emit(
        self,
        type_: str,
        session: str | None,
        data: dict[str, Any],
    ) -> None:
        self._seq += 1
        event = {
            "v": 1,
            "seq": self._seq,
            "ts": iso(now()),
            "type": type_,
            "session": session,
            "data": data,
        }
        self._events.append(event)
        for queue in list(self._subs):
            queue.put_nowait(event)

    async def _set_status(self, session: Session, status: str) -> None:
        session.status = status  # type: ignore[assignment]
        session.updated_at = now()
        await self._save_session(session)
        await self._emit("session.updated", session.id, {"session": dump(session)})
        if session.parent_id:
            await self.publish_subagents(session.parent_id)

    # ------------------------------------------------------------------ storage
    async def _save_session(self, session: Session) -> None:
        if self._conn is None:
            return
        await self._conn.execute(
            "INSERT OR REPLACE INTO sessions"
            " (id, title, cwd, model, status, created_at, updated_at, pinned_at,"
            "  parent_id, kind, label, agent, engine, project_id, path, owner_code_id)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                session.id,
                session.title,
                session.cwd,
                session.model,
                session.status,
                iso(session.created_at),
                iso(session.updated_at),
                iso(session.pinned_at) if session.pinned_at else None,
                session.parent_id,
                session.kind,
                session.label,
                session.agent,
                session.engine,
                session.project_id,
                session.path,
                session.owner_code_id,
            ),
        )
        await self._conn.commit()

    async def _save_message(self, message: Message) -> None:
        if self._conn is None:
            return
        await self._conn.execute(
            "INSERT OR REPLACE INTO messages (id, session, role, created_at, parts)"
            " VALUES (?, ?, ?, ?, ?)",
            (
                message.id,
                message.session,
                message.role,
                iso(message.created_at),
                json.dumps([dump(part) for part in message.parts], separators=(",", ":")),
            ),
        )
        await self._conn.commit()

    async def _load(self) -> None:
        assert self._conn is not None
        async with self._conn.execute(
            "SELECT id, title, cwd, model, status, created_at, updated_at, pinned_at,"
            " parent_id, kind, label, agent, engine, project_id, path, owner_code_id"
            " FROM sessions"
        ) as cur:
            for row in await cur.fetchall():
                session = Session(
                    id=row[0],
                    title=row[1],
                    cwd=row[2],
                    model=row[3],
                    status=row[4],
                    created_at=_parse(row[5]),
                    updated_at=_parse(row[6]),
                    pinned_at=_parse(row[7]) if row[7] else None,
                    parent_id=row[8],
                    kind=row[9] or "root",
                    label=row[10],
                    agent=row[11],
                    engine=row[12] or (NINI_ENGINE if not row[11] else row[11]),
                    project_id=row[13],
                    path=row[14],
                    owner_code_id=row[15],
                )
                self._sessions[session.id] = session
                self._messages.setdefault(session.id, [])
        async with self._conn.execute(
            "SELECT id, session, role, created_at, parts FROM messages ORDER BY created_at ASC"
        ) as cur:
            for row in await cur.fetchall():
                parts = [Part.model_validate(item) for item in json.loads(row[4])]
                message = Message(
                    id=row[0],
                    session=row[1],
                    role=row[2],
                    created_at=_parse(row[3]),
                    parts=parts,
                )
                self._messages.setdefault(message.session, []).append(message)


def _parse(value: str) -> Any:
    return parse_ts(value)


def _chunks(text: str, size: int = 8) -> list[str]:
    return [text[i : i + size] for i in range(0, len(text), size)] or [""]


def _tokens(text: str) -> int:
    return max(1, len(text) // 4)


# `SqliteRuntime` is the name the contract expects from `nini_core`; the stub
# accepts the same construction shape so the fallback is a drop-in.
SqliteRuntime = MemoryRuntime
