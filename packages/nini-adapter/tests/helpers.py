"""Test doubles kept out of `conftest.py` (two test roots share the module name)."""

from __future__ import annotations

import json
from datetime import UTC, datetime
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
        message.parts = [Part(id=self.new_id("prt"), message_id=message.id, type="text", text=text)]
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


class SubagentAgent(FakeAgent):
    """FakeAgent + contract §32/§33: summaries, the `pinned` block and pinning.

    Kept separate from :class:`FakeAgent` on purpose: the stock double must keep
    advertising exactly ``tools/pty/resume`` so the handshake test stays honest.
    """

    def __init__(self, *, seq_path: str | None = None, **kwargs: Any) -> None:
        super().__init__(seq_path=seq_path, **kwargs)
        self.summaries: dict[str, dict[str, Any]] = {}
        self.pinned: list[str] = []
        #: One entry per `subagent_summaries` call — proves the batch contract.
        self.summary_calls: list[list[str]] = []
        self.list_calls: list[tuple[int, bool, str | None]] = []
        self.pinned_calls: list[int] = []

    def add(
        self,
        session_id: str,
        *,
        parent_id: str | None = None,
        label: str | None = None,
        title: str = "New session",
        status: str = "idle",
    ) -> Session:
        session = Session(
            id=session_id,
            title=title,
            status=status,
            parent_id=parent_id,
            kind="subagent" if parent_id else "root",
            label=label,
        )
        self.sessions[session.id] = session
        self.messages.setdefault(session.id, [])
        return session

    def summarize(
        self, parent_id: str, child_ids: list[str], *, descendants: int | None = None
    ) -> dict[str, Any]:
        """Register the aggregate `subagent_summaries` will answer for a parent."""
        children = []
        for child in child_ids:
            row = self.sessions[child]
            children.append(
                {
                    "id": child,
                    "label": row.label,
                    "status": row.status,
                    "started_at": "2026-12-03T05:00:00.000Z",
                    "finished_at": None,
                    "tool_calls": 0,
                    "tokens": 0,
                    "cost": None,
                }
            )
        summary = {
            "total": len(child_ids),
            "running": sum(1 for child in child_ids if self.sessions[child].status == "running"),
            "descendants": len(child_ids) if descendants is None else descendants,
            "children": children,
        }
        self.summaries[parent_id] = summary
        return summary

    async def list_sessions(
        self,
        limit: int = 50,
        *,
        include_all: bool = False,
        parent_id: str | None = None,
    ) -> list[Session]:
        self.list_calls.append((limit, include_all, parent_id))
        rows = list(self.sessions.values())
        if parent_id is not None:
            rows = [row for row in rows if row.parent_id == parent_id]
        elif not include_all:
            rows = [row for row in rows if not row.parent_id]
        return rows[:limit]

    async def subagent_summaries(self, parent_ids: list[str]) -> dict[str, dict[str, Any]]:
        self.summary_calls.append(list(parent_ids))
        return {pid: self.summaries[pid] for pid in parent_ids if pid in self.summaries}

    async def list_pinned_sessions(self, limit: int = 50) -> list[Session]:
        self.pinned_calls.append(limit)
        rows = [self.sessions[sid] for sid in self.pinned if sid in self.sessions]
        return rows[:limit]

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> Session:
        session = await self.get_session(session_id)
        if pinned and session_id not in self.pinned:
            self.pinned.insert(0, session_id)
        elif not pinned and session_id in self.pinned:
            self.pinned.remove(session_id)
        session.pinned_at = datetime(2026, 12, 3, 5, 0, 0, tzinfo=UTC) if pinned else None
        return session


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


__all__ = ["FakeAgent", "Harness", "SubagentAgent"]
