"""Render the inline completion states to SVG/PNG for the PR screenshots.

Three frames, all from the *real* app driven through Textual's pilot with a
protocol double (same width fix-up as ``tui_screenshot.py``):

* ``inline-slash``   — `/` command list with one-line descriptions;
* ``inline-at``      — `@` with the 「文件」/「Skills」 groups;
* ``inline-unknown`` — an unknown command as one red line, draft preserved.

    uv run python apps/nini-cli/scripts/tui_inline_screenshot.py [zh|en]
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

OUT = REPO / "apps" / "nini-cli" / "screenshots"
OUT.mkdir(parents=True, exist_ok=True)

from test_tui_completion import FakeClient, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


def save(app, name: str) -> None:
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
    async with tui(FakeClient()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await asyncio.sleep(0.25)
        await pilot.pause()
        save(app, "inline-slash")

        app.prompt.load_text("")
        await pilot.pause()
        await pilot.press("@")
        await asyncio.sleep(0.5)
        await pilot.pause()
        save(app, "inline-at")

        app.prompt.load_text("")
        await pilot.pause()
        for char in "/wild":
            await pilot.press(char)
        await asyncio.sleep(0.25)
        await pilot.press("enter")
        await asyncio.sleep(0.3)
        await pilot.pause()
        save(app, "inline-unknown")


asyncio.run(main())
