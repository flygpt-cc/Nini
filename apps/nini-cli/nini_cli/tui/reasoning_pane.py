"""Pure layout for the fixed reasoning pane above the prompt.

The transcript must not reflow while a model step streams: every delta of a
reasoning part used to rewrite rows *inside* the transcript, so a long thought
dragged the reading position under the reader's eyes.  The live thought now
paints into a window that is always :data:`PANE_LINES` rows tall and lives
outside the transcript, which makes the transcript's height a function of
messages and tool blocks only — never of how much text the model is thinking.

Everything here is a pure function of ``(text, step, running, progress)`` so
the widget can stay dumb and a test needs no terminal.  Nothing in this module
emits ANSI: the crossfade is simulated by *holding* rows and blanking them
(terminal "brightness" is not portable), which is also why the window keeps a
constant number of rows through the transition.
"""

from __future__ import annotations

PANE_LINES = 5
"""Rows the reasoning window always occupies (blank rows included)."""

CROSSFADE_MS = 200
"""Step-switch transition length; driven by the app's existing motion tick."""


def pane_lines(text: str, max_lines: int = PANE_LINES) -> list[str]:
    """The **tail** of ``text`` in exactly ``max_lines`` rows.

    Short text is top-padded with empty rows rather than bottom-padded: the
    newest thought sits on the last row (closest to the prompt), and the row
    count never depends on how many lines the step has produced so far.
    """

    count = max(1, int(max_lines))
    lines = (text or "").splitlines()
    if len(lines) > count:
        lines = lines[-count:]
    if len(lines) < count:
        lines = [""] * (count - len(lines)) + lines
    return lines


def pane_title(step: int | None, running: bool) -> str | None:
    """``▸ 推理 · 第 N 步`` while a step streams; ``None`` when idle."""

    if not running:
        return None
    number = max(1, int(step or 1))
    return f"▸ 推理 · 第 {number} 步"


def crossfade(
    previous: str,
    current: str,
    progress: float,
    *,
    max_lines: int = PANE_LINES,
) -> list[str]:
    """Blend two steps without changing the row count.

    ``progress < 0.5`` keeps the previous step's tail and fades it out by
    blanking its oldest rows (a placeholder, not an escape sequence); from
    ``0.5`` on the new step's tail is fully painted.  Both halves return
    exactly ``max_lines`` rows, so the caller never reflows mid-transition.
    """

    amount = 0.0 if progress < 0.0 else 1.0 if progress > 1.0 else float(progress)
    if amount < 0.5:
        lines = pane_lines(previous, max_lines)
        # 5 visible rows at 0.0 → 1 at ~0.5; the *tail* is what stays.
        keep = max(1, round(max_lines * (1.0 - amount * 2.0)))
        return [""] * (max_lines - keep) + lines[max_lines - keep :]
    return pane_lines(current, max_lines)


__all__ = ["CROSSFADE_MS", "PANE_LINES", "crossfade", "pane_lines", "pane_title"]
