"""Entry and loading motion for the TUI (``docs/brand/MOTION.md``).

Everything in this module is **pure**: a frame is a function of
``(elapsed_ms, palette, colour depth)``, so a fake clock asserts the animation
frame by frame — the same discipline as :mod:`nini_cli.tui.status_line`.

Two motions live here:

* the cold-start **splash** — the brand mark, the lowercase ``nini`` wordmark
  and one indigo scan line; ≤600 ms, skippable, and never in the way of input;
* the **loading rows** — a small pulsing mark beside ``正在打开 …`` /
  ``加载更早…`` / ``等待模型…`` plus a 1.4 s indigo sweep that only runs while
  something is really in flight.

No fake progress: the splash is time-only, and the loading rows are a loop, not
a percentage.  A real count (an import) keeps its determinate bar elsewhere.
"""

from __future__ import annotations

import math
import os
import sys
from collections.abc import Mapping

from rich.text import Text

from nini_cli.tui import mark_art
from nini_cli.tui import palette as pal

# ------------------------------------------------------------------- timeline
SPLASH_TOTAL_MS = 600
"""Hard cap from MOTION.md: entry never adds input latency."""

MARK_IN_END_MS = 120
WORDMARK_IN_END_MS = 280
SCAN_START_MS = 280
SCAN_END_MS = 460
DISSOLVE_START_MS = 480
REDUCED_TOTAL_MS = 120
"""``NINI_REDUCED_MOTION=1``: one opacity fade, no sweep, no loop."""

FRAME_MS = 60
"""The splash repaints at ~16 fps; 10 frames cover the whole entry."""

WORDMARK = "nini"
"""Lowercase lockup lettering, rendered as half-block art (never a second logo)."""

PULSE_PERIOD_MS = 1200
"""Loading mark: opacity 0.45 → 1 → 0.45 over 1.2 s."""

SWEEP_PERIOD_MS = 1400
"""Loading sweep: one indigo line under the label, 1.4 s per pass."""

PULSE_MIN = 0.45
REDUCED_PULSE = 0.70

FALLBACK_SPLASH = (
    "  ▄▄▄▄▄▄            ▄▄▄▄▄▄",
    "  ██████▄▄▄▄▄▄▄▄▄▄██████",
    "  ██████      •     ██████",
    "  ██████▀▀▀▀▀▀▀▀▀▀██████",
    "  ▀▀▀▀▀▀            ▀▀▀▀▀▀",
)
"""16-colour / no-colour fallback: five lines of Unicode blocks.

Only ``▄█▀`` are painted indigo, the ``•`` is mint, spaces stay the terminal's
own background — no colour escapes are required for it to read.
"""

FALLBACK_LOADING = (
    "  ▄▄▄▄    ▄▄▄▄",
    "  ████▄▄▄▄████",
    "  ████▀•▀▀████",
)
"""The small mark's low-colour twin (three lines, same silhouette)."""

_BOLD_BLOCKS = frozenset("▄█▀▛▜▟▙")
_MINT_DOT = "•"


# ------------------------------------------------------------------ switches
def _env(env: Mapping[str, str] | None) -> Mapping[str, str]:
    return os.environ if env is None else env


def _falsey(raw: str | None) -> bool:
    return (raw or "").strip().lower() in {"0", "false", "no", "off", "disable", "disabled"}


def splash_disabled_by_env(env: Mapping[str, str] | None = None) -> bool:
    """``NINI_SPLASH=0`` (and the usual spellings) turns the entry off."""

    return _falsey(_env(env).get("NINI_SPLASH"))


def running_under_pytest() -> bool:
    """Tests render the UI without the overlay unless they ask for it.

    ``PYTEST_CURRENT_TEST`` is set by pytest itself; the ``sys.modules`` check
    covers code executed from a test helper outside a test call.  Both are
    stable and cheap, and neither makes a production run disable the splash.
    """

    return bool(os.environ.get("PYTEST_CURRENT_TEST")) or "pytest" in sys.modules


def splash_enabled(explicit: bool | None = None, env: Mapping[str, str] | None = None) -> bool:
    """Resolve the splash switch: env off wins, then the explicit flag.

    ``explicit=True`` (a real app or a dedicated test) enables it; ``None``
    means "auto" — on for users, off under pytest so evidence is deterministic.
    """

    if splash_disabled_by_env(env):
        return False
    if explicit is not None:
        return bool(explicit)
    return not running_under_pytest()


