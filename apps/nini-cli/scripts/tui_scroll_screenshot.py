"""Render the two interaction states the fix is about, to SVG/PNG.

    uv run python apps/nini-cli/scripts/tui_scroll_screenshot.py [zh|en] [suffix]

``suffix`` tags the output files (e.g. ``-light`` when ``NINI_THEME=light``).

Two frames over a long transcript (a 60-turn session, so the scrollbar has a
thumb and the view can sit away from the bottom):

* ``tui-scroll-mid``   — scrolled up: the ledger is *not* at the newest message
  and the scrollbar thumb is off the bottom;
* ``tui-scroll-card``  — the pointer is over a tool card: the card is tinted
  (hover) and expanded, i.e. the clickable affordance is visible.

Both frames come from driving the real app through Textual's pilot with a
protocol double, so this is what the app draws.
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
suffix = sys.argv[2] if len(sys.argv) > 2 else ""
os.environ["NINI_LANG"] = lang

from tui_svg import fix_widths  # noqa: E402  (imports after NINI_LANG is set)

SHOTS = REPO / "apps" / "nini-cli" / "screenshots"


def history(count: int = 60) -> list[dict]:
    messages = []
    for index in range(count):
        mid = f"m{index:03d}"
        if index % 4 == 3:
            parts = [
                {
                    "id": f"p{index:03d}",
                    "message_id": mid,
                    "type": "text",
                    "text": f"### Check {index}\n\nRead the module, then run its tests.",
                },
                {
                    "id": f"t{index:03d}",
                    "message_id": mid,
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": f"uv run pytest tests/test_{index}.py -q"},
                        "output": f"{index} passed in 0.42s",
                        "duration_ms": 420,
                    },
                },
            ]
        else:
            parts = [
                {
                    "id": f"p{index:03d}",
                    "message_id": mid,
                    "type": "text",
                    "text": (
                        f"turn {index}: the transcript measures only what is on "
                        "screen, so scrolling stays flat no matter how long the "
                        "session gets."
                    ),
                }
            ]
        messages.append(
            {
                "id": mid,
                "session": "ses_1",
                "role": "user" if index % 2 == 0 else "assistant",
                "created_at": "2026-12-02T10:00:00Z",
                "parts": parts,
            }
        )
    return messages


SESSION = {
    "id": "ses_1",
    "title": "TUI 性能与鼠标交互",
    "status": "idle",
    "model": "deepseek-flash",
    "cwd": "/Users/example/nini",
    "created_at": "2026-12-02T09:00:00Z",
    "updated_at": "2026-12-02T10:00:00Z",
}


def write(app, name: str) -> None:
    svg = SHOTS / f"{name}.svg"
    svg.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
    print(f"wrote {svg}")
    png = svg.with_suffix(".png")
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
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from test_tui_app import FakeClient

    fake = FakeClient(sessions=[SESSION], messages=history())
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(104, 30)) as pilot:
        await app.wait_bootstrap()
        # Startup lists sessions but opens none (lazy loading); the frame we want
        # is a ledger with history, so open the one session explicitly.
        await app.open_session(SESSION["id"])
        await app.wait_layout()
        await pilot.pause()

        transcript = app.transcript
        # Park the view in the middle of the ledger: not at the newest message.
        transcript.scroll_to(y=transcript.max_scroll_y // 2, animate=False)
        await pilot.pause()
        assert transcript.scroll_offset.y < transcript.max_scroll_y
        app.prompt.load_text("scroll up, the ledger stays put")
        await pilot.pause()
        write(app, f"tui-scroll-mid{suffix}")

        # Hover + expand a tool card that is on screen right now.
        top = int(transcript.scroll_offset.y)
        bottom = top + transcript.size.height
        block = next(
            candidate
            for index, candidate in enumerate(transcript._blocks)
            if candidate.cards and top <= transcript._starts[index] < bottom
        )
        part_id = block.cards[0][0]
        change = app.store.toggle_part(part_id)
        transcript.refresh_content(change.touched_messages)
        await pilot.pause()
        assert app.store.parts[part_id].expanded is True
        transcript._hover = (block.message_id, part_id)
        transcript.refresh()
        await pilot.pause()
        write(app, f"tui-scroll-card{suffix}")


asyncio.run(main())
