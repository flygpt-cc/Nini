"""Render the animated turn row (§1.6.1) to SVG/PNG for the PR.

Six stills, all driven through the real ``NiniTUIApp`` + pilot with a protocol
double (same width fix-up as the other TUI screenshot scripts), on both
palettes:

* ``turn-anim-running-a``       — 12 s in, step 3 of 8: the bar is 2/6 filled,
  the row says `⠋ 回合进行中` and a bash card streams its live tail;
* ``turn-anim-running-b``       — the same turn 4 s later: step 4 (one more bar
  cell), a different spinner frame, and `alt+enter 插队` because a prompt is
  queued behind it (the queue row shows what is waiting);
* ``turn-anim-completed``       — `✓ 完成 · 18.4s · 5 步` in OK green;
* ``*-light``                   — the same three moments on the paper palette.

    uv run python apps/nini-cli/scripts/tui_turn_animate_screenshot.py [zh|en]
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
import time
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang
os.environ.setdefault("NINI_THEME", "dark")

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from nini_cli.tui import motion  # noqa: E402
from test_tui_app import FakeClient, settle, text_part, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

# Headless Textual is not a tty; these stills are *of* the animated row (§N98),
# so opt the pure status line into motion explicitly.
motion.tty_enabled = lambda: True

SIZE = (150, 36)
"""Wide enough for the whole row: phase + bar + `Build · model · provider` + hints."""

MODEL_REF = "deepseek-mainland/deepseek-flash"
MODEL_NAME = "DeepSeek V4.1 Flash"
BUDGET = 8
"""The daemon's tool-round budget (§24) — what makes the bar determinate."""

PROMPT = "跑一遍 CLI 测试，顺便看下 max_iterations 在哪定义"


def save(app, name: str) -> None:
    try:
        app.prompt._cursor_visible = True
        app.prompt.refresh()
    except Exception:  # noqa: BLE001 — cosmetic
        pass
    svg = OUT / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = OUT / f"{name}.png"
    try:
        subprocess.run(
            ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(svg)],
            check=True,
            capture_output=True,
        )
        produced = png.parent / f"{svg.name}.png"
        if produced.exists() and produced != png:
            produced.replace(png)
        print(f"wrote {png}")
    except Exception as error:  # noqa: BLE001 — the SVG is the real artefact
        print(f"png conversion skipped: {error}")


def story(fake: FakeClient, *, done: int) -> None:
    """The turn so far: the prompt, the streaming answer and `done` finished cards."""

    fake.push(
        fake.make(
            "message.created", {"message": {"id": "m_user", "session": "ses_1", "role": "user"}}
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_user", "part": text_part("p_user", "m_user", PROMPT)},
        ),
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {
                "message_id": "m_answer",
                "part": text_part("p_answer", "m_answer", "先看仓库结构，再跑一遍测试。"),
            },
        ),
    )
    cards = [
        ("rg -n 'max_iterations' packages/ | head", "packages/nini-core/nini_core/agent.py:191"),
        ("uv run pytest apps/nini-cli -q", "574 passed in 111.09s"),
        ("git status --short", "M apps/nini-cli/nini_cli/tui/widgets.py"),
    ]
    for index, (command, output) in enumerate(cards[:done], start=1):
        fake.push(
            fake.make(
                "tool.call",
                {
                    "message_id": "m_answer",
                    "part_id": f"t{index}",
                    "tool": "bash",
                    "input": {"command": command},
                },
            ),
            fake.make(
                "tool.result",
                {
                    "message_id": "m_answer",
                    "part_id": f"t{index}",
                    "status": "completed",
                    "output": output,
                    "duration_ms": 800 + index * 400,
                },
            ),
        )


def running_card(fake: FakeClient, index: int, command: str) -> None:
    fake.push(
        fake.make(
            "tool.call",
            {
                "message_id": "m_answer",
                "part_id": f"t{index}",
                "tool": "bash",
                "input": {"command": command},
            },
        )
    )


async def freeze(app, pilot, *, elapsed: float, card: str, tail: str) -> None:
    """Pin the fake clock so the still is deterministic (frame = elapsed // 0.1)."""

    now = time.monotonic()
    app.store.turn_started_at = now - elapsed
    if card in app.store.parts:
        app.store.parts[card].started_at = now - elapsed
        app.store.parts[card].output = tail
    app._tick_turn()
    await pilot.pause()


async def frame_running(theme: str, *, later: bool) -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=SIZE) as (app, pilot):
        app.store.sessions["ses_1"].model = MODEL_REF
        app.store.model_display = {MODEL_REF: MODEL_NAME}
        app.store.max_iterations = BUDGET

        app.submit_text(PROMPT)
        await settle(pilot, 0.1)
        fake.push(
            fake.make(
                "turn.started",
                {"message_id": "m_user", "started_at": "2026-12-03T10:00:00.000Z"},
            )
        )
        story(fake, done=2 if not later else 3)
        step = 4 if later else 3
        running_card(
            fake,
            step,
            "npm --prefix apps/web test -- --run" if later else "uv run pytest apps/nini-cli -x -q",
        )
        await settle(pilot, 0.15)
        if later:
            fake.push(
                fake.make(
                    "prompt.queued",
                    {
                        "session": "ses_1",
                        "queue_id": "q1",
                        "position": 0,
                        "priority": 0,
                        "text": "跑完顺手把结果写进 docs/TUI.md",
                    },
                )
            )
        await settle(pilot, 0.15)

        tail = (
            " RUN  v2.1.9 /repo/apps/web\n ✓ src/store/events.test.ts (12 tests) 312ms"
            if later
            else "collected 574 items\n ✓ apps/nini-cli/tests/test_tui_turn_animate.py"
        )
        await freeze(app, pilot, elapsed=15.65 if later else 12.35, card=f"t{step}", tail=tail)
        suffix = "b" if later else "a"
        save(app, f"turn-anim-running-{suffix}" + ("-light" if theme == "light" else ""))


async def frame_completed(theme: str) -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=SIZE) as (app, pilot):
        app.store.sessions["ses_1"].model = MODEL_REF
        app.store.model_display = {MODEL_REF: MODEL_NAME}
        app.store.max_iterations = BUDGET

        app.submit_text(PROMPT)
        await settle(pilot, 0.1)
        fake.push(
            fake.make(
                "turn.started",
                {"message_id": "m_user", "started_at": "2026-12-03T10:00:00.000Z"},
            )
        )
        story(fake, done=3)
        await settle(pilot, 0.15)
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_user",
                    "reason": "completed",
                    "duration_ms": 18400,
                    "steps": 5,
                },
            )
        )
        await settle(pilot, 0.15)  # inside the 2 s OK flash
        save(app, "turn-anim-completed" + ("-light" if theme == "light" else ""))


async def main() -> None:
    for theme in ("dark", "light"):
        os.environ["NINI_THEME"] = theme
        await frame_running(theme, later=False)
        await frame_running(theme, later=True)
        await frame_completed(theme)


asyncio.run(main())