def reduced_motion(env: Mapping[str, str] | None = None) -> bool:
    """``NINI_REDUCED_MOTION=1`` (or true/yes/on): fade only, no sweep."""

    raw = (_env(env).get("NINI_REDUCED_MOTION") or "").strip().lower()
    return raw in {"1", "true", "yes", "on", "enable", "enabled"}


def splash_total_ms(*, reduced: bool = False) -> int:
    return REDUCED_TOTAL_MS if reduced else SPLASH_TOTAL_MS


def splash_visible(ms: float, *, reduced: bool = False) -> bool:
    return 0 <= ms < splash_total_ms(reduced=reduced)


def splash_phase(ms: float, *, reduced: bool = False) -> str:
    """``mark`` → ``wordmark`` → ``scan`` → ``hold`` → ``dissolve`` → ``done``."""

    if not splash_visible(ms, reduced=reduced):
        return "done"
    if reduced:
        return "hold"
    if ms < MARK_IN_END_MS:
        return "mark"
    if ms < WORDMARK_IN_END_MS:
        return "wordmark"
    if ms < SCAN_END_MS:
        return "scan"
    if ms < DISSOLVE_START_MS:
        return "hold"
    return "dissolve"


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, value))


def _ease(value: float) -> float:
    """Smoothstep: no hard pop when a frame lands on a phase boundary."""

    value = _clamp(value)
    return value * value * (3 - 2 * value)


def mark_alpha(ms: float, *, reduced: bool = False) -> float:
    total = splash_total_ms(reduced=reduced)
    if not (0 <= ms < total):
        return 0.0
    if reduced:
        return 1.0 if ms < REDUCED_TOTAL_MS else 0.0
    if ms < MARK_IN_END_MS:
        return _ease(ms / MARK_IN_END_MS)
    if ms >= DISSOLVE_START_MS:
        return 1.0 - _ease((ms - DISSOLVE_START_MS) / max(1, total - DISSOLVE_START_MS))
    return 1.0


def wordmark_alpha(ms: float, *, reduced: bool = False) -> float:
    total = splash_total_ms(reduced=reduced)
    if not (0 <= ms < total):
        return 0.0
    if reduced:
        return 1.0
    if ms < MARK_IN_END_MS:
        return 0.0
    if ms < WORDMARK_IN_END_MS:
        return _ease((ms - MARK_IN_END_MS) / (WORDMARK_IN_END_MS - MARK_IN_END_MS))
    if ms >= DISSOLVE_START_MS:
        return 1.0 - _ease((ms - DISSOLVE_START_MS) / max(1, total - DISSOLVE_START_MS))
    return 1.0


def scan_progress(ms: float, *, reduced: bool = False) -> float | None:
    """0 → 1 while the indigo line crosses the wordmark, else ``None``."""

    if reduced or not (SCAN_START_MS <= ms < SCAN_END_MS):
        return None
    return _clamp((ms - SCAN_START_MS) / (SCAN_END_MS - SCAN_START_MS))


def scan_column(ms: float, cells: int, *, reduced: bool = False) -> int | None:
    """The wordmark column the indigo scan line is over right now."""

    progress = scan_progress(ms, reduced=reduced)
    if progress is None or cells <= 0:
        return None
    return min(cells - 1, int(progress * cells))


def pulse_alpha(ms: float, *, reduced: bool = False) -> float:
    """Loading mark opacity: 0.45 → 1 → 0.45, frozen at 70 % for reduced motion."""

    if reduced:
        return REDUCED_PULSE
    phase = (ms % PULSE_PERIOD_MS) / PULSE_PERIOD_MS
    return PULSE_MIN + (1.0 - PULSE_MIN) * (0.5 - 0.5 * math.cos(2 * math.pi * phase))


def sweep_index(ms: float, cells: int, *, reduced: bool = False) -> int:
    """Column of the loading sweep (static mid-line under reduced motion)."""

    if cells <= 0:
        return 0
    if reduced:
        return cells // 2
    return int((ms % SWEEP_PERIOD_MS) / SWEEP_PERIOD_MS * cells) % cells


# ------------------------------------------------------------------- colours
def _rgb(value: str) -> tuple[int, int, int]:
    return (int(value[1:3], 16), int(value[3:5], 16), int(value[5:7], 16))


def blend(colour: str, background: str, alpha: float) -> str:
    """Mix ``colour`` with ``background``; a terminal cannot do real alpha."""

    if alpha >= 0.999:
        return colour
    if alpha <= 0.001:
        return background
    fr, fg, fb = _rgb(colour)
    br, bg, bb = _rgb(background)
    red = round(fr * alpha + br * (1 - alpha))
    green = round(fg * alpha + bg * (1 - alpha))
    blue = round(fb * alpha + bb * (1 - alpha))
    return f"#{red:02x}{green:02x}{blue:02x}"


