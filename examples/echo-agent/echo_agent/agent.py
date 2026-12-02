"""A ~200-line fake Personal Agent that speaks the Nini adapter protocol.

It is deliberately small but not a toy: it owns memory (``MEMORY.md``), keeps two
seeded sessions, streams its answer, performs one tool call that needs approval,
and honours abort. Everything the daemon sees goes through
:class:`nini_adapter.server.AdapterServer`, so this file is also the template for
a real agent (``docs/ADAPTER.md`` has the 50-line version).

Run it with ``python -m echo_agent --nini-adapter`` (stdio) or
``python -m echo_agent --nini-adapter --ws ws://127.0.0.1:7788/adapter``.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

from nini_adapter import AdapterError, AdapterServer
from nini_adapter.protocol import to_wire
from nini_protocol import Message, Part, Session, SessionStatus

NEW_MEMORY_LINE = "- (new) the user asked the echo agent to remember something"
DEFAULT_PERMISSION_TIMEOUT = 120.0


def _iso(moment: datetime) -> str:
    return moment.astimezone(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _now() -> datetime:
    return datetime.now(UTC)


class EchoAgent(AdapterServer):
    """Memory + two sessions + streaming reply + one approval-gated tool call."""

    capabilities = {"tools": True, "pty": False, "resume": True}

    def __init__(
        self,
        *,
        state_dir: str | Path | None = None,
        name: str = "echo-agent",
        version: str = "0.1.0",
    ) -> None:
        default_home = os.environ.get("ECHO_AGENT_HOME") or "~/.nini/echo-agent"
        self.state_dir = Path(state_dir or default_home)
        self.state_dir = self.state_dir.expanduser()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.memory_path = self.state_dir / "MEMORY.md"
        if not self.memory_path.exists():
            self.memory_path.write_text(_SEED_MEMORY, encoding="utf-8")
        super().__init__(
            name=name,
            version=version,
            seq_path=str(self.state_dir / "seq.json"),
            workspace=str(self.state_dir),
        )
        self.permission_timeout = float(
            os.environ.get("ECHO_PERMISSION_TIMEOUT") or DEFAULT_PERMISSION_TIMEOUT
        )
        self._sessions: dict[str, Session] = {}
        self._messages: dict[str, list[Message]] = {}
        self._tasks: dict[str, asyncio.Task[None]] = {}
        self._permissions: dict[str, tuple[asyncio.Future[str], str]] = {}
        self._resolved: dict[str, dict[str, Any]] = {}
        self._prompt_keys: dict[tuple[str, str], str] = {}
        self._seed()

    # ------------------------------------------------------------------ memory
    def memory_lines(self) -> list[str]:
        try:
            text = self.memory_path.read_text(encoding="utf-8")
        except OSError:
            return []
        return [line.strip() for line in text.splitlines() if line.strip().startswith("-")]

    def _remember(self, line: str) -> None:
        with self.memory_path.open("a", encoding="utf-8") as handle:
            handle.write(line.rstrip("\n") + "\n")

    def _seed(self) -> None:
        now = _now()
        for index, title in enumerate(("Morning notes", "Ship checklist")):
            session = Session(
                id=f"ses_echo_{index}",
                title=title,
                cwd=self.state_dir.as_posix(),
                model="echo-1",
                created_at=now - timedelta(hours=2 - index),
                updated_at=now - timedelta(minutes=30 - index * 10),
            )
            self._sessions[session.id] = session
            self._messages[session.id] = []

    # ---------------------------------------------------------------- sessions
    async def list_sessions(self, limit: int = 50) -> list[Session]:
        ordered = sorted(self._sessions.values(), key=lambda item: item.updated_at, reverse=True)
        return ordered[: max(1, limit)]

    async def create_session(
        self,
        *,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session:
        session = Session(
            id=self.new_id("ses"),
            title=title or "New session",
            cwd=cwd or str(self.state_dir),
            model=model or "echo-1",
        )
        self._sessions[session.id] = session
        self._messages[session.id] = []
        await self.emit("session.created", session.id, {"session": to_wire(session)})
        return session

    async def get_session(self, session_id: str) -> Session:
        session = self._sessions.get(session_id)
        if session is None:
            raise self.not_found(session_id)
        return session

    async def delete_session(self, session_id: str) -> None:
        await self.get_session(session_id)
        task = self._tasks.pop(session_id, None)
        if task is not None:
            task.cancel()
        self._sessions.pop(session_id)
        self._messages.pop(session_id, None)
        await self.emit("session.deleted", session_id, {"session_id": session_id})

    async def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 200,
        before: str | int | None = None,
    ) -> dict[str, Any]:
        await self.get_session(session_id)
        items = self._messages[session_id]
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
        return {"items": page, "has_more": start > 0, "oldest_seq": start + 1 if page else None}

    # ------------------------------------------------------------------ prompt
    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
    ) -> str:
        session = await self.get_session(session_id)
        key = (session_id, client_request_id or "")
        if client_request_id and key in self._prompt_keys:
            return self._prompt_keys[key]  # idempotent retry (§3 prompt.idempotency)
        if session.status == "running":
            from nini_adapter.protocol import SessionBusy

            raise SessionBusy(f"session {session_id} already has a turn running")

        message = Message(id=self.new_id("msg"), session=session_id, role="user")
        message.parts = [
            Part(id=self.new_id("prt"), message_id=message.id, type="text", text=text)
        ]
        for item in attachments or []:
            message.parts.append(
                Part(
                    id=self.new_id("prt"),
                    message_id=message.id,
                    type="file",
                    state=dict(item) if isinstance(item, dict) else {"value": item},
                )
            )
        self._messages[session_id].append(message)
        if client_request_id:
            self._prompt_keys[key] = message.id

        emitted = message.model_dump(mode="json", exclude={"parts"})
        await self.emit("message.created", session_id, {"message": emitted})
        for part in message.parts:
            await self.emit(
                "part.updated", session_id, {"message_id": message.id, "part": to_wire(part)}
            )
        await self._set_status(session, "running")
        self._tasks[session_id] = asyncio.create_task(self._turn(session_id, text))
        return message.id

    async def _turn(self, session_id: str, text: str) -> None:
        assistant = Message(id=self.new_id("msg"), session=session_id, role="assistant")
        reply = self._compose_reply(text)
        part = Part(id=self.new_id("prt"), message_id=assistant.id, type="text", text="")
        assistant.parts = [part]
        self._messages[session_id].append(assistant)
        try:
            await self.emit(
                "message.created",
                session_id,
                {"message": assistant.model_dump(mode="json", exclude={"parts"})},
            )
            await self.emit(
                "part.updated", session_id, {"message_id": assistant.id, "part": to_wire(part)}
            )
            for chunk in _chunks(reply):
                part.text = (part.text or "") + chunk
                await self.emit(
                    "part.delta",
                    session_id,
                    {"message_id": assistant.id, "part_id": part.id, "delta": chunk},
                )
                await asyncio.sleep(0.02)
            await self.emit(
                "part.updated", session_id, {"message_id": assistant.id, "part": to_wire(part)}
            )
            await self._tool_round(session_id, assistant)
            await self.emit(
                "message.completed",
                session_id,
                {
                    "message_id": assistant.id,
                    "usage": {"input_tokens": _tokens(text), "output_tokens": _tokens(reply)},
                },
            )
        except asyncio.CancelledError:
            await self.emit(
                "message.completed",
                session_id,
                {"message_id": assistant.id, "aborted": True},
            )
            raise
        finally:
            if self._tasks.get(session_id) is asyncio.current_task():
                self._tasks.pop(session_id, None)
            session = self._sessions.get(session_id)
            if session is not None:
                await self._set_status(session, "idle")

    def _compose_reply(self, text: str) -> str:
        memory = self.memory_lines()
        known = memory[0][2:].strip() if memory else "nothing yet"
        return f"echo: {text}. From memory: {known}."

    # -------------------------------------------------------------------- tool
    async def _tool_round(self, session_id: str, assistant: Message) -> None:
        """One simulated tool call that always asks the user before writing memory."""
        tool_part = Part(
            id=self.new_id("prt"),
            message_id=assistant.id,
            type="tool",
            tool="remember",
            state={"status": "pending", "input": {"line": NEW_MEMORY_LINE}},
        )
        assistant.parts.append(tool_part)
        await self.emit(
            "part.updated", session_id, {"message_id": assistant.id, "part": to_wire(tool_part)}
        )
        await self.emit(
            "tool.call",
            session_id,
            {
                "message_id": assistant.id,
                "part_id": tool_part.id,
                "tool": "remember",
                "input": {"line": NEW_MEMORY_LINE},
            },
        )
        request = {
            "id": self.new_id("perm"),
            "session": session_id,
            "message_id": assistant.id,
            "tool": "remember",
            "title": "echo-agent wants to append one line to MEMORY.md",
            "payload": {"path": "MEMORY.md", "line": NEW_MEMORY_LINE},
            "created_at": _iso(_now()),
            "scope_options": ["once", "turn", "session"],
        }
        future: asyncio.Future[str] = asyncio.get_running_loop().create_future()
        self._permissions[request["id"]] = (future, session_id)
        await self.emit("permission.requested", session_id, {"request": request})
        try:
            decision = await asyncio.wait_for(future, timeout=self.permission_timeout)
        except TimeoutError:
            decision = "deny"
            await self.emit(
                "permission.resolved",
                session_id,
                {
                    "request_id": request["id"],
                    "decision": "deny",
                    "by": "system",
                    "reason": "timeout",
                },
            )
        finally:
            self._permissions.pop(request["id"], None)

        started = _now()
        if decision == "allow":
            self._remember(NEW_MEMORY_LINE)
            tool_part.state = {"status": "completed", "output": "MEMORY.md updated"}
            status, output = "completed", "MEMORY.md updated"
        else:
            tool_part.state = {"status": "denied", "output": "not allowed"}
            status, output = "denied", "not allowed"
        await self.emit(
            "tool.result",
            session_id,
            {
                "message_id": assistant.id,
                "part_id": tool_part.id,
                "status": status,
                "output": output,
                "duration_ms": int((_now() - started).total_seconds() * 1000),
            },
        )
        await self.emit(
            "part.updated", session_id, {"message_id": assistant.id, "part": to_wire(tool_part)}
        )

    # ------------------------------------------------------------------ abort
    async def abort(self, session_id: str) -> bool:
        await self.get_session(session_id)
        task = self._tasks.pop(session_id, None)
        if task is None:
            return False
        task.cancel()
        if task is not asyncio.current_task():
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await task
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
    ) -> dict[str, Any]:
        stored = self._resolved.get(request_id)
        if stored is not None:
            return {"ok": True, **stored}  # duplicate: report the effective decision
        pending = self._permissions.get(request_id)
        if pending is None:
            raise KeyError(f"unknown permission request {request_id}")
        future, session_id = pending
        payload = {
            "request_id": request_id,
            "decision": decision,
            "by": by or "cli",
            "scope": scope,
            "tool": tool,
        }
        self._resolved[request_id] = payload
        if not future.done():
            future.set_result(decision)
        await self.emit("permission.resolved", session_id, payload)
        return {"ok": True, **payload}

    # ----------------------------------------------------------------- extras
    async def _set_status(self, session: Session, status: str) -> None:
        session.status = SessionStatus(status)
        session.updated_at = _now()
        await self.emit("session.updated", session.id, {"session": to_wire(session)})


def _chunks(text: str, size: int = 6) -> list[str]:
    return [text[index : index + size] for index in range(0, len(text), size)] or [""]


def _tokens(text: str) -> int:
    return max(1, len(text) // 4)


_SEED_MEMORY = """# Echo agent memory

- The user prefers short answers with one concrete next step.
- The Nini project talks to agents through a JSON-RPC adapter (§25).
"""


__all__ = ["EchoAgent", "AdapterError"]
