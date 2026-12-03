"""Hover + focus screenshot (dark and light).

    NINI_THEME=dark  uv run python apps/nini-cli/scripts/tui_hover_screenshot.py
    NINI_THEME=light uv run python apps/nini-cli/scripts/tui_hover_screenshot.py

Produces ``tui-hover-quiet{-light}.{svg,png}``: the pointer rests on a session
row (visible plate + brand tick) while the prompt owns the caret, so the status
bar shows both ``▸ 输入`` and ``↗ 点击打开``.  Two sessions are required — the
open row does not hover-tint itself.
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

from tui_svg import fix_widths  # noqa: E402  (after NINI_LANG)

SHOTS = REPO / "apps" / "nini-cli" / "screenshots"
SUFFIX = "-light" if os.environ.get("NINI_THEME") == "light" else ""

SESSIONS = [
    {
        "id": "ses_1",
        "title": "TUI 性能与鼠标交互",
        "status": "idle",
        "model": "deepseek-flash",
        "cwd": "/Users/example/nini",
        "created_at": "2026-12-02T09:00:00Z",
        "updated_at": "2026-12-02T10:00:00Z",
    },
    {
        "id": "ses_2",
        "title": "整理协议文档",
        "status": "idle",
        "model": "deepseek-flash",
        "cwd": "/Users/example/nini",
        "created_at": "2026-11-30T09:00:00Z",
        "updated_at": "2026-11-30T10:00:00Z",
    },
]


def history(count: int = 24) -> list[dict]:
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
                        f"turn {index}: the transcript measures only what is on screen, "
                        "so scrolling stays flat no matter how long the session gets."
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
    from nini_cli.tui.widgets import SessionList
    from test_tui_app import FakeClient

    fake = FakeClient(sessions=SESSIONS, messages=history())
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(104, 30)) as pilot:
        await app.wait_bootstrap()
        await app.open_session("ses_1")
        await app.wait_layout()
        await pilot.pause()
        list_view = app.query_one(SessionList)
        assert await pilot.hover(list_view, offset=(4, 2))  # second (non-open) row
        await pilot.pause()
        write(app, f"tui-hover-quiet{SUFFIX}")


asyncio.run(main())
