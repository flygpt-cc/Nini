"""Nini adapter (contract §25) implemented on top of the Agent Client Protocol.

The bridge is a pure translation layer:

```text
nini-service ──JSON-RPC──▶ AcpBridge ──ACP frames──▶ `opencode acp`
      ▲                        │
      └──── event{seq,…} ◀─────┘   (SeqStore persists the seq before sending)
```

Nine methods map onto ACP (see ``docs/ACP-BRIDGE.md`` for the full table)::

    initialize            → ACP initialize
    sessions.create       → session/new (+ session/set_config_option for model)
    sessions.list         → the bridge's own persisted index (Nini-created only)
    sessions.get          → local index / session/list
    sessions.delete       → session/delete, then local index
    messages.list         → local transcript (empty for unknown sessions)
    snapshot              → local transcript (synthetic empty for unknown)
    prompt                → session/prompt; returns the user message id at once
    abort                 → session/cancel notification
    permissions.resolve   → answer to session/request_permission

``sessions.list`` deliberately does **not** proxy ACP ``session/list``: that call
returns the agent's *global* history (every ``opencode`` session on the machine,
including ones Nini never created), and mixing it in produces list entries that
open onto "no messages". Only sessions created through this bridge are listed;
``--list-remote`` opts back into the merge for debugging.

Deliberate non-goals: pin/rename (§32/§35), image parts, fork/resume, and any
Nini business rule (queueing, budgets, approvals) — those stay in the host.
"""

from __future__ import annotations

import asyncio
import contextlib
import logging
import os
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from nini_adapter import AdapterError, AdapterServer
from nini_adapter.protocol import ADAPTER_FAILED, SessionBusy, session_to_wire
from nini_protocol import Message, Part, Session, SessionStatus, TurnReason, utcnow

from . import mapping
from .session_index import SESSION_INDEX_CAPACITY, SessionIndex
from .supervisor import AcpSupervisor
from .transcript import SessionState, TranscriptStore
from .transport import (
    AcpError,
    AcpProcessExited,
    AcpRpcError,
    AcpTimeout,
    AcpUnavailable,
)

log = logging.getLogger("nini_acp_bridge.bridge")

DEFAULT_REQUEST_TIMEOUT = 30.0
DEFAULT_PERMISSION_TIMEOUT = 120.0
"""With no answer from any client, deny after this (same budget as host approvals)."""
DEFAULT_ABORT_TIMEOUT = 10.0


@dataclass
class _Turn:
    """One in-flight ``prompt`` (the ACP session runs one turn at a time)."""

    session_id: str
    user_message_id: str
    started: float
    assistants: list[Message] = field(default_factory=list)
    parts: dict[str, Part] = field(default_factory=dict)
    tools: dict[str, Part] = field(default_factory=dict)
    tool_started: dict[str, float] = field(default_factory=dict)
    tool_done: set[str] = field(default_factory=set)
    plan_part: Part | None = None
    steps: int = 0
    finished: bool = False

    @property
    def assistant(self) -> Message | None:
        return self.assistants[-1] if self.assistants else None


@dataclass
class _PendingPermission:
    request_id: str
    session_id: str
    tool: str
    options: list[dict[str, Any]]
    future: asyncio.Future[dict[str, Any]]


