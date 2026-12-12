"""Theme palettes for the Nini TUI.

Two palettes, one discipline: **no decorative colour**.  The dark palette is the
archive look (pure black body, cold-white type); the light palette is paper
warm-white with near-black type.  Only two accents are chromatic in either:

* ``BRAND`` — focus / selection / the current item's bar / emphasised text
  (blue);
* ``OK`` — the single "connected" dot (green).

Warnings and errors stay desaturated so a failed tool call reads as a ledger
annotation, not a slot machine.

Theme resolution (``auto`` reads the terminal):

1. ``NINI_THEME`` (``auto`` | ``dark`` | ``light``) always wins;
2. otherwise ``[appearance].theme`` from ``~/.nini/config.toml``;
3. ``auto`` asks ``COLORFGBG`` (``fg;bg``): a light background index means a
   light terminal.  No terminal hint at all → dark.
4. anything unrecognised falls back to ``auto`` and reports a warning.

The *active* palette is process-wide and read through this module's attributes
(``palette.TEXT``), so rendering code always uses the theme the app resolved.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from dataclasses import dataclass, fields

from rich.theme import Theme

VALID_THEMES = ("auto", "dark", "light")
"""Accepted values for ``NINI_THEME`` / ``[appearance].theme``."""

#: ``COLORFGBG`` background indices that mean "light terminal".  7 is the
#: normal white; 8 is bright black (still dark), 9–15 are bright colours.
_LIGHT_BG_INDICES = frozenset({7, 9, 10, 11, 12, 13, 14, 15})


@dataclass(frozen=True, slots=True)
class Palette:
    """Every colour the TUI may paint, plus the matching Rich markdown theme."""

    name: str

    # --- surfaces -----------------------------------------------------------
    INK: str  # main background
    PANEL: str  # panels / code blocks / prompt
    OVERLAY: str  # modals, command palette, `@` panel
    RULE: str  # dividers, hairlines
    EDGE: str  # box edges, code-block bar
    EDGE_HOVER: str  # legacy hover edge
    EDGE_ACTIVE: str  # legacy active edge
    SIDEBAR: str  # session ledger plate (barely off the page)
    HOVER: str  # row / card under the pointer (one visible step up)
    SCROLL: str  # scrollbar thumb (rest)
    SCROLL_HOVER: str  # scrollbar thumb under the pointer
    SCROLL_ACTIVE: str  # scrollbar thumb while dragging

    # --- type ---------------------------------------------------------------
    TEXT: str  # body
    DIM: str  # secondary
    FAINT: str  # tertiary / metadata

    # --- state accents ------------------------------------------------------
    BRAND: str  # focus, selection, current-item bar
    OK: str  # the connected dot, nothing else
    WARN: str  # desaturated warning
    CONFIRM: str  # confirm-dialog border (a warmer warning)
    ERR: str  # desaturated error

    # --- code ---------------------------------------------------------------
    CODE_TEXT: str
    CODE_STRING: str
    CODE_NUMBER: str
    INLINE_BG: str
    SELECT: str  # current sidebar row
    SELECTION: str  # drag-selected text (a brand tint, never the terminal blue)

    # --- derived aliases (older imports keep working) -----------------------
    @property
    def BODY(self) -> str:
        return self.TEXT

    @property
    def MUTED(self) -> str:
        return self.DIM

    @property
    def SUCCESS(self) -> str:
        return self.OK

    @property
    def DANGER(self) -> str:
        return self.ERR

    def scrim(self) -> str:
        """Modal backdrop: the body colour with alpha (theme-aware)."""

        return f"{self.INK} 55%" if self.name == "dark" else f"{self.TEXT} 18%"

    def markdown_theme(self) -> Theme:
        """A fresh Rich theme instance (Rich consoles may mutate theirs)."""

        return Theme(
            {
                "markdown.paragraph": self.TEXT,
                "markdown.text": self.TEXT,
                "markdown.h1": f"bold {self.BRAND}",
                "markdown.h2": f"bold {self.BRAND}",
                "markdown.h3": f"bold {self.BRAND}",
                "markdown.h4": f"bold {self.BRAND}",
                "markdown.h5": f"bold {self.BRAND}",
                "markdown.h6": f"bold {self.BRAND}",
                "markdown.strong": f"bold {self.BRAND}",
                "markdown.em": f"italic {self.TEXT}",
                "markdown.code": f"{self.CODE_TEXT} on {self.INLINE_BG}",
                "markdown.block_quote": f"italic {self.DIM}",
                "markdown.item.bullet": self.DIM,
                "markdown.item.number": self.DIM,
                "markdown.link": f"underline {self.BRAND}",
                "markdown.link_url": f"underline {self.BRAND}",
                "markdown.hr": self.RULE,
                "markdown.kbd": f"bold {self.BRAND}",
                "markdown.table.header": f"bold {self.BRAND}",
                "markdown.table.border": self.RULE,
            }
        )

    def css_variables(self) -> dict[str, str]:
        """``get_theme_variable_defaults`` payload: ``nini-ink`` → ``#000000``."""

        variables = {
            f"nini-{field.name.lower().replace('_', '-')}": getattr(self, field.name)
            for field in fields(self)
            if field.name != "name"
        }
        variables["nini-scrim"] = self.scrim()
        variables["nini-theme-name"] = self.name
        return variables


