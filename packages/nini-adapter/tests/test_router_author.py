"""T847 — the speaker's identity crosses the router→adapter hop, or says so.

`AgentRouter.prompt` sits between the service and an adapter process, so naming
`author` on the router is only half the fix: the value still has to survive
`RemoteRuntime.prompt` → the `prompt` RPC → `AdapterServer._rpc_prompt` → the
agent's own ``prompt``. Each of those hops decides by **signature**, which is why
the failure mode was silent before T847.

Pinned here:

* an `AdapterServer` whose ``prompt`` names ``author`` declares
  ``prompt.author`` in its handshake (the bit is what makes the daemon send it),
  and the identity arrives intact through the router;
* an agent that never heard of the kwarg still answers (200/`message_id`), and
  the drop is a warning **in the daemon's log** naming the adapter — not a
  value thrown away at a hop the operator cannot see.
"""

from __future__ import annotations

import json
import logging
import sys

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}

HANDLER = r"""
import asyncio, json, sys

from nini_adapter import AdapterServer
from nini_protocol import Message, Part, Session

LABEL = sys.argv[1]


class EchoBase(AdapterServer):
    def __init__(self):
        super().__init__(name=LABEL, version="1.0.0")
        self.rows = {}
        self.seen = []
        self.authors = []

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return list(self.rows.values())[:limit]

    async def create_session(self, *, title=None, cwd=None, model=None):
        row = Session(id=f"ses_{LABEL}_{len(self.rows)}", title=title or LABEL)
        self.rows[row.id] = row
        return row

    async def get_session(self, session_id):
        return self.rows[session_id]

    async def delete_session(self, session_id):
        self.rows.pop(session_id, None)

    async def list_messages(self, session_id, *, limit=200, before=None):
        return [
            Message(
                id=f"m_{LABEL}_{index}",
                session=session_id,
                role="assistant",
                parts=[
                    Part(
                        id=f"p_{LABEL}_{index}",
                        message_id=f"m_{LABEL}_{index}",
                        type="text",
                        text=text,
                    )
                ],
            )
            for index, text in enumerate(self.seen)
        ]

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {"request_id": request_id, "decision": decision}


class TakesAuthor(EchoBase):
    async def prompt(
        self, session_id, text, *, client_request_id=None, attachments=None, author=None
    ):
        self.seen.append(f"author={json.dumps(author, sort_keys=True)}")
        return {"message_id": f"m_{LABEL}_{len(self.seen)}"}


class KnowsNothing(EchoBase):
    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        self.seen.append("no-author-here")
        return {"message_id": f"m_{LABEL}_{len(self.seen)}"}


Echo = TakesAuthor if sys.argv[2] == "1" else KnowsNothing
asyncio.run(Echo().run_stdio())
"""


def _spec(label: str, takes_author: bool, *, default: bool = False) -> AgentSpec:
    return AgentSpec(
        command=[sys.executable, "-c", HANDLER, label, "1" if takes_author else "0"],
        id=label,
        name=label.upper(),
        default=default,
        restart=False,
    )


def _router(*specs: AgentSpec) -> AgentRouter:
    registry = AgentRegistry(list(specs))
    return AgentRouter(registry, bindings=SessionBindings())


@pytest.mark.asyncio
async def test_an_agent_that_declares_author_receives_the_identity() -> None:
    router = _router(_spec("taker", True, default=True))
    try:
        runtime = await router.registry.acquire("taker")
        # The handshake bit is declared from the hook's signature, which is what
        # authorises `RemoteRuntime` to put the value on the wire at all.
        assert isinstance(runtime, RemoteRuntime)
        assert runtime.capabilities.get("prompt.author") is True

        session = await router.create_session()
        await router.prompt(session.id, "hi", author=GUEST)
        messages = await router.list_messages(session.id)
        seen = [part.text for msg in messages for part in msg.parts or ()]
        assert seen == [f"author={json.dumps(GUEST, sort_keys=True)}"]
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_an_agent_without_the_kwarg_still_answers_and_logs_the_drop(
    caplog: pytest.LogCaptureFixture,
) -> None:
    router = _router(_spec("old", False, default=True))
    try:
        runtime = await router.registry.acquire("old")
        assert "prompt.author" not in runtime.capabilities

        session = await router.create_session()
        with caplog.at_level(logging.WARNING, logger="nini_adapter.remote"):
            message_id = await router.prompt(session.id, "hi", author=GUEST)
        assert isinstance(message_id, str) and message_id
        assert "prompt.author" in caplog.text
        assert session.id in caplog.text
        # And it really was not delivered.
        messages = await router.list_messages(session.id)
        assert [part.text for msg in messages for part in msg.parts or ()] == ["no-author-here"]
    finally:
        await router.stop()
