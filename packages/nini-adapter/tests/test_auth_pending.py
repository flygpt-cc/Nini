"""The router keeps an agent's pending login so `/api/agents` can show it.

A bridge emits ``adapter.auth_required`` with the URL a human must open. That
event used to be pumped into the merged stream and nowhere else, so a client
that only polls ``/api/agents`` never saw the link and "new session" just spun.
These tests pin the state machine on a stream we control (no subprocess):

* ``adapter.auth_required`` → ``auth_pending(agent_id)`` carries the URL;
* ``adapter.auth_ok`` → cleared;
* a later successful RPC → cleared as well (the older, coarser signal);
* ``registry.describe()`` renders the block for the pending agent only.
"""

from __future__ import annotations

import asyncio
import inspect
from collections.abc import AsyncIterator
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.errors import AdapterAuthRequired
from nini_adapter.registry import AgentRegistry
from nini_adapter.router import AgentRouter
from nini_protocol import Session


class StreamRuntime:
    """A runtime whose event stream the test feeds by hand."""

    connected = True
    pid = 4242
    runtime_error = None
    capabilities: dict[str, Any] = {"tools": True}

    def __init__(self, spec: AgentSpec) -> None:
        self.agent_id = spec.id
        self.name = spec.name
        self._queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        self._session = Session(id=f"ses_{spec.id}", title=spec.id, agent=spec.id)
        #: When set, `create_session` emits the login URL and then refuses —
        #: exactly what the bridge does for an unauthenticated `session/new`.
        self.fail_create = False

    async def start(self) -> None:
        return None

    async def stop(self) -> None:
        return None

    async def subscribe(self) -> AsyncIterator[dict[str, Any]]:
        while True:
            yield await self._queue.get()

    async def emit(self, event: dict[str, Any]) -> None:
        await self._queue.put(event)

    async def create_session(self, *, title=None, cwd=None, model=None) -> Session:
        if self.fail_create:
            # Emitted while the RPC is in flight, before the failure surfaces.
            await self._queue.put(dict(AUTH_EVENT))
            raise AdapterAuthRequired(
                "login still pending",
                auth_url="https://www.workbuddy.cn/login?state=abc",
                method="internal",
                available=["internal"],
            )
        return self._session

    async def get_session(self, session_id: str) -> Session:
        return self._session


def registry_for(*labels: str) -> tuple[AgentRegistry, dict[str, StreamRuntime]]:
    specs = [
        AgentSpec(id=label, name=label.upper(), command=["true"], default=index == 0)
        for index, label in enumerate(labels)
    ]
    made: dict[str, StreamRuntime] = {}

    def factory(spec: AgentSpec) -> StreamRuntime:
        made[spec.id] = StreamRuntime(spec)
        return made[spec.id]

    return AgentRegistry(specs, factory=factory), made


