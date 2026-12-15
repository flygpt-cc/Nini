"""T1155 — the same turn-author contract holds on both adapter paths (T1145/T1224).

ACP and opencode's HTTP adapter are two implementations of the same §25 surface.
A prompt's `author` must travel from `prompt()` to the ask the adapter emits the
same way on both; otherwise "guest approval" would depend on which of the two
"opencode integrations" a host happened to configure. The assertions below are
deliberately one parametrized test over both adapters, not two copies.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from acp_helpers import running_bridge
from nini_acp_bridge.live import Service
from nini_acp_bridge.opencode_http import OpenCodeHttpAdapter

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}
HOST = {"kind": "host"}


class _HttpStub:
    """The HTTP adapter with its transport and event sink recorded in memory."""

    def __init__(self) -> None:
        self.adapter = OpenCodeHttpAdapter(Service("http://x", "p"))
        self.events: list[tuple[str, str | None, Any]] = []
        self._seq = 0

    async def request(self, _method: str, path: str, _body: Any = None) -> Any:
        if path.endswith("/prompt"):
            self._seq += 1
            return {"data": {"id": f"msg_{self._seq}"}}
        return {"ok": True}

    async def emit(self, type_: str, session: str | None = None, data: Any = None) -> int:
        self.events.append((type_, session, data))
        return len(self.events)


async def _flow_acp(
    tmp_path: Path,
    fake: Any,
    author: dict[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    command, _log = fake("permission")
    async with running_bridge(tmp_path, command) as (_bridge, harness):
        session = await harness.result("sessions.create", {"cwd": str(tmp_path)})
        start = len(harness.sent)
        params: dict[str, Any] = {"session": session["id"], "text": "run ls"}
        if author is not None:
            params["author"] = author
        await harness.result("prompt", params)
        events = await harness.wait_type("permission.requested", start=start)
        created = next(
            event["data"]["message"]
            for event in events
            if event["type"] == "message.created" and event["data"]["message"]["role"] == "user"
        )
        request = next(
            event["data"]["request"] for event in events if event["type"] == "permission.requested"
        )
        await harness.result(
            "permissions.resolve", {"request_id": request["id"], "decision": "deny", "by": "cli"}
        )
        await harness.wait_type("turn.finished", start=start)
        return request, created


async def _flow_http(
    monkeypatch: Any,
    author: dict[str, Any] | None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    import nini_acp_bridge.opencode_http as module

    monkeypatch.setattr(module, "latest_user_message", lambda *_a, **_k: None)
    stub = _HttpStub()
    stub.adapter._request = stub.request  # type: ignore[method-assign]
    stub.adapter.emit = stub.emit  # type: ignore[method-assign]
    await stub.adapter.prompt("ses_1", "run ls", author=author)
    await stub.adapter._permission(
        "ses_1",
        {
            "id": "perm_1",
            "sessionID": "ses_1",
            "permission": "bash",
            "patterns": ["ls"],
            "messageID": "msg_1",
            "title": "Run ls?",
        },
    )
    created = next(
        data["message"]
        for kind, _, data in stub.events
        if kind == "message.created" and data["message"]["role"] == "user"
    )
    request = next(
        data["request"] for kind, _, data in stub.events if kind == "permission.requested"
    )
    return request, created


@pytest.mark.asyncio
@pytest.mark.parametrize("adapter", ["acp", "opencode-http"])
@pytest.mark.parametrize(
    ("author", "expected"),
    [(GUEST, GUEST), (HOST, HOST), (None, None)],
    ids=["guest", "host", "old-daemon"],
)
async def test_the_same_author_contract_holds_on_both_adapters(
    tmp_path: Path,
    fake: Any,
    monkeypatch: Any,
    adapter: str,
    author: dict[str, Any] | None,
    expected: dict[str, Any] | None,
) -> None:
    if adapter == "acp":
        request, created = await _flow_acp(tmp_path, fake, author)
    else:
        request, created = await _flow_http(monkeypatch, author)

    if expected is None:
        # Nobody attributed the turn: the ask omits the key (T1109 fallback) and
        # the user message says `unknown` — never a guessed host.
        assert "author" not in request, request
        assert created["author"] == {"kind": "unknown"}, created
    else:
        assert request["author"] == expected, request
        assert created["author"] == expected, created
        # One turn, one value: the user message and the ask agree field for field.
        assert created["author"] == request["author"]
