"""Render the composer margins at two terminal sizes for the PR.

docs/brand/COMPOSER.md: the input keeps a margin around it on every client. In
the terminal that is two blank columns on each side plus one blank row above,
with the queue row indented to the same two columns. This script draws that
frame at 80x24 (the narrow case, where nothing may wrap) and at 120x30 (with one
queued prompt, to show the indent lining up with the input text):

    uv run python apps/nini-cli/scripts/tui_composer_margin_screenshot.py [zh|en]

Writes ``screenshots/composer-margin-80x24.png`` / ``-120x30.png`` (and the
SVG next to each, which is the real artefact — the PNG is a preview).
"""

from __future__ import annotations

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang = sys.argv[1] if len(sys.argv) > 1 else "zh"
os.environ["NINI_LANG"] = lang

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_app import FakeClient, settle, text_part, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


def ledger(pairs: int) -> list[dict[str, Any]]:
    """A transcript long enough to reach the bottom, so the input's margin row
    sits between visible text and the frame (that is the thing to look at)."""

    out: list[dict[str, Any]] = []
    for index in range(pairs):
        for role, text in (
            ("user", f"第 {index + 1} 个问题：这一轮要把账本里的条目读出来"),
            ("assistant", f"回答 {index + 1}：已读到 {index + 1} 条，先按时间排序。"),
        ):
            message_id = f"m_{role}_{index}"
            out.append(
                {
                    "id": message_id,
                    "session": "ses_1",
                    "role": role,
                    "created_at": "2026-12-02T10:00:00Z",
                    "parts": [text_part(f"p_{role}_{index}", message_id, text)],
                }
            )
    return out


def save(app, name: str) -> None:
    # The caret is a steady block (`cursor_blink=False`); pin it on so the still
    # always shows where typing lands.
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


async def main() -> None:
    # -- 80x24: the narrow frame, nothing wrapped ------------------------------
    fake = FakeClient(messages=ledger(6))
    async with tui(fake, size=(80, 24)) as (app, pilot):
        app.submit_text("总结一下这个仓库")
        await settle(pilot, 0.25)
        app.prompt.load_text("帮我把上面的结论写成一段话")
        app.prompt.focus()
        await pilot.pause()
        save(app, "composer-margin-80x24")

    # -- 120x30: one queued prompt, indented to the input ----------------------
    fake = FakeClient(messages=ledger(8), auto_reply=False)
    async with tui(fake, size=(120, 30)) as (app, pilot):
        app.submit_text("跑一遍测试")  # a running turn: the queue row exists here
        await settle(pilot, 0.15)
        # A first token has landed, so the still shows a streaming turn rather
        # than the pulsing "waiting for the model" mark frozen mid-frame.
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_run", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_run",
                    "part": text_part("p_run", "m_run", "正在跑 pytest，先看前 20 行…"),
                },
            ),
        )
        await settle(pilot, 0.2)
        app.submit_text("queued behind it")
        await settle(pilot, 0.2)
        app.prompt.load_text("把结果贴到 PR 里")
        app.prompt.focus()
        await pilot.pause()
        save(app, "composer-margin-120x30")


asyncio.run(main())