async def wait_until(predicate, *, timeout: float = 2.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while not predicate():
        if loop.time() > deadline:
            raise AssertionError("condition never became true")
        await asyncio.sleep(0.01)


AUTH_EVENT = {
    "type": "adapter.auth_required",
    "ts": "2026-12-07T10:00:00.000Z",
    "data": {
        "url": "https://www.workbuddy.cn/login?state=abc",
        "method": "_codebuddy.ai/authUrl",
        "auth_method": "internal",
        "provider": "external",
    },
}


@pytest.mark.asyncio
async def test_auth_required_event_becomes_pending_state() -> None:
    registry, runtimes = registry_for("alpha", "beta")
    router = AgentRouter(registry)
    try:
        await router.create_session(agent="alpha")
        await runtimes["alpha"].emit(dict(AUTH_EVENT))
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        pending = router.auth_pending("alpha")
        assert pending is not None
        assert pending["required"] is True
        assert pending["url"] == "https://www.workbuddy.cn/login?state=abc"
        # The configured ACP method id, not the notification method name.
        assert pending["method"] == "internal"
        assert pending["provider"] == "external"
        assert isinstance(pending["at"], str) and pending["at"]
        # A different agent never inherits it.
        assert router.auth_pending("beta") is None
        assert router.auth_pending(None) is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_auth_ok_event_clears_pending_state() -> None:
    registry, runtimes = registry_for("alpha")
    router = AgentRouter(registry)
    try:
        await router.create_session(agent="alpha")
        await runtimes["alpha"].emit(dict(AUTH_EVENT))
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        await runtimes["alpha"].emit(
            {"type": "adapter.auth_ok", "data": {"method": "internal", "user": "u_fake"}}
        )
        await wait_until(lambda: router.auth_pending("alpha") is None)
        assert router.auth_pending("alpha") is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_successful_rpc_clears_pending_state() -> None:
    """The coarser fallback: any regular successful RPC means the login worked."""
    registry, runtimes = registry_for("alpha")
    router = AgentRouter(registry)
    try:
        session = await router.create_session(agent="alpha")
        await runtimes["alpha"].emit(dict(AUTH_EVENT))
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        await router.get_session(session.id)
        assert router.auth_pending("alpha") is None
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_registry_describe_surfaces_pending_auth_per_row() -> None:
    registry, runtimes = registry_for("alpha", "beta")
    router = AgentRouter(registry)
    try:
        await router.create_session(agent="alpha")
        await runtimes["alpha"].emit(dict(AUTH_EVENT))
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        rows = {item["id"]: item for item in router.agents()["items"]}
        assert rows["alpha"]["auth"] == {
            "required": True,
            "url": "https://www.workbuddy.cn/login?state=abc",
            "method": "internal",
            "provider": "external",
        }
        # No pending event for beta → explicit null, never a guessed block.
        assert rows["beta"]["auth"] is None
    finally:
        await router.stop()


def test_remote_translation_keeps_the_login_url() -> None:
    """The host proxy must not flatten `auth_required` into a bare failure."""
    from nini_adapter.errors import AdapterAuthRequired, AdapterFailed
    from nini_adapter.remote import RemoteRuntime, _RemoteError

    translated = RemoteRuntime._translate(
        _RemoteError(
            -32012,
            "need a browser login",
            {
                "code": "auth_required",
                "auth_url": "https://www.workbuddy.cn/login?state=abc",
                "method": "internal",
                "available": ["internal"],
            },
        )
    )
    assert isinstance(translated, AdapterAuthRequired)
    assert translated.code == "auth_required"
    assert translated.http_status == 502
    assert translated.auth_url == "https://www.workbuddy.cn/login?state=abc"
    assert translated.method == "internal"
    assert translated.available == ["internal"]

    # Every other adapter error keeps the pre-existing translation.
    plain = RemoteRuntime._translate(_RemoteError(-32012, "boom", {"code": "adapter_failed"}))
    assert isinstance(plain, AdapterFailed) and not isinstance(plain, AdapterAuthRequired)


@pytest.mark.asyncio
async def test_failed_create_still_records_the_pending_login() -> None:
    """A refused `session/new` must still surface the URL it announced.

    The bridge emits `adapter.auth_required` while `initialize` is in flight and
    then fails `session/new`. If the pump is only started *after* the RPC, the
    failure path never reaches it and `/api/agents` keeps answering `auth:null`.
    """
    registry, runtimes = registry_for("alpha")
    router = AgentRouter(registry)
    # Warm the runtime without a router pump, then arm the failure: the pump
    # `create_session` is expected to start must be the one that sees the event.
    await registry.acquire("alpha")
    runtimes["alpha"].fail_create = True
    registry.release("alpha")
    try:
        with pytest.raises(AdapterAuthRequired):
            await router.create_session(agent="alpha")
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        pending = router.auth_pending("alpha")
        assert pending is not None
        assert pending["url"] == "https://www.workbuddy.cn/login?state=abc"
        assert pending["method"] == "internal"
        assert pending["provider"] == "external"
        rows = {item["id"]: item for item in router.agents()["items"]}
        assert rows["alpha"]["auth"]["url"] == "https://www.workbuddy.cn/login?state=abc"
    finally:
        await router.stop()


@pytest.mark.asyncio
async def test_successful_create_clears_pending_auth() -> None:
    """The success branch still clears what a login URL set (no stale badge)."""
    registry, runtimes = registry_for("alpha")
    router = AgentRouter(registry)
    try:
        await router.create_session(agent="alpha")  # establishes the pump
        await runtimes["alpha"].emit(dict(AUTH_EVENT))
        await wait_until(lambda: router.auth_pending("alpha") is not None)

        await router.create_session(agent="alpha")  # same agent answers a real RPC
        assert router.auth_pending("alpha") is None
    finally:
        await router.stop()


def test_every_acquire_path_starts_the_pump_before_its_first_rpc() -> None:
    """Source-order guard: subscribe before the first call that can emit."""
    create = inspect.getsource(AgentRouter.create_session)
    assert create.index("_ensure_pump") < create.index("runtime.create_session")

    use = inspect.getsource(AgentRouter._use)
    assert use.index("_ensure_pump") < use.index("yield runtime")

    core_owns = inspect.getsource(AgentRouter._core_owns_session)
    assert core_owns.index("_ensure_pump") < core_owns.index("_owned_ids")

    summaries = inspect.getsource(AgentRouter.subagent_summaries)
    assert summaries.index("_ensure_pump") < summaries.index("await hook(ids)")

    pins = inspect.getsource(AgentRouter.list_pinned_sessions)
    assert pins.index("_ensure_pump") < pins.index("hook(size)")
