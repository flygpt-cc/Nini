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


def _needs_shift(ordered: list[re.Match[str]]) -> bool:
    """Does this run still sit at its ``len(text)`` column?

    Textual's exporter has changed over time: newer versions lay the runs out in
    **cells** but still write ``textLength = len(text) * CELL``, so dropping the
    attribute is enough.  Older ones placed the runs by ``len`` too, and then
    every run after a CJK run has to be shifted.  Tell the two apart: under the
    cell-correct layout no run can start before the previous run's cell extent
    (that would mean it was measured in characters).
    """

    previous: re.Match[str] | None = None
    for match in ordered:
        if previous is not None:
            gap = (
                float(match.group("x"))
                - float(previous.group("x"))
                - cell_len(_text_of(previous.group("body"))) * CELL
            )
            if gap < -CELL * 0.6:
                return True
        previous = match
    return False


def fix_widths(svg: str) -> str:
    rows: dict[str, list[re.Match[str]]] = defaultdict(list)
    for match in TEXT_RE.finditer(svg):
        rows[match.group("y")].append(match)

    replacements: list[tuple[int, int, str]] = []

    for y, row in rows.items():
        ordered = sorted(row, key=lambda m: float(m.group("x")))
        right_edge = max(float(m.group("x")) + float(m.group("len")) for m in ordered)
        shift_runs = _needs_shift(ordered)
        running = 0
        placed: list[tuple[re.Match[str], float, int]] = []
        for match in ordered:
            body = match.group("body")
            cells = cell_len(_text_of(body))
            placed.append((match, float(match.group("x")) + running * CELL, cells))
            if shift_runs:
                running += cells - len(_text_of(body))
        # A left-aligned row (status bar, hint line) whose extra cells push it
        # past the right edge is moved back as a whole so the gaps between runs
        # stay intact.  Rows that start inside a pane (the prompt, the approval
        # bar) must stay on their pane's left edge — shifting those would paint
        # them over the sidebar, so they are only widened in place.
        overflow = max(x + cells * CELL for _, x, cells in placed) - right_edge
        starts_at_left = min(x for _, x, _ in placed) < CELL / 2
        shift = overflow if overflow > 0 and starts_at_left else 0.0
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
