"""Archive palette for the Nini TUI.

One rule: **no decorative colour**.  Pure black body, very deep grey panels,
cold-white type, and one colour per *state*, never per taste.

Only two accents are allowed to be chromatic:

* ``BRAND`` — focus / selection / the current item's bar (indigo);
* ``OK`` — the single "connected" dot (mint).

Warnings and errors are deliberately desaturated so a failed tool call reads as
a ledger annotation, not a slot machine.
"""

from __future__ import annotations

from rich.theme import Theme

# --- surfaces ---------------------------------------------------------------
INK = "#000000"  # main background
PANEL = "#0A0A0A"  # panels / code blocks / prompt
RULE = "#1A1A1A"  # dividers, hairlines
EDGE = "#2A2A2A"  # box edges, code-block bar

# --- type -------------------------------------------------------------------
TEXT = "#E0E0E0"  # body (15.9:1 on INK)
DIM = "#8A8A8A"  # secondary
FAINT = "#5A5A5A"  # tertiary / metadata

# --- state accents ----------------------------------------------------------
BRAND = "#5B5BF5"  # focus, selection, current-item bar
OK = "#3DDC97"  # the connected dot, nothing else
WARN = "#C9A227"  # desaturated warning
ERR = "#C25B5B"  # desaturated error

# --- code -------------------------------------------------------------------
CODE_TEXT = "#D6D6D6"
INLINE_BG = "#141414"
SELECT = "#1D1D33"  # current sidebar row

# --- backwards-compatible aliases (older imports keep working) --------------
BODY = TEXT
MUTED = DIM
SUCCESS = OK
DANGER = ERR

MARKDOWN_THEME = Theme(
    {
        "markdown.paragraph": TEXT,
        "markdown.text": TEXT,
        "markdown.h1": f"bold {TEXT}",
        "markdown.h2": f"bold {TEXT}",
        "markdown.h3": f"bold {TEXT}",
        "markdown.h4": f"bold {DIM}",
        "markdown.h5": f"bold {DIM}",
        "markdown.h6": f"bold {DIM}",
        "markdown.strong": f"bold {TEXT}",
        "markdown.em": f"italic {TEXT}",
        "markdown.code": f"{CODE_TEXT} on {INLINE_BG}",
        "markdown.block_quote": f"italic {DIM}",
        "markdown.item.bullet": DIM,
        "markdown.item.number": DIM,
        "markdown.link": f"underline {TEXT}",
        "markdown.link_url": f"underline {TEXT}",
        "markdown.hr": RULE,
        "markdown.kbd": f"bold {TEXT}",
        "markdown.table.header": f"bold {TEXT}",
        "markdown.table.border": RULE,
    }
)


def nini_theme() -> Theme:
    """A fresh theme instance (Rich consoles may mutate theirs)."""

    return Theme(MARKDOWN_THEME.styles)


__all__ = [
    "BODY",
    "BRAND",
    "CODE_TEXT",
    "DANGER",
    "DIM",
    "EDGE",
    "ERR",
    "FAINT",
    "INK",
    "INLINE_BG",
    "MARKDOWN_THEME",
    "MUTED",
    "OK",
    "PANEL",
    "RULE",
    "SELECT",
    "SUCCESS",
    "TEXT",
    "WARN",
    "nini_theme",
]