DARK = Palette(
    name="dark",
    INK="#000000",  # main background
    PANEL="#0A0A0A",  # panels / code blocks / prompt
    OVERLAY="#12121A",  # modals
    RULE="#1A1A1A",  # dividers, hairlines
    EDGE="#2A2A2A",  # box edges, code-block bar
    EDGE_HOVER="#3A3A3A",
    EDGE_ACTIVE="#5A5A5A",
    SIDEBAR="#080808",  # the ledger sits one shade off the page
    HOVER="#202020",  # pointer feedback: readable next to SELECT, never loud
    SCROLL="#262626",  # scrollbar thumb, at rest (quiet on black)
    SCROLL_HOVER="#4A4A4A",
    SCROLL_ACTIVE="#8A8A8A",  # while dragging: the one time it is a handle
    TEXT="#FFFFFF",  # body — pure white on the black archive page
    DIM="#C8C8C8",  # secondary — readable, never a washed-out grey
    FAINT="#9A9A9A",  # tertiary / metadata (≈7.5:1 on INK)
    BRAND="#5AA2FF",  # focus, selection, current-item bar, emphasised text
    OK="#3DDC97",  # the connected dot, nothing else
    WARN="#C9A227",  # desaturated warning
    CONFIRM="#E8C46A",  # confirm-dialog border
    ERR="#C25B5B",  # desaturated error
    CODE_TEXT="#F0F0F0",
    CODE_STRING="#D8D8D8",
    CODE_NUMBER="#E8E8E8",
    INLINE_BG="#141414",
    SELECT="#1D1D33",  # current sidebar row
    SELECTION="#23234A",  # brand (indigo) at ~30% over the page: never default blue
)

LIGHT = Palette(
    name="light",
    INK="#F4F4F0",  # paper
    PANEL="#FFFFFF",  # panels / code blocks / prompt
    OVERLAY="#FFFFFF",  # modals (on a paper backdrop a white plate reads as paper)
    RULE="#DCDCD6",  # hairlines
    EDGE="#C6C6BE",  # box edges, code-block bar
    EDGE_HOVER="#B0B0A8",
    EDGE_ACTIVE="#8A8A82",
    SIDEBAR="#EFEFEA",  # warm paper, one shade under the page
    HOVER="#E2E2DB",  # pointer feedback on paper
    SCROLL="#D8D8D2",  # scrollbar thumb, at rest
    SCROLL_HOVER="#9A9A9A",
    SCROLL_ACTIVE="#5F5F5F",
    TEXT="#141414",  # body (16.7:1 on INK)
    DIM="#5F5F5F",  # secondary (5.8:1)
    FAINT="#6E6E6E",  # tertiary / metadata (4.6:1)
    BRAND="#4B4BE0",  # indigo (5.6:1 on paper)
    OK="#1F8A5F",  # the connected dot, nothing else
    WARN="#8A6A12",  # warning (4.6:1 on paper)
    CONFIRM="#8A6A12",  # confirm-dialog border
    ERR="#A33A3A",  # error (5.9:1 on paper)
    CODE_TEXT="#1F1F1F",
    CODE_STRING="#3A3A3A",
    CODE_NUMBER="#6A6A6A",
    INLINE_BG="#E8E8E2",
    SELECT="#E4E4F5",  # current sidebar row
    SELECTION="#D9D9F6",  # brand (indigo) at ~20% on paper
)