class AcpBridge(AdapterServer):
    """AdapterServer that drives an ACP agent as if it were a native Nini agent."""

    capabilities = {"tools": True, "pty": False, "resume": True}

    def __init__(
        self,
        *,
        command: str | Sequence[str] = "opencode acp",
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        state_dir: str | Path | None = None,
        seq_path: str | None = None,
        name: str = "OpenCode (ACP)",
        version: str = "0.1.0",
        request_timeout: float = DEFAULT_REQUEST_TIMEOUT,
        permission_timeout: float = DEFAULT_PERMISSION_TIMEOUT,
        abort_timeout: float = DEFAULT_ABORT_TIMEOUT,
        default_model: str | None = None,
        allow_fs: bool = False,
        list_remote: bool = False,
        max_restarts: int = 3,
        restart_window: float = 300.0,
        backoff: Sequence[float] = (0.25, 0.5, 1.0),
        transport_factory: Any = None,
    ) -> None:
        state = Path(state_dir or "~/.nini/acp-bridge").expanduser()
        state.mkdir(parents=True, exist_ok=True)
        super().__init__(
            name=name,
            version=version,
            capabilities=dict(self.capabilities),
            seq_path=seq_path or str(state / "seq.json"),
            workspace=cwd,
        )
        self.command = command
        self.request_timeout = float(request_timeout)
        self.permission_timeout = float(permission_timeout)
        self.abort_timeout = float(abort_timeout)
        self.default_model = default_model
        self.allow_fs = bool(allow_fs)
        self.list_remote = bool(list_remote)
        self.store = TranscriptStore(capacity=SESSION_INDEX_CAPACITY)
        self.index = SessionIndex(state / "sessions.json", capacity=SESSION_INDEX_CAPACITY)
        for restored in self.index.sessions():
            # Metadata only: the transcript is rebuilt as turns stream in.
            self.store.put(SessionState(session=restored))

        self.supervisor = AcpSupervisor(
            command,
            cwd=cwd,
            env=env,
            request_timeout=request_timeout,
            client_capabilities=self._client_capabilities(),
            max_restarts=max_restarts,
            restart_window=restart_window,
            backoff=backoff,
            transport_factory=transport_factory,
            on_notification=self._on_session_update,
            on_request=self._on_agent_request,
            on_exit=self._on_agent_exit,
        )

        self._turns: dict[str, _Turn] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._permissions: dict[str, _PendingPermission] = {}
        self._resolved: dict[str, dict[str, Any]] = {}
        self._prompt_keys: dict[tuple[str, str], str] = {}
        self._event_lock = asyncio.Lock()

        self.agent_info: dict[str, Any] = {}
        self.auth_methods: list[dict[str, Any]] = []
        self.acp_capabilities: dict[str, Any] = {}

    # ------------------------------------------------------------- handshake
    def _client_capabilities(self) -> dict[str, Any]:
        return {
            "fs": {"readTextFile": self.allow_fs, "writeTextFile": self.allow_fs},
            "terminal": False,
        }

    async def on_initialize(self, params: Mapping[str, Any]) -> Mapping[str, Any]:
        await self._ensure_agent()
        return {
            "capabilities": dict(self.capabilities),
            "agent": self.agent_info,
            "auth_methods": self.auth_methods,
            "acp": {
                "protocolVersion": 1,
                "capabilities": self.acp_capabilities,
                "clientCapabilities": self._client_capabilities(),
            },
            "health": self.supervisor.health(),
        }

    async def _ensure_agent(self) -> None:
        try:
            await self.supervisor.ensure()
        except (AcpUnavailable, AcpTimeout, AcpProcessExited, AcpError) as exc:
            raise self._failure("initialize", exc) from None
        self._capture_identity()

    def _capture_identity(self) -> None:
        result = self.supervisor.init_result or {}
        info = result.get("agentInfo")
        if isinstance(info, Mapping):
            self.agent_info = dict(info)
        methods = result.get("authMethods")
        if isinstance(methods, Sequence) and not isinstance(methods, (str, bytes)):
            self.auth_methods = [dict(item) for item in methods if isinstance(item, Mapping)]
        caps = result.get("agentCapabilities")
        if isinstance(caps, Mapping):
            self.acp_capabilities = dict(caps)
        self.capabilities = {
            "tools": True,
            "pty": False,
            # ACP `loadSession`/`resume` only exist when the agent advertises them.
            "resume": bool(self.acp_capabilities.get("loadSession", True)),
        }

    # ------------------------------------------------------------------ events
    async def _event(
        self, type_: str, session: str | None = None, data: Mapping[str, Any] | None = None
    ) -> int:
        """Serialize bridge events so a turn's frames keep their causal order."""
        async with self._event_lock:
            return await self.emit(type_, session, data)

    # ---------------------------------------------------------------- sessions
    async def create_session(
        self,
        *,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session:
        await self._ensure_agent()
        target = cwd or self.workspace or os.getcwd()
        try:
            result = await self.supervisor.call("session/new", {"cwd": target, "mcpServers": []})
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            raise self._failure("session/new", exc) from None
        session_id = mapping.session_id_of(result)
        if not session_id:
            raise AdapterError(
                "ACP session/new returned no sessionId",
                code=ADAPTER_FAILED,
                data={"acp_method": "session/new"},
            )
        options = _list_of_mappings(
            result.get("configOptions") if isinstance(result, Mapping) else None
        )
        selected = model or self.default_model
        if selected:
            options = await self._set_model(session_id, selected)
        chosen = mapping.current_model(options) or selected
        session = Session(
            id=session_id,
            title=mapping.trim_title(title, target),
            cwd=target,
            model=chosen,
            created_at=utcnow(),
            updated_at=utcnow(),
        )
        self.store.put(SessionState(session=session))
        self.index.upsert(session)
        await self._event("session.created", session_id, {"session": session_to_wire(session)})
        return session

    async def _set_model(self, session_id: str, model: str) -> list[dict[str, Any]]:
        try:
            result = await self.supervisor.call(
                "session/set_config_option",
                {"sessionId": session_id, "configId": "model", "value": model},
            )
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            raise self._failure("session/set_config_option", exc) from None
        options = result.get("configOptions") if isinstance(result, Mapping) else None
        return _list_of_mappings(options)

    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> Sequence[Session]:
        # ACP has no subagents here; §33 scoping does not apply.
        await self._ensure_agent()
        # The persisted index is authoritative: it only holds sessions created
        # through Nini. The in-memory store overlays fresher metadata (status /
        # updated_at) for rows restored from disk.
        rows: dict[str, Session] = {session.id: session for session in self.index.sessions()}
        for state in self.store.values():
            rows[state.session.id] = state.session
        if self.list_remote:
            # Debug only (``--list-remote``): ACP `session/list` is the agent's
            # global history. Never persisted to sessions.json.
            for session in await self._acp_list_sessions():
                rows[session.id] = session
        ordered = sorted(
            rows.values(),
            key=lambda session: (session.updated_at, session.id),
            reverse=True,
        )
        return ordered[: max(1, limit)]

    async def _acp_list_sessions(self) -> list[Session]:
        caps = self.acp_capabilities.get("sessionCapabilities")
        if not isinstance(caps, Mapping) or "list" not in caps:
            return []
        try:
            result = await self.supervisor.call("session/list", {})
        except AcpError as exc:
            if exc.code == -32601:
                return []
            log.warning("ACP session/list failed: %s", exc)
            return []
        except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            log.warning("ACP session/list unavailable: %s", exc)
            return []
        raw = result.get("sessions") if isinstance(result, Mapping) else result
        sessions: list[Session] = []
        for item in raw if isinstance(raw, Sequence) and not isinstance(raw, (str, bytes)) else []:
            session = mapping.session_from_acp(item, cwd=self.workspace)
            if not session.id:
                continue
            known = self.store.peek(session.id)
            if known is not None:
                session.model = session.model or known.session.model
                self.store.put(SessionState(session=session))
            else:
                self.store.put(SessionState(session=session))
            sessions.append(session)
        return sessions

    async def get_session(self, session_id: str) -> Session:
        state = self.store.get(session_id)
        if state is None:
            await self.list_sessions(self.store.capacity)
            state = self.store.get(session_id)
        if state is None:
            raise self.not_found(session_id)
        return state.session

    async def delete_session(self, session_id: str) -> None:
        caps = self.acp_capabilities.get("sessionCapabilities")
        if isinstance(caps, Mapping) and "delete" in caps:
            try:
                await self.supervisor.call("session/delete", {"sessionId": session_id})
            except AcpError as exc:
                log.warning("ACP session/delete %s failed: %s", session_id, exc)
            except (AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
                raise self._failure("session/delete", exc) from None
        task = self._tasks.pop(session_id, None)
        if task is not None:
            task.cancel()
        self._turns.pop(session_id, None)
        self.store.pop(session_id)
        self.index.remove(session_id)
        await self._event("session.deleted", session_id, {"session_id": session_id})

    # ---------------------------------------------------------------- messages
    async def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 200,
        before: str | int | None = None,
    ) -> Mapping[str, Any]:
        state = self.store.get(session_id)
        if state is None:
            return {"items": [], "has_more": False, "oldest_seq": None}
        items = state.messages
        end = len(items)
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                end = max(0, min(int(token) - 1, len(items)))
            else:
                for index, message in enumerate(items):
                    if message.id == token:
                        end = index
                        break
        start = max(0, end - max(1, limit))
        page = items[start:end]
        return {
            "items": page,
            "has_more": start > 0,
            "oldest_seq": start + 1 if page else None,
        }

    async def snapshot(self, session_id: str, *, limit: int | None = None) -> Mapping[str, Any]:
        state = self.store.get(session_id)
        if state is None:
            now = utcnow()
            session = Session(
                id=session_id,
                title="Unknown session",
                cwd=self.workspace,
                created_at=now,
                updated_at=now,
            )
            return {"session": session, "messages": []}
        messages = state.messages[-(limit or 200) :] if limit else list(state.messages)
        return {"session": state.session, "messages": list(messages)}

    # ------------------------------------------------------------------ prompt
    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
    ) -> str:
        await self.get_session(session_id)  # raises -32010 for an unknown session
        state = self.store.get(session_id)
        assert state is not None
        if state.running or session_id in self._turns:
            raise SessionBusy(f"session {session_id} already has a turn running")
        key = (session_id, client_request_id or "")
        if client_request_id and key in self._prompt_keys:
            return self._prompt_keys[key]

        user = Message(id=self.new_id("msg"), session=session_id, role="user")
        user.parts = [Part(id=self.new_id("prt"), message_id=user.id, type="text", text=text)]
        for item in attachments or []:
            user.parts.append(
                Part(
                    id=self.new_id("prt"),
                    message_id=user.id,
                    type="file",
                    state=dict(item) if isinstance(item, Mapping) else {"value": item},
                )
            )
        state.add_message(user)
        if client_request_id:
            self._prompt_keys[key] = user.id
        await self._event(
            "message.created",
            session_id,
            {"message": user.model_dump(mode="json", exclude={"parts"})},
        )
        for part in user.parts:
            await self._event(
                "part.updated", session_id, {"message_id": user.id, "part": _dump(part)}
            )

        state.running = True
        state.set_status(SessionStatus.RUNNING)
        await self._event(
            "session.updated", session_id, {"session": session_to_wire(state.session)}
        )
        await self._event("turn.started", session_id, {"message_id": user.id})

        turn = _Turn(session_id=session_id, user_message_id=user.id, started=time.monotonic())
        self._turns[session_id] = turn
        self._tasks[session_id] = asyncio.create_task(
            self._run_turn(state, turn, text), name=f"acp-turn-{session_id}"
        )
        return user.id

    async def _run_turn(self, state: SessionState, turn: _Turn, text: str) -> None:
        try:
            result = await self.supervisor.call(
                "session/prompt",
                {
                    "sessionId": turn.session_id,
                    "prompt": [{"type": "text", "text": text}],
                },
            )
        except asyncio.CancelledError:
            await self._finish_turn(state, turn, reason=TurnReason.ABORTED, usage=None, error=None)
            raise
        except (AcpError, AcpTimeout, AcpProcessExited, AcpUnavailable) as exc:
            await self._event("error", turn.session_id, {"code": "acp_error", "message": str(exc)})
            await self._finish_turn(
                state, turn, reason=TurnReason.ERROR, usage=None, error=str(exc)
            )
        except Exception as exc:  # noqa: BLE001 - a bad turn must not kill the bridge
            log.exception("ACP turn failed for %s", turn.session_id)
            await self._event(
                "error",
                turn.session_id,
                {"code": "bridge_error", "message": f"{type(exc).__name__}: {exc}"},
            )
            await self._finish_turn(
                state, turn, reason=TurnReason.ERROR, usage=None, error=str(exc)
            )
        else:
            payload = result if isinstance(result, Mapping) else {}
            await self._finish_turn(
                state,
                turn,
                reason=mapping.stop_reason_to_turn_reason(payload.get("stopReason")),
                usage=payload.get("usage"),
                error=_stop_error(payload.get("stopReason")),
            )
        finally:
            if self._tasks.get(turn.session_id) is asyncio.current_task():
                self._tasks.pop(turn.session_id, None)
            self._turns.pop(turn.session_id, None)

    async def _finish_turn(
        self,
        state: SessionState,
        turn: _Turn,
        *,
        reason: TurnReason,
        usage: Any,
        error: str | None,
    ) -> None:
        if turn.finished:
            return
        turn.finished = True
        for assistant in turn.assistants:
            for part in assistant.parts or []:
                await self._event(
                    "part.updated",
                    turn.session_id,
                    {"message_id": assistant.id, "part": _dump(part)},
                )
            await self._event(
                "message.completed",
                turn.session_id,
                {
                    "message_id": assistant.id,
                    "usage": mapping.usage_from_acp(usage),
                },
            )
        state.running = False
        state.set_status(SessionStatus.IDLE)
        self.index.upsert(state.session)  # keep updated_at durable across restarts
        await self._event(
            "session.updated", turn.session_id, {"session": session_to_wire(state.session)}
        )
        payload: dict[str, Any] = {
            "message_id": turn.user_message_id,
            "reason": str(reason),
            "duration_ms": max(0, int((time.monotonic() - turn.started) * 1000)),
            "steps": len(turn.assistants),
        }
        if reason == TurnReason.ERROR and error:
            payload["error"] = error
        await self._event("turn.finished", turn.session_id, payload)

    async def abort(self, session_id: str) -> bool:
        state = self.store.get(session_id)
        if state is None:
            await self.get_session(session_id)
            state = self.store.get(session_id)
        assert state is not None
        task = self._tasks.get(session_id)
        turn = self._turns.get(session_id)
        if task is None or turn is None:
            return False
        transport = self.supervisor.transport
        if transport is not None and transport.alive:
            with contextlib.suppress(AcpProcessExited, Exception):
                await transport.notify("session/cancel", {"sessionId": session_id})
        try:
            await asyncio.wait_for(asyncio.shield(task), timeout=self.abort_timeout)
        except TimeoutError:
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
            await self._finish_turn(state, turn, reason=TurnReason.ABORTED, usage=None, error=None)
        except (asyncio.CancelledError, Exception):
            pass
        return True

    # ------------------------------------------------------------ permissions
    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> Mapping[str, Any]:
        payload = self._resolved.get(request_id)
        if payload is not None:
            return {"ok": True, **payload}
        pending = self._permissions.get(request_id)
        if pending is None:
            # Already timed out / bridge restarted: never turn a late click into a
            # 404-style failure, just report that nothing was waiting.
            return {
                "ok": True,
                "request_id": request_id,
                "decision": decision,
                "scope": scope,
                "noop": True,
            }
        stored = {
            "request_id": request_id,
            "decision": decision,
            "by": by or "cli",
            "scope": scope,
            "tool": tool or pending.tool,
        }
        self._resolved[request_id] = stored
        if not pending.future.done():
            pending.future.set_result(stored)
        return {"ok": True, **stored}

    async def _handle_permission(self, params: Mapping[str, Any]) -> dict[str, Any]:
        session_id = mapping.session_id_of({"sessionId": params.get("sessionId")}) or "unknown"
        options = mapping.permission_options(params)
        request_id = self.new_id("perm")
        turn = self._turns.get(session_id)
        message_id = (
            turn.assistant.id
            if turn and turn.assistant
            else (turn.user_message_id if turn else None)
        )
        tool_call = params.get("toolCall")
        tool = mapping.tool_name_of(tool_call if isinstance(tool_call, Mapping) else {})
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        pending = _PendingPermission(
            request_id=request_id,
            session_id=session_id,
            tool=tool,
            options=options,
            future=future,
        )
        self._permissions[request_id] = pending
        await self._event(
            "permission.requested",
            session_id,
            {
                "request": mapping.permission_request(
                    request_id=request_id,
                    session_id=session_id,
                    message_id=message_id,
                    params=params,
                )
            },
        )
        try:
            resolved = await asyncio.wait_for(future, timeout=self.permission_timeout)
        except TimeoutError:
            self._permissions.pop(request_id, None)
            stored = {
                "request_id": request_id,
                "decision": "deny",
                "by": "system",
                "reason": "timeout",
            }
            self._resolved[request_id] = stored
            await self._event("permission.resolved", session_id, stored)
            return mapping.permission_response(None)
        finally:
            self._permissions.pop(request_id, None)
        await self._event("permission.resolved", session_id, resolved)
        option_id = mapping.choose_option(
            options, str(resolved.get("decision")), str(resolved.get("scope") or "once")
        )
        return mapping.permission_response(option_id)

    # --------------------------------------------------------------- agent I/O
    async def _on_agent_request(
        self, method: str, params: Mapping[str, Any], request_id: int | str | None
    ) -> Any:
        if method == "session/request_permission":
            return await self._handle_permission(params)
        if method == "fs/read_text_file":
            return await self._fs_read(params)
        if method == "fs/write_text_file":
            return await self._fs_write(params)
        raise AcpRpcError(-32601, f"unsupported ACP client method {method!r}")

    async def _fs_read(self, params: Mapping[str, Any]) -> dict[str, Any]:
        if not self.allow_fs:
            raise AcpRpcError(-32601, "fs/read_text_file not enabled (--allow-fs)")
        path = _string(params.get("path")) or _string(params.get("filePath"))
        if not path:
            raise AcpRpcError(-32602, "fs/read_text_file needs a path")
        try:
            return {"content": Path(path).expanduser().read_text(encoding="utf-8")}
        except OSError as exc:
            raise AcpRpcError(-32603, f"cannot read {path}: {exc}") from None

    async def _fs_write(self, params: Mapping[str, Any]) -> dict[str, Any]:
        if not self.allow_fs:
            raise AcpRpcError(-32601, "fs/write_text_file not enabled (--allow-fs)")
        path = _string(params.get("path")) or _string(params.get("filePath"))
        content = params.get("content")
        if not path or not isinstance(content, str):
            raise AcpRpcError(-32602, "fs/write_text_file needs path and content")
        target = Path(path).expanduser()
        try:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(content, encoding="utf-8")
        except OSError as exc:
            raise AcpRpcError(-32603, f"cannot write {path}: {exc}") from None
        return {}

    async def _on_agent_exit(self, reason: str) -> None:
        log.warning("ACP agent exited: %s", reason)

    # ---------------------------------------------------------------- updates
    async def _on_session_update(self, method: str, params: Mapping[str, Any]) -> None:
        if method != "session/update":
            log.debug("ignoring ACP notification %s", method)
            return
        session_id, update = mapping.split_update(params)
        if not session_id:
            return
        state = self.store.get(session_id)
        turn = self._turns.get(session_id)
        if state is None or turn is None:
            # A late update after the turn was finalized: the status/messages are
            # already settled, and inventing a turn here would only break ordering.
            return
        kind = mapping.update_kind(update)
        if kind == "agent_message_chunk":
            text = mapping.text_of_content(update.get("content"))
            if text:
                await self._delta(state, turn, update, "text", text)
        elif kind == "agent_thought_chunk":
            text = mapping.text_of_content(update.get("content"))
            if text:
                await self._delta(state, turn, update, "reasoning", text)
        elif kind == "tool_call":
            await self._tool_call(state, turn, update, new=True)
        elif kind == "tool_call_update":
            await self._tool_call(state, turn, update, new=False)
        elif kind == "plan":
            await self._plan(state, turn, update)
        elif kind in ("usage_update", "available_commands_update", "user_message_chunk"):
            pass  # usage comes with the prompt result; the user text is ours
        else:
            log.debug("unhandled session/update %r", kind)

    async def _assistant_message(
        self, state: SessionState, turn: _Turn, acp_message_id: str | None
    ) -> Message:
        # opencode appends `:reasoning:<n>` / `:tool:<n>` to the streamed id; fold
        # it back so reasoning, text and tool parts land on one Nini message.
        message_id = mapping.normalize_message_id(acp_message_id)
        current = turn.assistant
        if current is not None and (message_id is None or current.id == message_id):
            return current
        if message_id:
            for message in turn.assistants:
                if message.id == message_id:
                    return message
        message = Message(
            id=message_id or self.new_id("msg"),
            session=state.session.id,
            role="assistant",
            parts=[],
        )
        state.add_message(message)
        turn.assistants.append(message)
        await self._event(
            "message.created",
            message.session,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        return message

    async def _delta(
        self,
        state: SessionState,
        turn: _Turn,
        update: Mapping[str, Any],
        part_type: str,
        text: str,
    ) -> None:
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        key = f"{message.id}:{part_type}"
        part = turn.parts.get(key)
        if part is None:
            part = Part(id=self.new_id("prt"), message_id=message.id, type=part_type, text="")
            turn.parts[key] = part
            state.append_part(message, part)
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
        part.text = (part.text or "") + text
        await self._event(
            "part.delta",
            message.session,
            {"message_id": message.id, "part_id": part.id, "delta": text},
        )

    async def _tool_call(
        self,
        state: SessionState,
        turn: _Turn,
        update: Mapping[str, Any],
        *,
        new: bool,
    ) -> None:
        tool_call_id = mapping.tool_call_id_of(update) or self.new_id("tool")
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        part = turn.tools.get(tool_call_id)
        status = mapping.tool_status_of(update)
        if part is None:
            part = Part(
                id=self.new_id("prt"),
                message_id=message.id,
                type="tool",
                tool=mapping.tool_name_of(update),
                state={"status": status, "input": mapping.tool_input_of(update)},
            )
            turn.tools[tool_call_id] = part
            turn.tool_started[tool_call_id] = time.monotonic()
            state.append_part(message, part)
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
            await self._event(
                "tool.call",
                message.session,
                {
                    "message_id": message.id,
                    "part_id": part.id,
                    "tool": part.tool,
                    "input": mapping.tool_input_of(update),
                },
            )
        else:
            part.tool = (
                mapping.tool_name_of(update)
                if mapping.tool_name_of(update) != "tool"
                else part.tool
            )
            state_data = dict(part.state or {})
            state_data["status"] = status
            if mapping.tool_input_of(update):
                state_data["input"] = mapping.tool_input_of(update)
            part.state = state_data
            await self._event(
                "part.updated",
                message.session,
                {"message_id": message.id, "part": _dump(part)},
            )
        if new and status in ("pending", "in_progress"):
            return
        if status in ("completed", "failed") and tool_call_id not in turn.tool_done:
            turn.tool_done.add(tool_call_id)
            started = turn.tool_started.get(tool_call_id)
            await self._event(
                "tool.result",
                message.session,
                {
                    "message_id": message.id,
                    "part_id": part.id,
                    "status": status,
                    "output": mapping.tool_output_of(update),
                    "duration_ms": (
                        max(0, int((time.monotonic() - started) * 1000)) if started else None
                    ),
                },
            )

    async def _plan(self, state: SessionState, turn: _Turn, update: Mapping[str, Any]) -> None:
        message = await self._assistant_message(state, turn, mapping.message_id_of(update))
        text = mapping.plan_text(update)
        if not text:
            return
        part = turn.plan_part
        if part is None:
            part = Part(id=self.new_id("prt"), message_id=message.id, type="text", text="")
            turn.plan_part = part
            state.append_part(message, part)
        part.text = text
        await self._event(
            "part.updated", message.session, {"message_id": message.id, "part": _dump(part)}
        )

    # ---------------------------------------------------------------- shutdown
    async def on_shutdown(self) -> None:
        for pending in list(self._permissions.values()):
            if not pending.future.done():
                pending.future.set_result(
                    {
                        "request_id": pending.request_id,
                        "decision": "deny",
                        "by": "system",
                        "scope": "once",
                        "tool": pending.tool,
                    }
                )
        self._permissions.clear()
        for task in list(self._tasks.values()):
            task.cancel()
        if self._tasks:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await asyncio.gather(*self._tasks.values(), return_exceptions=True)
        self._tasks.clear()
        await self.supervisor.close()

    # ---------------------------------------------------------------- failure
    def _failure(self, method: str, exc: Exception) -> AdapterError:
        data: dict[str, Any] = {"acp_method": method}
        if isinstance(exc, AcpError):
            data["acp_code"] = exc.code
            data["acp_message"] = exc.message
        stderr = self.supervisor.stderr_tail(10)
        if stderr:
            data["stderr"] = stderr
        return AdapterError(
            f"ACP {method} failed: {type(exc).__name__}: {exc}",
            code=ADAPTER_FAILED,
            data=data,
        )


def _dump(part: Part) -> dict[str, Any]:
    return part.model_dump(mode="json")


def _list_of_mappings(value: Any) -> list[dict[str, Any]]:
    if isinstance(value, Sequence) and not isinstance(value, (str, bytes)):
        return [dict(item) for item in value if isinstance(item, Mapping)]
    return []


def _string(value: Any) -> str | None:
    return value if isinstance(value, str) and value.strip() else None


def _stop_error(stop_reason: Any) -> str | None:
    if stop_reason in (None, "end_turn"):
        return None
    return f"ACP stopReason={stop_reason}"


__all__ = ["DEFAULT_PERMISSION_TIMEOUT", "AcpBridge"]
