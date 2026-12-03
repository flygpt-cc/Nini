"""Render the prompt-queue + input-caret states to SVG/PNG for the PR.

Driven through the real ``NiniTUIApp`` and Textual's pilot with a protocol
double, same width fix-up as the other TUI screenshot scripts:

* ``queue-busy``      — a running turn with two queued rows + `队列 2` + caret;
* ``queue-busy-light`` — the same frame on the paper palette;
* ``queue-full``      — the 10-item refusal with the draft kept and the red line.

    uv run python apps/nini-cli/scripts/tui_queue_screenshot.py [zh|en]
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang
os.environ["NINI_THEME"] = "dark"

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_app import FakeClient, settle, text_part, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


def save(app, name: str, *, caret: bool = True) -> None:
    # The caret is a steady block (cursor_blink=False), but pin it on so the
    # still always shows the I-beam landing spot regardless of the frame.
    if caret:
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


def show_running_turn(fake: FakeClient, text: str, partial: str) -> None:
    """Echo the first prompt + a partial assistant part, so the still reads
    like a live turn (the fake never auto-replies when `auto_reply=False`)."""

    fake.push(
        fake.make(
            "message.created",
            {"message": {"id": "m_first", "session": "ses_1", "role": "user"}},
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_first", "part": text_part("p_first", "m_first", text)},
        ),
        fake.make(
            "message.created",
            {"message": {"id": "m_answer", "session": "ses_1", "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {"message_id": "m_answer", "part": text_part("p_answer", "m_answer", partial)},
        ),
    )


async def main() -> None:
    # -- busy: one running turn, two prompts queued behind it -----------------
    first = "请先跑一个慢回合：读 README 并总结（模拟中）"
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text(first)
        await settle(pilot, 0.12)
        show_running_turn(fake, first, "正在读 README…")
        await settle(pilot, 0.12)
        app.submit_text("第二条：把结论写成 docs/summary.md")
        await settle(pilot, 0.12)
        app.submit_text("第三条：再用中文复述一遍")
        await settle(pilot, 0.15)
        app.prompt.focus()
        await pilot.pause()
        save(app, "queue-busy")

    # -- same frame on paper --------------------------------------------------
    # The app resolves `auto|dark|light` from NINI_THEME in __init__ and calls
    # `palette.activate`, so no module reload is needed between frames.
    os.environ["NINI_THEME"] = "light"
    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("slow turn on paper")
        await settle(pilot, 0.12)
        show_running_turn(fake, "slow turn on paper", "reading README…")
        await settle(pilot, 0.12)
        app.submit_text("queued behind it")
        await settle(pilot, 0.12)
        app.prompt.focus()
        await pilot.pause()
        save(app, "queue-busy-light")
    os.environ["NINI_THEME"] = "dark"

    # -- queue full: draft kept + red line ------------------------------------
    fake = FakeClient(auto_reply=False)
    fake.queue_refuse = "full"
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("running turn")
        await settle(pilot, 0.12)
        show_running_turn(fake, "running turn", "working…")
        await settle(pilot, 0.12)
        app.submit_text("这一条会撞上 10 条上限，草稿必须留下")
        await settle(pilot, 0.2)
        app.prompt.focus()
        await pilot.pause()
        save(app, "queue-full")

    # -- Alt+Enter: the urgent prompt jumps to #1 -----------------------------
    fake = FakeClient(auto_reply=False)
    fake.priority_busy = True
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.submit_text("slow turn")
        await settle(pilot, 0.12)
        show_running_turn(fake, "slow turn", "working…")
        await settle(pilot, 0.12)
        app.submit_text("普通排队 A")
        await settle(pilot, 0.1)
        app.submit_text("普通排队 B")
        await settle(pilot, 0.1)
        app.submit_text("插队：先写 summary.md", priority=True)
        await settle(pilot, 0.15)
        app.prompt.focus()
        await pilot.pause()
        save(app, "queue-priority")

    # -- queue panel (Ctrl+X q) ----------------------------------------------
    fake = FakeClient()
    fake.queue_items = [
        {"queue_id": "q1", "position": 1, "text": "第一条：读 README", "attachments": []},
        {"queue_id": "q2", "position": 2, "text": "第二条：写 summary", "attachments": []},
        {"queue_id": "q3", "position": 3, "text": "第三条：跑测试", "attachments": []},
    ]
    async with tui(fake, size=(110, 34)) as (app, pilot):
        app.dispatch("queue.open")
        await settle(pilot, 0.2)
        save(app, "queue-panel", caret=False)


asyncio.run(main())
