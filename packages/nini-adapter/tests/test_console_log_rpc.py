"""T1375 — the optional ``console.log`` adapter capability.

The `/consolelog` window now works for an adapter that keeps a model-call
record (opencode's sqlite mirror). The seam is an optional RPC:

* a stock adapter keeps ``console.log`` off its handshake and answers the RPC
  with ``-32601`` (so the service still answers ``501 console_log_unsupported``);
* an adapter that overrides ``AdapterServer.console_log_page`` declares the bit
  and answers one page of records;
* ``RemoteRuntime`` exposes ``console_log_page`` only when the handshake
  declared the bit, and refuses forced calls with the typed 501;
* ``AgentRouter`` recognises a connected agent that declared the bit or exposes
  the hook, and routes the page to the owning agent.
"""

from __future__ import annotations

from typing import Any

import pytest
from helpers import FakeAgent, Harness
from nini_adapter import ADAPTER_PROTOCOL, protocol
from nini_adapter.config import AgentSpec
from nini_adapter.errors import ConsoleLogUnsupported
from nini_adapter.registry import AgentRegistry
from nini_adapter.remote import RemoteRuntime
from nini_adapter.router import AgentRouter, SessionBindings

pytestmark = pytest.mark.asyncio


def _page() -> dict[str, Any]:
    return {
        "items": [
            {
                "id": "msg_a",
                "at": "2026-12-08T10:00:03.412Z",
                "started_at": "2026-12-08T10:00:03.412Z",
                "finished_at": "2026-12-08T10:00:04.000Z",
                "turn": "msg_u",
                "model": "deepseek-mainland/deepseek-flash",
                "status": "done",
                "source": "db",
                "request": {"messages": 0, "chars": 0, "tools": 0, "roles": {}},
                "prefix": {
                    "system_hash": "",
                    "tools_hash": "",
                    "message_ids": [],
                    "message_hashes": [],
                    "common_prefix": None,
                    "diverged_at": None,
                    "reason": "none",
                },
                "response": {"text_chars": 5, "tool_calls": 1},
                "usage": {"input": 410, "output": 20, "cached": 300, "reasoning": 5},
                "cache_hit_rate": 300 / 410,
                "duration_ms": 588,
            }
        ],
        "has_more": False,
        "next_before": None,
        "source": "db",
    }


