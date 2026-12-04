"""Entry and loading motion for the TUI (``docs/brand/MOTION.md``).

Everything in this module is **pure**: a frame is a function of
``(elapsed_ms, palette, colour depth)``, so a fake clock asserts the animation
frame by frame — the same discipline as :mod:`nini_cli.tui.status_line`.

Two motions live here:

* the cold-start **splash** — the brand mark, the lowercase ``nini`` wordmark
  and one indigo scan line; **1400 ms by default** (``[appearance] splash_ms`` /
  ``NINI_SPLASH_MS``, 0–5000), skippable, and never in the way of input;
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

from nini_cli.config import SPLASH_MS_DEFAULT, SPLASH_MS_MAX, SPLASH_MS_MIN
from nini_cli.tui import mark_art
from nini_cli.tui import palette as pal

# ------------------------------------------------------------------- timeline
DEFAULT_SPLASH_MS = SPLASH_MS_DEFAULT
"""Default entry length: long enough to actually read the brand mark.

The 2026-12-04 brief raised the entry from 560 ms ("a flash, nobody sees the
logo") to 1.4 s.  The mark is fully opaque from 300 ms to 1250 ms — **950 ms**,
comfortably above the 700 ms floor — while the overlay still runs *beside*
bootstrap, so nothing about input latency changed.
"""

SPLASH_TOTAL_MS = DEFAULT_SPLASH_MS
"""Back-compat alias for the *default* length (the resolved one is per-app)."""

SPLASH_MIN_MS = SPLASH_MS_MIN
"""``0`` disables the entry — same meaning as ``NINI_SPLASH=0``."""

SPLASH_MAX_MS = SPLASH_MS_MAX
"""Upper bound for ``[appearance] splash_ms`` / ``NINI_SPLASH_MS``."""

_REFERENCE_TOTAL_MS = 1400
"""Phase windows below are authored at 1400 ms and scaled to the configured
length, so ``splash_ms = 800`` keeps the same rhythm, just quicker."""

MARK_IN_END_MS = 300
"""Mark fades in 0 → 300 ms, then stays fully opaque."""

WORDMARK_IN_START_MS = 250
WORDMARK_IN_END_MS = 650
"""The wordmark overlaps the mark's fade by 50 ms (250 → 650 ms)."""

SCAN_START_MS = 650
SCAN_END_MS = 1050
"""One indigo stroke crosses the wordmark, 650 → 1050 ms."""

DISSOLVE_START_MS = 1250
"""Hold 1050 → 1250 ms, then dissolve over the last 150 ms."""

REDUCED_TOTAL_MS = 200
"""``NINI_REDUCED_MOTION=1``: one 200 ms fade, no sweep, no loop."""

FRAME_MS = 60
"""The splash repaints at ~16 fps; ~23 frames cover the whole entry."""

SPLASH_MS_ENV = "NINI_SPLASH_MS"
"""Environment override for the entry length (wins over the config file)."""

WORDMARK = "nini"
"""Lowercase lockup lettering, drawn with the terminal font (never a block copy)."""

WORDMARK_TRACKED = " ".join(WORDMARK)
"""One space between letters, so the wordmark reads even at terminal sizes."""

WORDMARK_CELLS = len(WORDMARK_TRACKED)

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


def resolve_splash_ms(
    configured: object | None = None,
    *,
    env: Mapping[str, str] | None = None,
) -> tuple[int, list[str]]:
    """Effective entry length and any warnings: env > config > 1400.

    ``NINI_SPLASH_MS`` wins over ``[appearance] splash_ms`` (the same precedence
    as every other ``NINI_*`` override).  A bad value never raises: it falls
    back to :data:`DEFAULT_SPLASH_MS` (or is clamped into range) and appends one
    warning, matching the tolerant ``[appearance]`` reads in ``config.py``.
    ``0`` means "off" — the app then never pushes the overlay.
    """

    warnings: list[str] = []
    raw = (_env(env).get(SPLASH_MS_ENV) or "").strip()
    if raw:
        try:
            value = int(raw)
        except ValueError:
            warnings.append(
                f"{SPLASH_MS_ENV}={raw!r} is not a number — using {DEFAULT_SPLASH_MS} ms"
            )
            return DEFAULT_SPLASH_MS, warnings
        clamped, changed = _clamp_splash_ms(value)
        if changed:
            warnings.append(
                f"{SPLASH_MS_ENV}={value} is outside {SPLASH_MIN_MS}–{SPLASH_MAX_MS} — "
                f"using {clamped} ms"
            )
        return clamped, warnings
    if configured is None:
        return DEFAULT_SPLASH_MS, warnings
    if isinstance(configured, bool) or not isinstance(configured, int):
        warnings.append(
            f"appearance.splash_ms must be an integer {SPLASH_MIN_MS}–{SPLASH_MAX_MS} — "
            f"using {DEFAULT_SPLASH_MS} ms"
        )
        return DEFAULT_SPLASH_MS, warnings
    clamped, changed = _clamp_splash_ms(configured)
    if changed:
        warnings.append(
            f"appearance.splash_ms={configured} is outside {SPLASH_MIN_MS}–{SPLASH_MAX_MS} — "
            f"using {clamped} ms"
        )
    return clamped, warnings


def _clamp_splash_ms(value: int) -> tuple[int, bool]:
    if value < SPLASH_MIN_MS:
        return SPLASH_MIN_MS, True
    if value > SPLASH_MAX_MS:
        return SPLASH_MAX_MS, True
    return value, False


def _scale(value: int, total_ms: int) -> int:
    """Scale one 1400 ms reference boundary to ``total_ms``."""

    return max(0, round(value * total_ms / _REFERENCE_TOTAL_MS))


def phase_bounds(total_ms: int | None = None) -> tuple[int, int, int, int, int]:
    """``(mark_end, wordmark_start, wordmark_end, scan_end, dissolve_start)``."""

    total = DEFAULT_SPLASH_MS if total_ms is None else total_ms
    return (
        _scale(MARK_IN_END_MS, total),
        _scale(WORDMARK_IN_START_MS, total),
        _scale(WORDMARK_IN_END_MS, total),
        _scale(SCAN_END_MS, total),
        _scale(DISSOLVE_START_MS, total),
    )


def splash_total_ms(*, reduced: bool = False, total_ms: int | None = None) -> int:
    return REDUCED_TOTAL_MS if reduced else (DEFAULT_SPLASH_MS if total_ms is None else total_ms)


def splash_visible(ms: float, *, reduced: bool = False, total_ms: int | None = None) -> bool:
    return 0 <= ms < splash_total_ms(reduced=reduced, total_ms=total_ms)


def splash_phase(ms: float, *, reduced: bool = False, total_ms: int | None = None) -> str:
    """``mark`` → ``wordmark`` → ``scan`` → ``hold`` → ``dissolve`` → ``done``."""

    if not splash_visible(ms, reduced=reduced, total_ms=total_ms):
        return "done"
    if reduced:
        return "hold"
    mark_end, _word_start, word_end, scan_end, dissolve = phase_bounds(total_ms)
    if ms < mark_end:
        return "mark"
    if ms < word_end:
        return "wordmark"
    if ms < scan_end:
        return "scan"
    if ms < dissolve:
        return "hold"
    return "dissolve"


def _clamp(value: float, low: float = 0.0, high: float = 1.0) -> float:
    return max(low, min(high, value))


def _ease(value: float) -> float:
    """Smoothstep: no hard pop when a frame lands on a phase boundary."""

    value = _clamp(value)
    return value * value * (3 - 2 * value)


def _reduced_alpha(ms: float, total: int) -> float:
    """Reduced motion: one 200 ms fade in and out, no sweep, no hold to speak of."""

    half = max(1, total // 2)
    if ms < half:
        return _ease(ms / half)
    return 1.0 - _ease((ms - half) / max(1, total - half))


def mark_alpha(ms: float, *, reduced: bool = False, total_ms: int | None = None) -> float:
    total = splash_total_ms(reduced=reduced, total_ms=total_ms)
    if not (0 <= ms < total):
        return 0.0
    if reduced:
        return _reduced_alpha(ms, total)
    mark_end, _word_start, _word_end, _scan_end, dissolve = phase_bounds(total_ms)
    if ms < mark_end:
        return _ease(ms / max(1, mark_end))
    if ms >= dissolve:
        return 1.0 - _ease((ms - dissolve) / max(1, total - dissolve))
    return 1.0


def wordmark_alpha(ms: float, *, reduced: bool = False, total_ms: int | None = None) -> float:
    total = splash_total_ms(reduced=reduced, total_ms=total_ms)
    if not (0 <= ms < total):
        return 0.0
    if reduced:
        return _reduced_alpha(ms, total)
    _mark_end, word_start, word_end, _scan_end, dissolve = phase_bounds(total_ms)
    if ms < word_start:
        return 0.0
    if ms < word_end:
        return _ease((ms - word_start) / max(1, word_end - word_start))
    if ms >= dissolve:
        return 1.0 - _ease((ms - dissolve) / max(1, total - dissolve))
    return 1.0


def scan_progress(ms: float, *, reduced: bool = False, total_ms: int | None = None) -> float | None:
    """0 → 1 while the indigo line crosses the wordmark, else ``None``."""

    if reduced:
        return None
    _mark_end, _word_start, word_end, scan_end, _dissolve = phase_bounds(total_ms)
    if not (word_end <= ms < scan_end):
        return None
    return _clamp((ms - word_end) / max(1, scan_end - word_end))


def scan_column(
    ms: float, cells: int, *, reduced: bool = False, total_ms: int | None = None
) -> int | None:
    """The wordmark column the indigo scan line is over right now."""

    progress = scan_progress(ms, reduced=reduced, total_ms=total_ms)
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
def wordmark_text(
    ms: float,
    *,
    theme: str = "dark",
    reduced: bool = False,
    total_ms: int | None = None,
) -> Text:
    """The wordmark as terminal text: bold ``n i n i`` (never a raster copy).

    A raster copy of the lockup at 28–36 columns showed its ~2.07:1 crop as
    blocky letter fragments; the terminal's own font keeps the wordmark crisp
    and cannot be stretched.
    """

    palette = pal.PALETTES.get(theme, pal.DARK)
    alpha = wordmark_alpha(ms, reduced=reduced, total_ms=total_ms)
    color = blend(palette.TEXT, palette.INK, alpha)
    return Text(WORDMARK_TRACKED, style=f"bold {color}")


def scan_rail(
    ms: float,
    *,
    theme: str = "dark",
    reduced: bool = False,
    total_ms: int | None = None,
) -> Text | None:
    """One indigo vertical stroke sweeping under the wordmark.

    It is drawn under the text (not over it) so the scan never hides a letter;
    the row is reserved even outside the window to avoid a vertical jump.
    """

    palette = pal.PALETTES.get(theme, pal.DARK)
    progress = scan_progress(ms, reduced=reduced, total_ms=total_ms)
    if progress is None:
        return None
    column = scan_column(ms, WORDMARK_CELLS, reduced=reduced, total_ms=total_ms) or 0
    return Text(
        " " * column + "▏" + " " * (WORDMARK_CELLS - column - 1),
        style=f"bold {palette.BRAND}",
    )


def render_splash(
    ms: float,
    *,
    theme: str = "dark",
    truecolor: bool = True,
    reduced: bool = False,
    total_ms: int | None = None,
) -> list[Text]:
    """The complete splash frame (mark, wordmark, one scan line) at ``ms``."""

    if not splash_visible(ms, reduced=reduced, total_ms=total_ms):
        return []
    lines: list[Text] = list(
        mark_rows(
            theme=theme,
            truecolor=truecolor,
            alpha=mark_alpha(ms, reduced=reduced, total_ms=total_ms),
            splash=True,
        )
    )
    lines.append(Text(""))
    lines.append(wordmark_text(ms, theme=theme, reduced=reduced, total_ms=total_ms))
    # The rail row is reserved even outside the scan window so the overlay
    # never shifts vertically when the sweep starts or ends.
    lines.append(scan_rail(ms, theme=theme, reduced=reduced, total_ms=total_ms) or Text(""))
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
    "DEFAULT_SPLASH_MS",
    "FALLBACK_LOADING",
    "FALLBACK_SPLASH",
    "FRAME_MS",
    "PULSE_PERIOD_MS",
    "REDUCED_TOTAL_MS",
    "SPLASH_MAX_MS",
    "SPLASH_MIN_MS",
    "SPLASH_MS_ENV",
    "SPLASH_TOTAL_MS",
    "SWEEP_PERIOD_MS",
    "WORDMARK",
    "blend",
    "loading_lines",
    "mark_alpha",
    "mark_rows",
    "phase_bounds",
    "pulse_alpha",
    "reduced_motion",
    "render_splash",
    "resolve_splash_ms",
    "running_under_pytest",
    "scan_column",
    "scan_progress",
    "scan_rail",
    "splash_disabled_by_env",
    "splash_enabled",
    "splash_phase",
    "splash_total_ms",
    "splash_visible",
    "sweep_index",
    "truecolor_console",
    "wordmark_alpha",
    "wordmark_text",
    "WORDMARK_CELLS",
    "WORDMARK_TRACKED",
]
