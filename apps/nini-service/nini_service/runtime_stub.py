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
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Protocol

import aiosqlite

from nini_service.errors import ApiError
from nini_service.models import (
    Message,
    Part,
    PermissionRequest,
    Session,
    dump,
    dump_message,
    iso,
    now,
    parse_ts,
)

# Mirrors `nini_core.runtime.PROMPT_KEY_TTL_SECONDS`; duplicated on purpose so
# the stub keeps working when nini-core is not installed (see module docstring).
PROMPT_KEY_TTL_SECONDS = 24 * 3600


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
    updated_at TEXT NOT NULL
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

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session: ...

    async def get_session(self, session_id: str) -> Session: ...

    async def delete_session(self, session_id: str) -> None: ...

    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]: ...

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
        self, request_id: str, decision: str, by: str = "cli"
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
        # (session, client_request_id) -> {message_id, body_hash, expires_at}
        self._prompt_keys: dict[tuple[str, str], dict[str, Any]] = {}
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
        await self._conn.commit()
        await self._load()

    async def stop(self) -> None:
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
        self, limit: int = 50, before: tuple[str, str] | datetime | None = None
    ) -> tuple[list[Session], bool, tuple[str, str] | None]:
        """Keyset page over the in-memory sessions (same contract as nini-core).

        `before` is either the raw `(updated_at, id)` pair encoded by the
        service, or a bare `datetime` for a pre-cursor client's
        `?before=<updated_at>` (exclusive instant, no id tie-break). The stub
        stores whole `Session` models, so comparisons run on the models'
        timestamps and stay exact regardless of the text dialect.
        """
        size = max(int(limit), 0)
        if size == 0:
            return [], False, None
        ordered = sorted(
            self._sessions.values(),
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

    async def create_session(
        self,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session:
        session = Session(
            id=_new_id("ses"),
            title=title or "New session",
            cwd=cwd or self.workspace,
            model=model,
        )
        self._sessions[session.id] = session
        self._messages[session.id] = []
        await self._save_session(session)
        await self._emit("session.created", session.id, {"session": dump(session)})
        return session

    async def get_session(self, session_id: str) -> Session:
        try:
            return self._sessions[session_id]
        except KeyError:
            raise LookupError(f"unknown session {session_id}") from None

    async def delete_session(self, session_id: str) -> None:
        session = await self.get_session(session_id)
        task = self._tasks.pop(session_id, None)
        if task is not None:
            task.cancel()
        self._sessions.pop(session_id, None)
        self._messages.pop(session_id, None)
        if self._conn is not None:
            await self._conn.execute("DELETE FROM messages WHERE session = ?", (session_id,))
            await self._conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))
            await self._conn.commit()
        await self._emit("session.deleted", session_id, {"session_id": session.id})

    # ------------------------------------------------------------------ messages
    async def list_messages(self, session_id: str, limit: int = 200) -> list[Message]:
        if session_id not in self._sessions:
            raise LookupError(f"unknown session {session_id}")
        messages = self._messages.get(session_id, [])
        if limit and len(messages) > limit:
            messages = messages[-limit:]
        return messages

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
    ) -> str:
        """Stub turn. Honours `client_request_id` like the real runtime does.

        The ledger is process-local here (the stub is a test double, not a
        durable engine), but the *contract* is identical: same key ⇒ same
        `message_id`, no second message, no second turn. The check and the
        insert are separated by no `await`, so `asyncio.gather` of N identical
        prompts still creates exactly one message.
        """
        session = await self.get_session(session_id)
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
        message = Message(id=_new_id("msg"), session=session_id, role="user")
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
        if key:
            self._prompt_keys[(session_id, key)] = {
                "message_id": message.id,
                "body_hash": _body_hash(text, attachments),
                "expires_at": time.time() + PROMPT_KEY_TTL_SECONDS,
            }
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
        await self._set_status(session, "running")
        task = asyncio.create_task(self._run_turn(session_id, text))
        self._tasks[session_id] = task
        self._task_started[session_id] = time.monotonic()
        task.add_done_callback(lambda finished: self._forget_task(session_id, finished))
        return message.id

    def _forget_task(self, session_id: str, task: asyncio.Task[None]) -> None:
        if self._tasks.get(session_id) is task:
            self._tasks.pop(session_id, None)
        self._task_started.pop(session_id, None)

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
        """Cancel the stub turn. Idle ⇒ no event and ``False`` (idempotent)."""
        session = await self.get_session(session_id)
        task = self._tasks.pop(session_id, None)
        self._task_started.pop(session_id, None)
        if task is not None:
            task.cancel()
        if session.status != "idle":
            await self._set_status(session, "idle")
            return True
        return False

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
        already = self._decisions.get(request_id)
        if already is not None:
            return {
                "id": request_id,
                "session": request.session,
                "status": "resolved",
                "decision": already,
                "by": self._deciders.get(request_id, by),
            }  # idempotent
        # Contract §2: `by` records which client approved (cli | web | mobile).
        if by not in {"cli", "web", "mobile"}:
            by = "cli"
        self._decisions[request_id] = decision
        self._deciders[request_id] = by
        payload: dict[str, Any] = {
            "request_id": request_id,
            "decision": decision,
            "by": by,
        }
        if decision == "allow":
            # §23: echo the granted scope (and the requested wildcard).
            payload["scope"] = scope
            payload["tool"] = tool or request.tool
        await self._emit("permission.resolved", request.session, payload)
        return {
            "id": request_id,
            "session": request.session,
            "status": "resolved",
            "decision": decision,
            "by": by,
        }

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

    # ------------------------------------------------------------------ storage
    async def _save_session(self, session: Session) -> None:
        if self._conn is None:
            return
        await self._conn.execute(
            "INSERT OR REPLACE INTO sessions"
            " (id, title, cwd, model, status, created_at, updated_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                session.id,
                session.title,
                session.cwd,
                session.model,
                session.status,
                iso(session.created_at),
                iso(session.updated_at),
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
            "SELECT id, title, cwd, model, status, created_at, updated_at FROM sessions"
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
