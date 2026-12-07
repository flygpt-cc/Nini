"""`GET /api/agents` must not under-advertise the built-in agent.

`nini_core.runtime.CAPABILITIES` is a static list. `sessions.model`,
`sessions.subagents` and `prompt.steer` are older than that list: the
single-agent `/api/info` adds them by probing the runtime. The multi-agent
catalogue (`AgentRegistry.describe()` → `/api/agents`) rendered the raw list
instead, so clients that gate per agent (ADR-0006 follow-up) hid nini's own
model switch, subagent panel and steer entry.

These tests pin the probes on a **real** `SqliteRuntime` and the catalogue row
shape (nini has the three bits; an agent that serves none of them has none).
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.registry import AgentRegistry
from nini_core.api import SqliteRuntime
from nini_service.core_agent import CoreAgentRuntime

PROBED = ("sessions.model", "sessions.subagents", "prompt.steer")


class UnsupportedRuntime:
    """A stock adapter: no model switch, no subagent reads, no steer."""

    connected = True
    pid = None
    runtime_error = None
    capabilities: dict[str, Any] = {"tools": True, "pty": True, "resume": True}

    async def start(self) -> None:  # pragma: no cover - no handshake to wait for
        return None

    async def stop(self) -> None:  # pragma: no cover
        return None


def _home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.delenv("NINI_STEER", raising=False)


@pytest.mark.asyncio
async def test_core_capabilities_probe_what_the_runtime_serves(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _home(tmp_path, monkeypatch)
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.start()
    try:
        for bit in PROBED:
            assert wrapper.capabilities.get(bit) is True, bit
        # `prompt.queue` was already in the static list; it must not regress.
        assert wrapper.capabilities.get("prompt.queue") is True
    finally:
        await wrapper.shutdown()


@pytest.mark.asyncio
async def test_catalogue_row_carries_the_probed_bits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The `/api/agents` row (registry.describe) for nini has all three bits."""

    _home(tmp_path, monkeypatch)
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    nini_spec = AgentSpec(id="nini", name="Nini", transport="core", default=True)
    acp_spec = AgentSpec(id="opencode", name="OpenCode", command=["true"])
    wrapper = CoreAgentRuntime(core, nini_spec)

    def factory(spec: AgentSpec) -> Any:
        return wrapper if spec.transport == "core" else UnsupportedRuntime()

    registry = AgentRegistry([nini_spec, acp_spec], factory=factory)
    try:
        await registry.acquire("nini")
        await registry.acquire("opencode")
        catalogue = registry.describe()
    finally:
        await registry.aclose()
        await wrapper.shutdown()

    rows = {row["id"]: row["capabilities"] for row in catalogue["items"]}
    for bit in PROBED:
        assert rows["nini"].get(bit) is True, bit
    assert rows["nini"].get("prompt.queue") is True
    for bit in PROBED:
        assert bit not in rows["opencode"], bit
    assert rows["opencode"].get("tools") is True


@pytest.mark.asyncio
async def test_steer_kill_switch_is_not_advertised(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`NINI_STEER=off` means `prompt.steer` stays off (routes.py has the same rule)."""

    _home(tmp_path, monkeypatch)
    monkeypatch.setenv("NINI_STEER", "off")
    core = SqliteRuntime(db_path=tmp_path / "core.db", workspace=tmp_path / "workspace")
    wrapper = CoreAgentRuntime(core, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.start()
    try:
        assert "prompt.steer" not in wrapper.capabilities
        assert wrapper.capabilities.get("sessions.model") is True
    finally:
        await wrapper.shutdown()