PALETTES: dict[str, Palette] = {"dark": DARK, "light": LIGHT}

_active: Palette = DARK

_FIELD_NAMES = frozenset(field.name for field in fields(Palette))
_ALIASES = frozenset({"BODY", "MUTED", "SUCCESS", "DANGER"})


def active() -> Palette:
    """The palette the process is currently painting with."""

    return _active


def activate(name: str) -> Palette:
    """Make ``name`` active; unknown names fall back to dark without raising."""

    global _active
    _active = PALETTES.get(name, DARK)
    return _active


def terminal_is_light(env: Mapping[str, str] | None = None) -> bool:
    """Infer the terminal background from ``COLORFGBG`` (``fg;bg``).

    ``COLORFGBG="0;15"`` (black on white) is a light terminal.  Missing or
    malformed values are treated as dark: the archive default.
    """

    env = os.environ if env is None else env
    raw = (env.get("COLORFGBG") or "").strip()
    if not raw:
        return False
    parts = [piece.strip() for piece in raw.split(";")]
    try:
        # The *last* field is the background; some terminals only send two.
        background = int(parts[-1])
    except (ValueError, IndexError):
        return False
    return background in _LIGHT_BG_INDICES


def requested_theme(
    configured: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str | None]:
    """The **requested** mode (``auto`` / ``dark`` / ``light``), before resolution.

    Returns ``(mode, warning)``.  ``NINI_THEME`` beats the config file; an
    unrecognised value (from either source) falls back to ``auto`` and yields a
    human-readable warning instead of raising.  ``auto`` is *not* turned into a
    concrete palette here — :func:`resolve_theme` does that, and the TUI needs
    the requested mode to show what the user chose.
    """

    env = os.environ if env is None else env
    warning: str | None = None
    requested = (env.get("NINI_THEME") or "").strip().lower()
    source = "NINI_THEME"
    if not requested:
        requested = (configured or "auto").strip().lower()
        source = "[appearance].theme"
    if requested not in VALID_THEMES:
        warning = (
            f"{source}: unknown theme {requested!r} (expected auto | dark | light)"
            " — falling back to auto"
        )
        requested = "auto"
    return requested, warning


def resolve_theme(
    configured: str | None = None,
    env: Mapping[str, str] | None = None,
) -> tuple[str, str | None]:
    """Decide ``dark`` / ``light`` for this run.

    Returns ``(name, warning)``.  ``NINI_THEME`` beats the config file; an
    unrecognised value (from either source) falls back to ``auto`` and yields a
    human-readable warning instead of raising.
    """

    env = os.environ if env is None else env
    mode, warning = requested_theme(configured, env)
    if mode == "auto":
        return ("light" if terminal_is_light(env) else "dark"), warning
    return mode, warning


def nini_theme() -> Theme:
    """A fresh Rich theme for the *active* palette."""

    return _active.markdown_theme()


# --- backwards-compatible module attributes ---------------------------------
# ``from nini_cli.tui import palette as pal`` then ``pal.TEXT`` resolves against
# the active palette; ``from ... import TEXT`` would snapshot the dark value at
# import time, so consumers use the module-qualified form instead.
MARKDOWN_THEME = DARK.markdown_theme()
"""Dark theme snapshot (kept for older imports; use :func:`nini_theme`)."""


def __getattr__(name: str) -> str:
    if name in _FIELD_NAMES or name in _ALIASES:
        return str(getattr(_active, name))
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")


__all__ = [
    "DARK",
    "LIGHT",
    "MARKDOWN_THEME",
    "PALETTES",
    "VALID_THEMES",
    "Palette",
    "activate",
    "active",
    "nini_theme",
    "requested_theme",
    "resolve_theme",
    "terminal_is_light",
]
