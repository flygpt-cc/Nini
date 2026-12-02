"""Test doubles kept out of `conftest.py` (two test roots share the module name)."""

from __future__ import annotations

import json
from typing import Any

from nini_adapter import AdapterServer
from nini_adapter.protocol import SessionBusy, encode, request
from nini_protocol import Message, Part, Session


class FakeAgent(AdapterServer):
    """In-memory personal agent: enough behaviour to exercise every method."""

    capabilities = {"tools": True, "pty": False, "resume": True}

    def __init__(self, *, seq_path: str | None = None, **kwargs: Any) -> None:
        super().__init__(
            name="fake-agent",
            version="9.9.9",
            seq_path=seq_path,
            workspace="/tmp/workspace",
            **kwargs,
        )
        self.sessions: dict[str, Session] = {}
        self.messages: dict[str, list[Message]] = {}
        self.prompts: list[tuple[str, str]] = []
        self.requests: dict[str, str] = {}
        self.decisions: dict[str, dict[str, Any]] = {}
        self.busy: set[str] = set()
        self.fail_with: Exception | None = None

    async def list_sessions(self, limit: int = 50) -> list[Session]:
        if self.fail_with is not None:
            raise self.fail_with
        return list(self.sessions.values())[:limit]

    async def create_session(
        self,
        *,
        title: str | None = None,
        cwd: str | None = None,
        model: str | None = None,
    ) -> Session:
        session = Session(id=self.new_id("ses"), title=title or "New session", cwd=cwd, model=model)
        self.sessions[session.id] = session
        self.messages[session.id] = []
        return session

    async def get_session(self, session_id: str) -> Session:
        session = self.sessions.get(session_id)
        if session is None:
            raise self.not_found(session_id)
        return session

    async def delete_session(self, session_id: str) -> None:
        await self.get_session(session_id)
        self.sessions.pop(session_id)
        self.messages.pop(session_id, None)

    async def list_messages(
        self,
        session_id: str,
        *,
        limit: int = 200,
        before: str | int | None = None,
    ) -> list[Message]:
        await self.get_session(session_id)
        return self.messages[session_id][-limit:]

    async def prompt(
        self,
        session_id: str,
        text: str,
        *,
        client_request_id: str | None = None,
        attachments: list[Any] | None = None,
    ) -> str:
        await self.get_session(session_id)
        if session_id in self.busy:
            raise SessionBusy(f"session {session_id} is busy")
        self.prompts.append((session_id, text))
        message = Message(id=self.new_id("msg"), session=session_id, role="user")
        message.parts = [
            Part(id=self.new_id("prt"), message_id=message.id, type="text", text=text)
        ]
        self.messages[session_id].append(message)
        await self.emit(
            "message.created",
            session_id,
            {"message": message.model_dump(mode="json", exclude={"parts"})},
        )
        self.requests["perm_1"] = session_id
        await self.emit(
            "permission.requested",
            session_id,
            {
                "request": {
                    "id": "perm_1",
                    "session": session_id,
                    "message_id": message.id,
                    "tool": "remember",
                    "title": "write memory",
                }
            },
        )
        return message.id

    async def abort(self, session_id: str) -> bool:
        await self.get_session(session_id)
        return session_id in self.busy

    async def resolve_permission(
        self,
        request_id: str,
        decision: str,
        *,
        scope: str = "once",
        tool: str | None = None,
        by: str | None = None,
    ) -> dict[str, Any]:
        if request_id not in self.requests:
            raise KeyError(f"unknown permission request {request_id}")
        stored = {"decision": decision, "by": by or "cli", "scope": scope, "tool": tool}
        self.decisions[request_id] = stored
        return {"ok": True, **stored}


class Harness:
    """Drive a server without a transport: encode in, collect frames out."""

    def __init__(self, agent: AdapterServer) -> None:
        self.agent = agent
        self.sent: list[dict[str, Any]] = []
        agent._attach(self._send)

    async def _send(self, text: str) -> None:
        self.sent.append(json.loads(text))

    async def call(
        self, method: str, params: dict[str, Any] | None = None, id_: int = 1
    ) -> dict[str, Any]:
        self.sent.clear()
        await self.agent._on_line(encode(request(id_, method, params or {})))
        return next(frame for frame in self.sent if frame.get("id") == id_)

    async def result(self, method: str, params: dict[str, Any] | None = None) -> Any:
        frame = await self.call(method, params)
        assert "error" not in frame, frame
        return frame["result"]

    async def error(self, method: str, params: dict[str, Any] | None = None) -> dict[str, Any]:
        frame = await self.call(method, params)
        assert "error" in frame, frame
        return frame["error"]

    def events(self) -> list[dict[str, Any]]:
        return [frame["params"] for frame in self.sent if frame.get("method") == "event"]


__all__ = ["FakeAgent", "Harness"]
