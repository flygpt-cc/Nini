"""T1121 — an announcement without an explicit ``attributed`` flag fails closed.

The service gate reads ``row.get("attributed", True)``, so a runtime whose
reader returns a row but forgot the marker is treated as attributed (fail-open).
At the adapter boundary the router can see which profile answered: a core
profile's ledger row is attributed implicitly (the daemon wrote it), but any
external profile must state ``attributed`` explicitly — a missing key is "I do
not know", which is not attribution. The router normalises that so the service
never sees an external row without the key.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.router import AgentRouter, SessionBindings

pytestmark = pytest.mark.asyncio


class _Reader:
    def __init__(self, row: dict[str, Any]) -> None:
        self.row = row

    async def permission_row(self, request_id: str) -> dict[str, Any]:
        return dict(self.row)


def _spec(agent_id: str, transport: str) -> AgentSpec:
    extra: dict[str, Any] = {} if transport == "core" else {"command": ["true"], "restart": False}
    return AgentSpec(id=agent_id, name=agent_id, transport=transport, **extra)


class _Registry:
    auth_lookup = None
    workspace = "/tmp"

    def __init__(self, runtime: Any, *, transport: str = "stdio") -> None:
        self._runtime = runtime
        self._spec = _spec("third" if transport != "core" else "nini", transport)
        runtime.agent_id = self._spec.id
        runtime.capabilities = {}

    def spec(self, agent_id: str | None = None) -> AgentSpec:
        return self._spec

    def default_spec(self) -> AgentSpec:
        return self._spec

    @property
    def specs(self) -> list[AgentSpec]:
        return [self._spec]

    def running(self) -> list[str]:
        return ["third"]

    def runtime(self, agent_id: str | None = None) -> Any:
        return self._runtime

    def release(self, agent_id: str | None = None) -> None:
        return None


async def _row_from(router: AgentRouter, request_id: str = "perm_1") -> dict[str, Any]:
    router._perm_agent[request_id] = "third"  # noqa: SLF001 - the seam under test
    row = await router.permission_row(request_id)
    assert row is not None
    return row


async def test_external_reader_without_the_marker_is_unattributed() -> None:
    """A third-party runtime that forgets ``attributed`` must not inherit True."""
    runtime = _Reader({"id": "perm_1", "session": "ses_1", "tool": "write", "author": None})
    router = AgentRouter(_Registry(runtime), bindings=SessionBindings())
    row = await _row_from(router)
    assert row.get("attributed") is False, row


async def test_external_reader_with_explicit_true_keeps_it() -> None:
    runtime = _Reader(
        {
            "id": "perm_1",
            "session": "ses_1",
            "tool": "write",
            "author": {"kind": "host"},
            "attributed": True,
        }
    )
    router = AgentRouter(_Registry(runtime), bindings=SessionBindings())
    row = await _row_from(router)
    assert row["attributed"] is True


async def test_core_ledger_row_without_the_marker_is_implicitly_attributed() -> None:
    runtime = _Reader(
        {"id": "perm_1", "session": "ses_1", "tool": "write", "author": {"kind": "unknown"}}
    )
    registry = _Registry(runtime, transport="core")
    router = AgentRouter(registry, bindings=SessionBindings())
    row = await _row_from(router)
    assert row["attributed"] is True, "the daemon's own ledger row is implicitly attributed"


async def test_router_fallback_copy_always_has_the_marker() -> None:
    """The router's own cached announcement (agent stopped) is explicit too."""
    runtime = _Reader({"id": "other", "session": "ses_1", "tool": "write"})
    router = AgentRouter(_Registry(runtime), bindings=SessionBindings())
    router._perm_rows["perm_2"] = {  # noqa: SLF001 - the fallback copy under test
        "id": "perm_2",
        "session": "ses_1",
        "tool": "write",
        "author": None,
        "attributed": False,
    }
    row = await router.permission_row("perm_2")
    assert row is not None and row["attributed"] is False
