"""Render one TUI frame (with a pending approval) to SVG for the PR screenshots.

Run from the repo root:  uv run python apps/nini-cli/scripts/tui_screenshot.py <zh|en> <out.svg>

Textual's SVG export sizes every run with ``len(text)``, but a terminal lays a
CJK glyph out in **two** cells. The export therefore squeezes ``会话`` into two
cells and lets the following run overlap it. We re-measure each run with
``rich.cells.cell_len`` and shift the runs (and the rects on those rows) that
follow, which is what a real terminal shows. Nothing else is touched.
"""

from __future__ import annotations

import asyncio
import os
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

lang, out = sys.argv[1], Path(sys.argv[2])
os.environ["NINI_LANG"] = lang

from test_tui_app import FakeClient, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402

REQUEST = {
    "id": "perm_1",
    "session": "ses_1",
    "tool": "bash",
    "title": "List the workspace",
    "payload": {"command": "ls -la"},
}


async def main() -> None:
    fake = FakeClient()
    async with tui(fake, size=(104, 30)) as (app, pilot):
        await app.wait_bootstrap()
        await pilot.pause()
        fake.push(fake.make("permission.requested", {"request": REQUEST}))
        await asyncio.sleep(0.25)
        await pilot.pause()
        # The approval bar takes focus; the still is about the quiet chrome, so
        # put the caret back in the prompt (indigo hairline) before exporting.
        app.prompt.focus()
        await pilot.pause()
        out.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
        print(f"wrote {out}")


asyncio.run(main())
