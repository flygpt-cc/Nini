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
import re
import sys
from collections import defaultdict
from pathlib import Path

from rich.cells import cell_len

REPO = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(REPO / "apps" / "nini-cli" / "tests"))

lang, out = sys.argv[1], Path(sys.argv[2])
os.environ["NINI_LANG"] = lang

from test_tui_app import FakeClient, tui  # noqa: E402

CELL = 12.2

REQUEST = {
    "id": "perm_1",
    "session": "ses_1",
    "tool": "bash",
    "title": "List the workspace",
    "payload": {"command": "ls -la"},
}

TEXT_RE = re.compile(
    r'<text class="(?P<cls>[^"]*)" x="(?P<x>[\d.]+)" y="(?P<y>[\d.]+)"'
    r' textLength="(?P<len>[\d.]+)" clip-path="url\(#(?P<clip>[^)]*)\)">'
    r"(?P<body>.*?)</text>",
    re.S,
)
RECT_RE = re.compile(r'<rect(?P<attrs>[^>]*)/>')
ATTR_RE = re.compile(r'(?P<name>[\w-]+)="(?P<value>[^"]*)"')


def _text_of(body: str) -> str:
    return (
        body.replace("&#160;", " ")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", '"')
        .replace("&#39;", "'")
        .replace("&amp;", "&")
    )


def fix_widths(svg: str) -> str:
    rows: dict[str, list[re.Match[str]]] = defaultdict(list)
    for match in TEXT_RE.finditer(svg):
        rows[match.group("y")].append(match)

    replacements: list[tuple[int, int, str]] = []

    for y, row in rows.items():
        ordered = sorted(row, key=lambda m: float(m.group("x")))
        right_edge = max(float(m.group("x")) + float(m.group("len")) for m in ordered)
        running = 0
        placed: list[tuple[re.Match[str], float, int]] = []
        for match in ordered:
            body = match.group("body")
            cells = cell_len(_text_of(body))
            placed.append((match, float(match.group("x")) + running * CELL, cells))
            running += cells - len(_text_of(body))
        # A row whose extra cells push it past the right edge (status bar, hint
        # line) is moved back as a whole so the gaps between runs stay intact.
        overflow = max(x + cells * CELL for _, x, cells in placed) - right_edge
        shift = overflow if overflow > 0 else 0.0
        for match, x, _cells in placed:
            left = max(0.0, x - shift)
            replacements.append(
                (
                    match.start(),
                    match.end(),
                    # No textLength: rich sizes runs with len(), which squeezes
                    # CJK into one cell. Natural glyph advances + cell-correct
                    # x positions match what the terminal draws.
                    f'<text class="{match.group("cls")}" x="{left:.1f}" y="{y}"'
                    f' clip-path="url(#{match.group("clip")})">{match.group("body")}</text>',
                )
            )

    for start, end, replacement in sorted(replacements, reverse=True):
        svg = svg[:start] + replacement + svg[end:]
    return svg


async def main() -> None:
    fake = FakeClient()
    async with tui(fake, size=(104, 30)) as (app, pilot):
        await app.wait_bootstrap()
        await pilot.pause()
        fake.push(fake.make("permission.requested", {"request": REQUEST}))
        await asyncio.sleep(0.25)
        await pilot.pause()
        out.write_text(fix_widths(app.export_screenshot()), encoding="utf-8")
        print(f"wrote {out}")


asyncio.run(main())
