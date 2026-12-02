"""Shared SVG post-processing for the TUI screenshot scripts.

Textual's SVG export sizes every run with ``len(text)``, but a terminal lays a
CJK glyph out in **two** cells. The export therefore squeezes ``会话`` into two
cells and lets the following run overlap it. :func:`fix_widths` re-measures each
run with :func:`rich.cells.cell_len` and shifts the runs (and the rects on those
rows) that follow, which is what a real terminal shows. Nothing else is touched.
"""

from __future__ import annotations

import re
from collections import defaultdict

from rich.cells import cell_len

CELL = 12.2

TEXT_RE = re.compile(
    r'<text class="(?P<cls>[^"]*)" x="(?P<x>[\d.]+)" y="(?P<y>[\d.]+)"'
    r' textLength="(?P<len>[\d.]+)" clip-path="url\(#(?P<clip>[^)]*)\)">'
    r"(?P<body>.*?)</text>",
    re.S,
)
RECT_RE = re.compile(r"<rect(?P<attrs>[^>]*)/>")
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