def _style(colour: str | None, background: str | None = None) -> str:
    if colour is None:
        return ""
    return f"{colour} on {background}" if background else colour


def truecolor_console(console: object | None) -> bool:
    """True only when the terminal really paints 24-bit colour.

    A 256-colour terminal gets the five-line fallback: half-block art rendered
    through a 256-colour quantiser bands badly, while the block mark stays
    legible in 16 colours.  ``NO_COLOR`` disables the art colours entirely.
    """

    if os.environ.get("NO_COLOR"):
        return False
    system = getattr(console, "color_system", None) if console is not None else "truecolor"
    if system is None:
        return False
    return str(system).lower() == "truecolor"


# --------------------------------------------------------------- mark blocks
def mark_rows(
    *,
    theme: str = "dark",
    truecolor: bool = True,
    alpha: float = 1.0,
    splash: bool = True,
) -> list[Text]:
    """The mark, one :class:`Text` per terminal row (already alpha-blended)."""

    palette = pal.PALETTES.get(theme, pal.DARK)
    background = palette.INK
    if not truecolor:
        art = FALLBACK_SPLASH if splash else FALLBACK_LOADING
        faint = blend(palette.FAINT, background, alpha)
        brand = blend(palette.BRAND, background, alpha)
        mint = blend(palette.OK, background, alpha)
        rows: list[Text] = []
        for line in art:
            text = Text()
            for char in line:
                if char == _MINT_DOT:
                    text.append(char, style=mint)
                elif char in _BOLD_BLOCKS:
                    text.append(char, style=brand)
                elif char == " ":
                    text.append(" ")
                else:
                    text.append(char, style=faint)
            rows.append(text)
        return rows

    grid = mark_art.SPLASH_MARK_DARK if theme == "dark" else mark_art.SPLASH_MARK_LIGHT
    if not splash:
        grid = mark_art.LOADING_MARK_DARK if theme == "dark" else mark_art.LOADING_MARK_LIGHT
    rows = []
    for row in grid:
        text = Text()
        for foreground, cell_background in row:
            fore = blend(foreground, background, alpha)
            back = blend(cell_background, background, alpha)
            text.append("▀", style=_style(fore, back))
        rows.append(text)
    return rows


# -------------------------------------------------------------------- splash
def wordmark_rows(
    *, theme: str = "dark", truecolor: bool = True, alpha: float = 1.0
) -> list[Text]:
    """The lockup lettering as half-block rows, faded toward the ink."""

    palette = pal.PALETTES.get(theme, pal.DARK)
    if not truecolor:
        return []
    grid = (
        mark_art.WORDMARK_DARK
        if theme == "dark"
        else mark_art.WORDMARK_LIGHT
    )
    rows: list[Text] = []
    for row in grid:
        text = Text()
        for foreground, cell_background in row:
            fore = blend(foreground, palette.INK, alpha)
            back = blend(cell_background, palette.INK, alpha)
            text.append("▀", style=_style(fore, back))
        rows.append(text)
    return rows


def _fallback_wordmark(scan: int | None, *, alpha: float) -> Text:
    """16-colour terminals: the wordmark as one tracked line of bold letters."""

    palette = pal.DARK
    text = Text()
    for index, char in enumerate(WORDMARK):
        if char == " ":
            text.append("  ")
            continue
        if scan is not None and index == scan:
            colour = palette.BRAND
        else:
            colour = blend(palette.TEXT, palette.INK, alpha)
        text.append(char, style=f"bold {colour}")
        if index != len(WORDMARK) - 1:
            text.append(" ")
    return text


def render_splash(
    ms: float,
    *,
    theme: str = "dark",
    truecolor: bool = True,
    reduced: bool = False,
) -> list[Text]:
    """The complete splash frame (mark, wordmark, one scan line) at ``ms``."""

    if not splash_visible(ms, reduced=reduced):
        return []
    palette = pal.PALETTES.get(theme, pal.DARK)
    lines: list[Text] = list(
        mark_rows(
            theme=theme,
            truecolor=truecolor,
            alpha=mark_alpha(ms, reduced=reduced),
            splash=True,
        )
    )
    lines.append(Text(""))
    progress = scan_progress(ms, reduced=reduced)
    if not truecolor:
        scan = scan_column(ms, len(WORDMARK), reduced=reduced)
        lines.append(
            _fallback_wordmark(scan, alpha=wordmark_alpha(ms, reduced=reduced))
        )
        return lines
    rows = wordmark_rows(
        theme=theme,
        truecolor=True,
        alpha=wordmark_alpha(ms, reduced=reduced),
    )
    if progress is not None:
        column = scan_column(ms, mark_art.WORDMARK_WIDTH, reduced=reduced) or 0
        for row in rows:
            if 0 <= column < len(row.plain):
                row.stylize(f"{palette.BRAND} on {palette.BRAND}", column, column + 1)
    lines.extend(rows)
    return lines