class _ConsoleAgent(FakeAgent):
    def __init__(self) -> None:
        super().__init__()
        self.console_calls: list[dict[str, Any]] = []

    async def console_log_page(
        self, session_id: str, *, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        self.console_calls.append({"session": session_id, "limit": limit, "before": before})
        return _page()


async def test_stock_adapter_keeps_console_log_off() -> None:
    harness = Harness(FakeAgent())
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert "console.log" not in info["capabilities"]
    error = await harness.error("console.log", {"session": "ses_1"})
    assert error["code"] == -32601
    # The frozen contract stays at nine; the extension is optional-only.
    assert len(protocol.METHODS) == 9
    assert "console.log" in protocol.OPTIONAL_METHODS


async def test_console_log_rpc_declares_and_returns_one_page() -> None:
    agent = _ConsoleAgent()
    harness = Harness(agent)
    info = await harness.result("initialize", {"protocol": ADAPTER_PROTOCOL})
    assert info["capabilities"]["console.log"] is True

    page = await harness.result(
        "console.log", {"session": "ses_1", "limit": 2, "before": "msg_old"}
    )
    assert agent.console_calls == [{"session": "ses_1", "limit": 2, "before": "msg_old"}]
    assert page["source"] == "db"
    assert [item["id"] for item in page["items"]] == ["msg_a"]
    assert page["has_more"] is False and page["next_before"] is None

    # Defaults: limit 50, before None.
    await harness.result("console.log", {"session": "ses_1"})
    assert agent.console_calls[-1] == {"session": "ses_1", "limit": 50, "before": None}


@pytest.mark.parametrize(
    "params",
    [
        {},
        {"session": ""},
        {"session": "ses_1", "limit": 0},
        {"session": "ses_1", "limit": "50"},
        {"session": "ses_1", "before": 7},
    ],
)
async def test_console_log_rpc_rejects_bad_params(params: dict[str, Any]) -> None:
    harness = Harness(_ConsoleAgent())
    error = await harness.error("console.log", params)
    assert error["code"] == -32602


def _runtime(
    capabilities: dict[str, Any] | None = None,
) -> tuple[RemoteRuntime, list[tuple[str, Any]]]:
    spec = AgentSpec(command=["unused"], id="fake", restart=False)
    runtime = RemoteRuntime(spec, capabilities=capabilities or {})
    calls: list[tuple[str, Any]] = []

    async def fake_rpc(method: str, params: dict | None = None) -> Any:
        calls.append((method, dict(params or {})))
        if method == "console.log":
            return _page()
        raise AssertionError(f"unexpected RPC {method}")

    runtime._rpc = fake_rpc  # type: ignore[method-assign]
    return runtime, calls


async def test_remote_runtime_console_log_page_forwards_and_hides() -> None:
    hidden, _ = _runtime({})
    assert getattr(hidden, "console_log_page", None) is None
    with pytest.raises(ConsoleLogUnsupported) as failure:
        await hidden._console_log_page("ses_1")  # noqa: SLF001 - typed refusal
    assert getattr(failure.value, "http_status", None) == 501
    assert failure.value.code == "console_log_unsupported"

    shown, calls = _runtime({"console.log": True})
    assert callable(shown.console_log_page)
    page = await shown.console_log_page("ses_1", limit=2, before="msg_old")
    assert calls == [("console.log", {"session": "ses_1", "limit": 2, "before": "msg_old"})]
    assert page["source"] == "db" and page["items"][0]["id"] == "msg_a"

    await shown.console_log_page("ses_1")
    assert calls[-1] == ("console.log", {"session": "ses_1", "limit": 50})


class _ConsoleRouterAgent:
    """Minimal agent whose only `/consolelog` hook is the paged one."""

    agent_id = "opencode"
    connected = True
    pid = None
    runtime_error = None
    capabilities: dict = {"console.log": True}

    def __init__(self) -> None:
        from nini_protocol import Session

        self.rows = {"ses_oc": Session(id="ses_oc", title="t")}
        self.pages: list[tuple[str, int, str | None]] = []

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def subscribe(self):
        return
        yield  # pragma: no cover - async generator that never emits

    async def list_sessions(self, limit: int = 50):
        return list(self.rows.values())[:limit]

    async def get_session(self, session_id: str):
        return self.rows[session_id]

    async def console_log_page(
        self, session_id: str, *, limit: int = 50, before: str | None = None
    ) -> dict[str, Any]:
        self.pages.append((session_id, limit, before))
        return _page()


async def test_router_recognises_and_routes_console_log_page() -> None:
    spec = AgentSpec(id="opencode", name="OpenCode", default=True, command=["unused"])
    agent = _ConsoleRouterAgent()
    router = AgentRouter(
        AgentRegistry([spec], factory=lambda _spec: agent), bindings=SessionBindings()
    )
    try:
        await router.start()
        router.bindings.set("ses_oc", "opencode")
        assert router.console_log_supported() is True

        page = await router.console_log_page("ses_oc", limit=3, before="msg_x")
        assert agent.pages == [("ses_oc", 3, "msg_x")]
        assert page["items"][0]["id"] == "msg_a"
    finally:
        await router.stop()


async def test_router_declared_bit_counts_without_a_visible_hook() -> None:
    class _DeclaredOnly:
        agent_id = "oc"
        connected = True
        pid = None
        runtime_error = None
        capabilities = {"console.log": True}

        async def start(self) -> None:
            return None

        async def stop(self) -> None:
            return None

        async def subscribe(self):
            return
            yield  # pragma: no cover

    spec = AgentSpec(id="oc", name="OpenCode", default=True, command=["unused"])
    router = AgentRouter(
        AgentRegistry([spec], factory=lambda _spec: _DeclaredOnly()),
        bindings=SessionBindings(),
    )
    try:
        await router.start()
        assert router.console_log_supported() is True
    finally:
        await router.stop()
