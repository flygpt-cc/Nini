"""T1109 — an adapter's ask can name its initiator, or say it cannot.

T1028 answered "who opened the turn ending in this ask?" from core's own ledger
(``permissions.author``). An adapter's ledger is the **agent's** — the row is
created in its process, and the daemon never saw it — so the service's
feature-detect found no reader and kept the pre-T1028 answer: any visitor the
host had granted ``permissions.approve`` could sign off the ask itself.

The fix has two halves, and this file pins the adapter half at its own boundary:

* the announcement is remembered (``RemoteRuntime._asks`` /
  ``AgentRouter._perm_rows``), so the daemon can still name the *tool* and read
  the initiator the agent echoed (``PermissionRequest.author``, §25);
* ``permission_row`` reports ``attributed`` — "the agent positively named the
  initiator". ``False`` is the pre-T1109 adapter: the service then treats the ask
  as host-only instead of falling back to "nobody recorded who asked".

``{"kind": "unknown"}`` is deliberately **not** an attribution: it says the agent
could not tell, which is exactly the case a visitor must not settle.
"""

from __future__ import annotations

import asyncio
import sys
import time
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}
HOST = {"kind": "host"}

#: An agent that answers a prompt with one ``permission.requested`` and settles
#: nothing: the row exists until ``permissions.resolve`` arrives, which is what
#: the index under test is about.
HANDLER = r"""
import asyncio
import sys

from nini_adapter import AdapterServer
from nini_protocol import Session

MODE = sys.argv[1]


class Ask(AdapterServer):
    def __init__(self):
        super().__init__(name="asker", version="1.0.0")
        self.sessions = {}

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.sessions.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id="ses_ask", title=title or "ask")
        self.sessions[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.sessions[session_id]

    async def delete_session(self, session_id):
        self.sessions.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return {"items": [], "has_more": False, "oldest_seq": None}

    async def prompt(
        self, session_id, text, *, client_request_id=None, attachments=None, author=None
    ):
        request = {
            "id": "perm_ask_1",
            "session": session_id,
            "message_id": "msg_ask_1",
            "tool": "write",
            "title": "write a file",
            "payload": {},
            "created_at": "2026-01-01T00:00:00.000Z",
        }
        if MODE == "echo" and author is not None:
            request["author"] = author
        elif MODE in {"host", "guest", "unknown"}:
            request["author"] = {"kind": MODE}
        await self.emit("permission.requested", session_id, {"request": request})
        return {"message_id": "msg_ask_1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        await self.emit(
            "permission.resolved",
            None,
            {"request_id": request_id, "decision": decision, "by": by or "cli"},
        )
        return {"request_id": request_id, "decision": decision}


asyncio.run(Ask().run_stdio())
"""

REQUEST_ID = "perm_ask_1"


def _spec(mode: str, *, default: bool = False) -> AgentSpec:
    return AgentSpec(
        command=[sys.executable, "-c", HANDLER, mode],
        id=f"asker-{mode}",
        name=f"ASKER-{mode.upper()}",
        default=default,
        restart=False,
    )


def _router(*specs: AgentSpec) -> AgentRouter:
    registry = AgentRegistry(list(specs))
    return AgentRouter(registry, bindings=SessionBindings())


async def _row(reader: Any, timeout: float = 20.0) -> dict[str, Any] | None:
    """Poll the attribution read until a row appears (the event is async)."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        row = await reader(REQUEST_ID)
        if row is not None:
            return dict(row)
        await asyncio.sleep(0.02)
    raise AssertionError("the adapter's announcement never reached the daemon")


async def _gone(reader: Any, timeout: float = 20.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await reader(REQUEST_ID) is None:
            return
        await asyncio.sleep(0.02)
    raise AssertionError("a settled ask stayed in the index")


@pytest.mark.asyncio
async def test_an_echoed_identity_is_an_attribution() -> None:
    """Design A: the agent echoes what the daemon handed it on `prompt`."""
    router = _router(_spec("echo", default=True))
    try:
        await router.registry.acquire("asker-echo")
        session = await router.create_session()
        await router.prompt(session.id, "写个文件", author=GUEST)

        row = await _row(router.permission_row)
        assert row["tool"] == "write", row
        assert row["attributed"] is True, row
        assert row["author"] == GUEST, row
        assert row["session"] == session.id, row
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_no_author_is_not_an_attribution() -> None:
    """The pre-T1109 adapter: the tool survives, the initiator does not."""
    router = _router(_spec("none", default=True))
    try:
        await router.registry.acquire("asker-none")
        session = await router.create_session()
        await router.prompt(session.id, "写个文件", author=GUEST)

        row = await _row(router.permission_row)
        assert row["tool"] == "write", row
        assert row["attributed"] is False, row
        assert row["author"] is None, row
    finally:
        await router.stop()


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["unknown", "host"])
async def test_only_a_named_kind_counts(kind: str) -> None:
    """`unknown` is an honest "cannot say", `host` is the owner — not the same."""
    router = _router(_spec(kind, default=True))
    try:
        await router.registry.acquire(f"asker-{kind}")
        session = await router.create_session()
        await router.prompt(session.id, "写个文件", author=GUEST)

        row = await _row(router.permission_row)
        assert row["attributed"] is (kind == "host"), row
        assert (row["author"] or {}).get("kind") == kind, row
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_a_settled_ask_leaves_the_index() -> None:
    """A resolved row is dropped by name: the index is pending asks only."""
    router = _router(_spec("echo", default=True))
    try:
        runtime = await router.registry.acquire("asker-echo")
        assert isinstance(runtime, RemoteRuntime)
        session = await router.create_session()
        await router.prompt(session.id, "写个文件", author=GUEST)
        await _row(router.permission_row)

        await router.resolve_permission(REQUEST_ID, "allow", by="cli")
        await _gone(router.permission_row)
        # …and the runtime's own read agrees with the router's.
        assert await runtime.permission_row(REQUEST_ID) is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_an_unknown_id_has_no_row() -> None:
    """Nothing is invented for an id nobody announced."""
    router = _router(_spec("echo", default=True))
    try:
        runtime = await router.registry.acquire("asker-echo")
        assert await runtime.permission_row("perm_nope") is None
        assert await router.permission_row("perm_nope") is None
    finally:
        await router.stop()
