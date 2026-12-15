"""Per-agent capability gate in the TUI (ADR-0006).

``/api/info.capabilities`` is the daemon union; ``/api/info.agents`` carries one
capability map per agent and every session row names its ``agent``. The TUI
keeps entries *visible* and greys them out with a reason (no "hide" state), so
these tests pin:

  11. ``caps_for_agent`` — nini 全开 / opencode 只开 4 位 / 未知 agent 全开；
  12. ``/model`` 在 opencode 会话里被拒绝并给出原因（且不打开选择器）；
  13. ``/pin`` 同理（且不发 ``set_pin``）；
  14. 子代理尾部区块在 opencode 会话不渲染（nini 会话照旧渲染）。
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.agent_caps import (
    caps_for_agent,
    feature_supported,
    has_agent_cap,
)
from nini_cli.tui.widgets import ModelsScreen

# Real `/api/agents` nini row: the static core list + the three probed bits.
from support import (
    UngatedFakeClient,
    settle,
    transcript_text,
    tui,
)

NINI_CAPS: dict[str, Any] = {
    "sessions": True,
    "prompt.queue": True,
    "sessions.pin": True,
    "sessions.rename": True,
    "tools": True,
    "sessions.subagents": True,
    "sessions.model": True,
    "prompt.steer": True,
}

OPENCODE_CAPS: dict[str, Any] = {
    "tools": True,
    "pty": False,
    "resume": True,
    "sessions.remote": True,
    "sessions.adopt": True,
}

CATALOGUE: dict[str, Any] = {
    "default": "nini",
    "items": [
        {
            "id": "nini",
            "name": "Nini",
            "transport": "core",
            "default": True,
            "capabilities": NINI_CAPS,
        },
        {
            "id": "opencode",
            "name": "OpenCode",
            "transport": "stdio",
            "default": False,
            "capabilities": OPENCODE_CAPS,
        },
    ],
}

MESSAGES: list[dict[str, Any]] = [
    {
        "id": "m_1",
        "session": "ses_1",
        "role": "user",
        "created_at": "2026-12-07T09:30:00Z",
        "parts": [{"id": "p_1", "message_id": "m_1", "type": "text", "text": "hello"}],
    },
    {
        "id": "m_2",
        "session": "ses_1",
        "role": "assistant",
        "created_at": "2026-12-07T09:30:02Z",
        "parts": [{"id": "p_2", "message_id": "m_2", "type": "text", "text": "hi"}],
    },
]

SIX = (
    "sessions.subagents",
    "sessions.model",
    "sessions.pin",
    "sessions.rename",
    "prompt.steer",
    "prompt.queue",
)


def session_row(**extra: Any) -> dict[str, Any]:
    row: dict[str, Any] = {
        "id": "ses_1",
        "title": "OpenCode conversation",
        "status": "idle",
        "model": "claude",
        "cwd": "/tmp/nini-ws",
        "created_at": "2026-12-07T09:00:00Z",
        "updated_at": "2026-12-07T10:00:00Z",
        "agent": "opencode",
    }
    row.update(extra)
    return row


class RouterClient(UngatedFakeClient):
    """/api/info carries the agent catalogue; pin write is recorded."""

    def __init__(
        self,
        *,
        agents: dict[str, Any] | None = None,
        sessions: list[dict[str, Any]] | None = None,
        capabilities: list[str] | None = None,
    ) -> None:
        super().__init__(
            sessions=sessions,
            messages=[dict(item) for item in MESSAGES],
            capabilities=capabilities,
        )
        self.agents = agents if agents is not None else CATALOGUE
        self.pin_calls: list[tuple[str, bool]] = []

    async def info(self) -> dict[str, Any]:
        info = await super().info()
        info["agents"] = self.agents
        return info

    async def set_pin(self, session_id: str, *, pinned: bool = True) -> dict[str, Any]:
        self.pin_calls.append((session_id, pinned))
        return {"id": session_id, "pinned_at": "2026-12-07T10:00:00Z" if pinned else None}


# 11 --------------------------------------------------------------- pure rules
def test_caps_for_agent_nini_opencode_and_unknown() -> None:
    assert caps_for_agent(CATALOGUE, "nini") == NINI_CAPS
    for bit in SIX:
        assert has_agent_cap(CATALOGUE, "nini", bit) is True, bit
        assert feature_supported(CATALOGUE, "nini", _feature_of(bit)) is True, bit

    opencode = caps_for_agent(CATALOGUE, "opencode")
    assert opencode is not None and sum(1 for on in opencode.values() if on) == 4
    for bit in ("tools", "resume", "sessions.remote", "sessions.adopt"):
        assert opencode[bit] is True, bit
    for bit in SIX:
        assert has_agent_cap(CATALOGUE, "opencode", bit) is False, bit

    # Unknown agent / no catalogue / empty map ⇒ every feature stays available.
    for agents in (None, {}, {"items": []}, {"items": [{"id": "blank", "capabilities": {}}]}):
        for session_agent in ("ghost", "nini", "", None):
            for bit in SIX:
                assert has_agent_cap(agents, session_agent, bit) is True


def _feature_of(bit: str) -> str:
    return {
        "sessions.model": "model",
        "sessions.pin": "pin",
        "sessions.rename": "rename",
        "sessions.subagents": "subagents",
        "prompt.steer": "steer",
        "prompt.queue": "queue",
    }[bit]


# 12 -------------------------------------------------------------- /model gate
@pytest.mark.asyncio
async def test_model_command_is_refused_with_a_reason_on_opencode() -> None:
    fake = RouterClient(
        sessions=[session_row()],
        capabilities=["sessions.model", "sessions.pin", "prompt.steer", "sessions.subagents"],
    )
    async with tui(fake) as (app, pilot):
        assert app.store.active is not None
        assert app.store.active.agent == "opencode"
        reason = app.agent_unavailable("model")
        assert reason is not None and "切换模型" in reason

        await app.run_command("model")
        await settle(pilot)
        assert not isinstance(app.screen, ModelsScreen)
        assert "不支持切换模型" in transcript_text(app)


# 13 ---------------------------------------------------------------- /pin gate
@pytest.mark.asyncio
async def test_pin_command_is_refused_with_a_reason_on_opencode() -> None:
    fake = RouterClient(
        sessions=[session_row()],
        capabilities=["sessions.model", "sessions.pin", "prompt.steer", "sessions.subagents"],
    )
    async with tui(fake) as (app, pilot):
        assert app.pin_capable() is True  # the daemon advertises the union bit
        await app.run_command("pin")
        await settle(pilot)
        assert fake.pin_calls == []  # nothing reached the wire
        assert "不支持置顶" in transcript_text(app)


# 14 -------------------------------------------------------- subagent tail row
@pytest.mark.asyncio
async def test_subagent_tail_block_is_not_rendered_on_opencode() -> None:
    summary = {
        "total": 2,
        "running": 1,
        "descendants": 3,
        "children": [
            {"id": "c1", "label": "explore", "status": "running"},
        ],
    }
    fake = RouterClient(
        sessions=[session_row(subagent_summary=summary)],
        capabilities=["sessions.subagents", "sessions.model", "sessions.pin", "prompt.steer"],
    )
    async with tui(fake) as (app, pilot):
        assert app.subagents_supported(app.store.active) is False
        text = transcript_text(app)
        assert "⇉" not in text
        assert "子代理" not in text

    # Control: the same row under nini keeps the tail block.
    nini_fake = RouterClient(
        agents={"default": "nini", "items": [{"id": "nini", "capabilities": NINI_CAPS}]},
        sessions=[session_row(agent="nini", subagent_summary=summary)],
        capabilities=["sessions.subagents", "sessions.model", "sessions.pin", "prompt.steer"],
    )
    async with tui(nini_fake) as (app, pilot):
        await settle(pilot, 0.2)
        assert app.subagents_supported(app.store.active) is True
        assert "⇉" in transcript_text(app)
