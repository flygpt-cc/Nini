"""Render the TUI `@` completion panel to SVG/PNG for the PR screenshots.

    uv run python apps/nini-cli/scripts/tui_at_screenshot.py [zh|en] [out.svg]

Same SVG-width fix-up as ``tui_screenshot.py`` (Textual sizes CJK runs by
``len()``; a terminal gives them two cells). The frame is produced by driving the
real app through Textual's test pilot with a protocol double, so what you see is
what the app draws — not a mock-up.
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
out = (
    Path(sys.argv[2])
    if len(sys.argv) > 2
    else REPO / "apps" / "nini-cli" / "screenshots" / "tui-composer-at.svg"
)
os.environ["NINI_LANG"] = lang
out.parent.mkdir(parents=True, exist_ok=True)

from test_tui_at_complete import FakeClient, tui  # noqa: E402
from tui_svg import fix_widths  # noqa: E402


async def main() -> None:
    fake = FakeClient()
    async with tui(fake) as (app, pilot):
        await app.wait_bootstrap()
        await pilot.pause()
        app.prompt.focus()
        await pilot.press("@")
        await asyncio.sleep(0.4)
        await pilot.pause()
        await pilot.press("c", "o")
        await asyncio.sleep(0.5)
        await pilot.pause()
        out.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
        print(f"wrote {out}")


asyncio.run(main())

png = out.with_suffix(".png")
try:
    subprocess.run(
        ["qlmanage", "-t", "-s", "1600", "-o", str(png.parent), str(out)],
        check=True,
        capture_output=True,
    )
    produced = png.parent / f"{out.name}.png"
    if produced.exists() and produced != png:
        produced.replace(png)
    print(f"wrote {png}")
except Exception as error:  # noqa: BLE001 — SVG is the real artefact
    print(f"png conversion skipped: {error}")