# ------------------------------------------------------------------- loading
def loading_lines(
    kind: str,
    elapsed_ms: float,
    *,
    title: str = "",
    theme: str = "dark",
    truecolor: bool = True,
    reduced: bool = False,
    width: int = 80,
) -> list[Text]:
    """The transcript loading block for ``opening`` / ``earlier`` / ``waiting``.

    A 12-cell pulsing mark, the label on the mark's second row, and one indigo
    sweep underneath.  Text is already truncated to ``width`` so the caller's
    line cache never wraps it.
    """

    if kind == "opening":
        label = _opening_label(title)
    elif kind == "earlier":
        label = _loading_earlier_label()
    elif kind == "waiting":
        label = _waiting_label(elapsed_ms)
    else:  # pragma: no cover - a typo must not blank the pane
        label = title
    palette = pal.PALETTES.get(theme, pal.DARK)
    mark = mark_rows(
        theme=theme,
        truecolor=truecolor,
        alpha=pulse_alpha(elapsed_ms, reduced=reduced),
        splash=False,
    )
    mark_width = mark_art.LOADING_WIDTH if truecolor else max(len(line.plain) for line in mark)
    if width <= mark_width + 6:
        # Too narrow for the mark beside the label: keep the words and the
        # sweep, drop the art.  Nothing wraps or overflows.
        lines = [Text("· " + _truncate(label, max(2, width - 2)), style=palette.DIM)]
        rail = Text("  ")
        cells = max(1, min(18, width - 2))
        position = sweep_index(elapsed_ms, cells, reduced=reduced)
        for index in range(cells):
            near = abs(index - position) <= 1
            rail.append(
                "▁", style=palette.BRAND if near else blend(palette.FAINT, palette.INK, 0.6)
            )
        lines.append(rail)
        return lines
    label_width = max(4, width - mark_width - 3)
    label_text = _truncate(label, label_width)
    lines: list[Text] = []
    for index, row in enumerate(mark):
        line = Text()
        line.append(row)
        if index == 1:
            line.append("  ")
            line.append(label_text, style=pal.DIM)
        lines.append(line)
    rail = Text(" " * (mark_width + 2))
    cells = max(1, min(18, _cells(label_text)))
    position = sweep_index(elapsed_ms, cells, reduced=reduced)
    for index in range(cells):
        near = abs(index - position) <= 1
        rail.append("▁", style=palette.BRAND if near else blend(palette.FAINT, palette.INK, 0.6))
    lines.append(rail)
    return lines


def _opening_label(title: str) -> str:
    from nini_cli.i18n import t

    return t("tui.opening", title=title)


def _loading_earlier_label() -> str:
    from nini_cli.i18n import t

    return t("tui.history.loading")


def _waiting_label(elapsed_ms: float) -> str:
    from nini_cli.i18n import t

    label = t("tui.waiting.model")
    if elapsed_ms >= 8000:
        label += " · " + t("tui.waiting.still")
    return label


def _cells(text: str) -> int:
    from rich.cells import cell_len

    return cell_len(text)


def _truncate(text: str, limit: int) -> str:
    from nini_cli.tui.render import truncate_cells

    return truncate_cells(text, max(4, limit))


__all__ = [
    "FALLBACK_LOADING",
    "FALLBACK_SPLASH",
    "FRAME_MS",
    "PULSE_PERIOD_MS",
    "REDUCED_TOTAL_MS",
    "SPLASH_TOTAL_MS",
    "SWEEP_PERIOD_MS",
    "WORDMARK",
    "blend",
    "loading_lines",
    "mark_alpha",
    "mark_rows",
    "pulse_alpha",
    "reduced_motion",
    "render_splash",
    "running_under_pytest",
    "scan_column",
    "scan_progress",
    "splash_disabled_by_env",
    "splash_enabled",
    "splash_phase",
    "splash_total_ms",
    "splash_visible",
    "sweep_index",
    "truecolor_console",
    "wordmark_alpha",
    "wordmark_rows",
]
