"""`/loop` 托管模式 — TUI 入口、确认、chip 与 Esc/停止（设计 §5 / §6.1）。

四条硬约束：

9.  `/loop <goal>` 在回答 `yes` 之前**不调用** API；输入 `yes` 后调用一次，
    且 body 带 `acknowledged: true`；
10. chip 前缀出现在 `TurnStatus`，窄屏折成 `⏳ N/M`；
11. Esc 在活跃 loop 下调 `pause` 并显示提示；
12. `/loop stop` 二次确认后恰好一次 `DELETE`。
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli import loop_ui
from nini_cli.tui.status_line import compose_status_line
from support import (
    UngatedFakeClient,
    settle,
    transcript_text,
    tui,
)

pytestmark = pytest.mark.asyncio

LOOP_STATE: dict[str, Any] = {
    "session": "ses_1",
    "goal": "make the build green",
    "phase": "explore",
    "round": 3,
    "status": "running",
    "budgets": {"rounds": 30},
    "spent": {"rounds": 3, "no_progress": 0, "elapsed_ms": 62_000},
    "rounds": [{"round": 3, "phase": "explore", "message": "m_round3", "wall_s": 12}],
    "checks": [{"id": "c1", "state": "pass"}],
}


class LoopFake(UngatedFakeClient):
    """FakeClient + the five `/loop` seam methods and their recorders."""

    def __init__(self) -> None:
        super().__init__(capabilities=["loop", "loop.audit"])
        self.loop_start_calls: list[tuple[str, str, bool]] = []
        self.loop_get_calls: list[str] = []
        self.loop_actions: list[tuple[str, str]] = []
        self.loop_delete_calls: list[str] = []
        self.loop_audit_calls: list[tuple[str, int]] = []
        self.state = dict(LOOP_STATE)

    async def loop_start(
        self, session_id: str, goal: str, *, acknowledged: bool = True
    ) -> dict[str, Any]:
        self.loop_start_calls.append((session_id, goal, acknowledged))
        return {"loop": {**self.state, "goal": goal}}

    async def loop_get(self, session_id: str) -> dict[str, Any]:
        self.loop_get_calls.append(session_id)
        return {"loop": self.state}

    async def loop_action(self, session_id: str, action: str) -> dict[str, Any]:
        self.loop_actions.append((session_id, action))
        status = {"pause": "paused", "resume": "running", "done": "done"}.get(action, "running")
        return {"loop": {**self.state, "status": status}}

    async def loop_stop(self, session_id: str) -> dict[str, Any]:
        self.loop_delete_calls.append(session_id)
        return {"loop": {**self.state, "status": "stopped"}}

    async def loop_audit(
        self, session_id: str, *, last: int = 20, round: int | None = None
    ) -> list[dict[str, Any]]:
        self.loop_audit_calls.append((session_id, last))
        return []


async def run_slash(app: Any, pilot: Any, line: str, delay: float = 0.2) -> None:
    app.prompt.focus()
    app.prompt.load_text(line)
    await pilot.press("enter")
    await settle(pilot, delay)


# ------------------------------------------------------------------ 9. start
async def test_loop_goal_sends_nothing_until_yes_then_one_start() -> None:
    fake = LoopFake()
    async with tui(fake) as (app, pilot):
        await run_slash(app, pilot, "/loop make the build green")

        # The risk text is the confirmation; no request has gone out yet.
        assert fake.loop_start_calls == []
        assert "工具自动放行" in transcript_text(app)

        await run_slash(app, pilot, "yes")

        assert fake.loop_start_calls == [("ses_1", "make the build green", True)]
        assert "托管已开始" in transcript_text(app)


# ------------------------------------------------------------------- 10. chip
async def test_loop_chip_is_a_turn_status_prefix_and_folds_when_narrow() -> None:
    state = dict(LOOP_STATE)
    assert loop_ui.chip_prefix(state, 120) == "⏳ 托管 3/30 · 0→1"
    assert loop_ui.chip_prefix(state, 60) == "⏳ 3/30"

    line = compose_status_line(
        state="tool",
        width=120,
        elapsed_ms=12_000,
        steps=4,
        loop_chip="⏳ 托管 3/30 · 0→1",
        animate=False,
    )
    assert line.plain.startswith("⏳ 托管 3/30 · 0→1 ")

    fake = LoopFake()
    async with tui(fake) as (app, pilot):
        app.store.loop_state = dict(LOOP_STATE)
        app.store.turn_state = "tool"
        app._sync_turn_status()
        await pilot.pause()
        assert app.turn_status.plain_text.startswith("⏳ 托管 3/30")


# ------------------------------------------------------------------ 11. Esc
async def test_escape_pauses_a_running_loop_and_shows_the_hint() -> None:
    fake = LoopFake()
    async with tui(fake) as (app, pilot):
        app.store.loop_state = dict(LOOP_STATE)
        await pilot.press("escape")
        await settle(pilot, 0.2)

        assert fake.loop_actions == [("ses_1", "pause")]
        text = transcript_text(app)
        assert "已暂停" in text
        assert "/loop resume" in text


# ----------------------------------------------------------------- 12. stop
async def test_loop_stop_needs_second_confirmation_and_deletes_once() -> None:
    fake = LoopFake()
    async with tui(fake) as (app, pilot):
        app.store.loop_state = dict(LOOP_STATE)
        await run_slash(app, pilot, "/loop stop")

        assert fake.loop_delete_calls == []
        assert "再次输入 yes" in transcript_text(app)

        await run_slash(app, pilot, "yes")

        assert fake.loop_delete_calls == ["ses_1"]
        assert "托管已停止" in transcript_text(app)
