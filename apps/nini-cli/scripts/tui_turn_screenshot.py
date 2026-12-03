"""Render the turn-status states (N95) to SVG/PNG for the PR.

Three stills, all driven through the real ``NiniTUIApp`` + pilot with a protocol
double (same width fix-up as the other TUI screenshot scripts):

* ``turn-running``   — bash running 12 s on step 3 (status line + card clock);
* ``turn-empty``     — `! 模型空响应`;
* ``turn-completed`` — `✓ 完成 · 18.4s · 5 步`.

    uv run python apps/nini-cli/scripts/tui_turn_screenshot.py [zh|en]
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

from test_tui_app import FakeClient, settle, text_part, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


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


def make_story(fake: FakeClient, userText: str, answer: str) -> list[dict]:
    events = [
        fake.make(
            "message.created",
            {"message": {"id": "m_user", "session": "ses_1", "role": "user"}},
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_user", "part": text_part("p_user", "m_user", userText)},
        ),
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_answer", "part": text_part("p_answer", "m_answer", answer)},
        ),
    ]
    return events


def tool(fake: FakeClient, index: int, status: str = "running", ms: int | None = None) -> list:
    events = [
        fake.make(
            "tool.call",
            {
                "message_id": "m_answer",
                "part_id": f"t{index}",
                "tool": "bash",
                "input": {"command": f"sed -n '{index}p' big.log"},
            },
        )
    ]
    if status == "completed":
        data = {
            "message_id": "m_answer",
            "part_id": f"t{index}",
            "status": "completed",
            "output": "line one\nline two",
            "duration_ms": ms or 800,
        }
        events.append(fake.make("tool.result", data))
    return events


async def main() -> None:
    # -- running: three bash steps, the third still at 12 s ------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("检查 big.log，给我一个摘要")
        await settle(pilot, 0.1)
        # Real order: turn.started first, then the step's message + tool cards.
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-03T10:00:00Z"}
            )
        )
        fake.push(*make_story(fake, "检查 big.log，给我一个摘要", "先看日志结构，再抽三行。"))
        fake.push(*tool(fake, 1, "completed", 800))
        fake.push(*tool(fake, 2, "completed", 1200))
        fake.push(*tool(fake, 3))
        await settle(pilot, 0.2)
        # Freeze the still at 12 s into the turn / the running card.
        app.store.turn_started_at = time.monotonic() - 12
        if "t3" in app.store.parts:
            app.store.parts["t3"].started_at = time.monotonic() - 12
        app._tick_turn()
        await pilot.pause()
        save(app, "turn-running")

    # -- empty response ------------------------------------------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("总结一下")
        await settle(pilot, 0.1)
        fake.push(*make_story(fake, "总结一下", ""))
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-03T10:00:00Z"}
            )
        )
        await settle(pilot, 0.1)
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_answer",
                    "reason": "empty",
                    "duration_ms": 900,
                    "steps": 1,
                },
            )
        )
        # The core appends a visible note on an empty response; mirror it as a
        # system message so the still shows why the turn stopped.
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_empty_note", "session": "ses_1", "role": "system"}},
            ),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_empty_note",
                    "part": text_part(
                        "p_empty_note",
                        "m_empty_note",
                        "模型返回了空响应，已回到空闲；可以再发一条或换模型。",
                    ),
                },
            ),
        )
        await settle(pilot, 0.2)
        save(app, "turn-empty")

    # -- completed -----------------------------------------------------------
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("跑测试并总结")
        await settle(pilot, 0.1)
        fake.push(*make_story(fake, "跑测试并总结", "5 个用例全部通过。"))
        fake.push(
            fake.make(
                "turn.started", {"message_id": "m_answer", "started_at": "2026-12-03T10:00:00Z"}
            )
        )
        await settle(pilot, 0.1)
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": "m_answer",
                    "reason": "completed",
                    "duration_ms": 18400,
                    "steps": 5,
                },
            )
        )
        await settle(pilot, 0.2)
        save(app, "turn-completed")


asyncio.run(main())
