"""The one-line turn status: spinner, progress bar and segment layout.

Contract §1.6.1 ("运行态要有生命感").  Everything here is **pure**: the line is
a function of ``(state, phase, elapsed_ms, steps, frame)`` only, with no timer
and no Textual widget, so a fake clock can assert the animation frame by frame.

The line is **turn level**, never per step (§N98: 「不需要单步的进行状态」).  While
a turn runs it says exactly one of two coarse things — both in brand ink, both
bold, one cell of glyph:

* ``⠃ 模型输出中`` — ``streaming``: a message is producing text (after the first
  ``part.delta``, before its ``message.completed``).  Two braille dots alternate
  every :data:`STREAM_FRAME_MS` (300 ms, 2 frames).
* ``⠋ 回合进行中`` — ``running``: the turn is alive (after ``turn.started``,
  before ``turn.finished``) but no text is streaming.  The single braille cell
  rotates through :data:`nini_cli.tui.motion.FRAMES` at 125 ms/frame.

Layout while a turn runs (one row, never wrapped)::

    ⠋ 回合进行中  ▰▰▱▱▱▱  Build · DeepSeek V4.1 Flash · deepseek-mainland  esc 中断

The head (glyph + what is happening) is left aligned, the tail (progress bar,
model tag, key hints) is right aligned.  When the row is too narrow the
segments degrade in a fixed order — see :func:`compose_status_line` — so the
phase text and ``esc 中断`` survive longest and nothing is ever clipped by the
terminal (which would wrap the row and push the composer down).

Finished turns get a single line and no bar or hints::

    ✓ 完成 · 18.4s · 5 步
"""

from __future__ import annotations

from dataclasses import dataclass

from rich.cells import cell_len
from rich.text import Text

from nini_cli.i18n import t
from nini_cli.tui import motion
from nini_cli.tui import palette as pal

SPINNER_FRAMES = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
"""Braille spinner: 10 frames, one per 100 ms tick (10 fps)."""

FRAME_MS = 100
"""One animation frame — the status timer ticks at exactly this interval."""

STATIC_MARK = "●"
"""The non-TTY / ``TERM=dumb`` mark: no animation, no control characters."""

STREAM_FRAMES = ("⠃", "⠘")
"""``streaming`` mark: two braille dots alternating (left pair ⇄ right pair)."""

STREAM_FRAME_MS = 300
"""One ``streaming`` frame — 2 frames per 600 ms beat, well below the 1 s tick."""

RUNNING_PHASE = "running"
STREAMING_PHASE = "streaming"
TURN_PHASES = frozenset({RUNNING_PHASE, STREAMING_PHASE})
"""The two mutually exclusive coarse states of a live turn (§N98)."""

BAR_CELLS = 6
BAR_FILLED = "▰"
BAR_EMPTY = "▱"
SWEEP_FRAMES_PER_CELL = 3
"""Indeterminate bar: one cell every 3 frames (300 ms), never a fake percent."""

GAP = "  "
"""Minimum gap between the head and the right-aligned tail."""

RUNNING_STATES = frozenset({"thinking", "tool", "generating"})
FINAL_STATES = frozenset(
    {"completed", "aborted", "error", "empty", "max_iterations", "checkpoint_exhausted"}
)


@dataclass(frozen=True, slots=True)
class StatusKeys:
    """Real key bindings, so a hint can never advertise a key that does nothing."""

    interrupt: str = "esc"
    priority: str = "alt+enter"
    queue: str = "ctrl+x q"


# ------------------------------------------------------------------ primitives
def spinner_glyph(frame: int) -> str:
    """``frame`` 0 → ``⠋``; the sequence loops every 10 frames (~1 s)."""

    return SPINNER_FRAMES[max(0, int(frame)) % len(SPINNER_FRAMES)]


def stream_glyph(elapsed_ms: int) -> str:
    """``streaming`` mark for ``elapsed_ms``: two dots, 2 frames × 300 ms."""

    return STREAM_FRAMES[max(0, int(elapsed_ms)) // STREAM_FRAME_MS % len(STREAM_FRAMES)]


def turn_mark(phase: str, *, elapsed_ms: int = 0, animate: bool = True) -> str:
    """The one-cell mark for a live turn, or :data:`STATIC_MARK` off a terminal.

    ``running`` rotates :data:`nini_cli.tui.motion.FRAMES` at 125 ms/frame (the
    app's existing 100 ms tick samples it); ``streaming`` alternates the two
    braille dots every 300 ms.  Both are one cell wide, so the glyph swaps in
    place and the row never reflows between the two states.
    """

    if not animate:
        return STATIC_MARK
    ms = max(0, int(elapsed_ms))
    if phase == STREAMING_PHASE:
        return stream_glyph(ms)
    return motion.frame(ms // motion.FRAME_MS)


def turn_phase_text(phase: str) -> str:
    """The words next to the mark: ``回合进行中`` / ``模型输出中``."""

    if phase == STREAMING_PHASE:
        return t("tui.turn.streaming")
    if phase == RUNNING_PHASE:
        return t("tui.turn.running")
    return ""


def resolve_phase(state: str, phase: str = "") -> str:
    """The explicit phase, else the one implied by the store's fine state.

    ``generating`` means "a text part is streaming", so a caller that only knows
    the §N95 state still gets the right coarse mark; every other running state is
    ``running``.  Non-running states have no phase at all.
    """

    if phase in TURN_PHASES:
        return phase
    if state == "generating":
        return STREAMING_PHASE
    if state in RUNNING_STATES:
        return RUNNING_PHASE
    return ""


def progress_cells(
    *,
    steps: int = 0,
    max_iterations: int | None = None,
    frame: int = 0,
) -> str:
    """Six cells — determinate when the tool-round budget is known.

    * known budget: ``steps / max_iterations`` cells filled (never a percentage
      that the data cannot back up, and never zero once a step has landed);
    * unknown budget: a two-cell window sweeping right one cell every 3 frames.

    A full bar means the budget really is spent — no invented progress.
    """

    if isinstance(max_iterations, int) and not isinstance(max_iterations, bool):
        if max_iterations > 0:
            done = max(0, min(int(steps), max_iterations))
            # No step yet means an empty bar; any step at all means at least one
            # lit cell (a 3/32 budget would otherwise look frozen at zero), and
            # a full bar only when the budget is really spent.
            filled = 0
            if done > 0:
                filled = max(1, min(BAR_CELLS, round(done * BAR_CELLS / max_iterations)))
            return BAR_FILLED * filled + BAR_EMPTY * (BAR_CELLS - filled)
    start = (max(0, int(frame)) // SWEEP_FRAMES_PER_CELL) % BAR_CELLS
    cells = [BAR_EMPTY] * BAR_CELLS
    cells[start] = BAR_FILLED
    cells[(start + 1) % BAR_CELLS] = BAR_FILLED
    return "".join(cells)


def clip(text: str, width: int) -> str:
    """Cut to ``width`` cells with a trailing ``…`` (CJK safe, never pads)."""

    if width <= 0:
        return ""
    if cell_len(text) <= width:
        return text
    if width == 1:
        return "…"
    out: list[str] = []
    used = 0
    for char in text:
        step = cell_len(char)
        if used + step > width - 1:
            break
        out.append(char)
        used += step
    return "".join(out).rstrip() + "…"


# ---------------------------------------------------------------------- pieces
def _seconds(elapsed_ms: int) -> int:
    return max(0, int(elapsed_ms)) // 1000


def _one_decimal(elapsed_ms: int) -> str:
    return f"{max(0, int(elapsed_ms)) / 1000:.1f}"


def phase_text(
    *,
    state: str,
    tool: str = "",
    elapsed_ms: int = 0,
    steps: int = 0,
    error: str = "",
    continuations: int = 0,
    budget_hit: str = "",
) -> str:
    """The words after the glyph — one per contract state.

    The live states are **not** rendered from here any more: §N98 collapses them
    into the two coarse phrases (``turn_phase_text``) before the row is built, so
    the ``thinking`` / ``tool`` / ``generating`` branches below are only the
    per-state vocabulary a finished line never reaches.
    """

    if state == "thinking":
        return t("tui.turn.thinkingSecs", seconds=_seconds(elapsed_ms))
    if state == "tool":
        return t(
            "tui.turn.tool",
            tool=tool or "tool",
            seconds=_seconds(elapsed_ms),
        )
    if state == "generating":
        return t("tui.turn.generating", seconds=_seconds(elapsed_ms))
    if state == "completed":
        return t(
            "tui.turn.completed",
            seconds=_one_decimal(elapsed_ms),
            steps=max(0, int(steps)),
        )
    if state == "aborted":
        return t("tui.turn.aborted")
    if state == "error":
        detail = " ".join(str(error or "").split())
        return t("tui.turn.error", detail=clip(detail, 48) or t("tui.unknownError"))
    if state == "empty":
        return t("tui.turn.empty")
    if state == "max_iterations":
        return t("tui.turn.maxIterations", steps=max(0, int(steps)) or 32)
    if state == "checkpoint_exhausted":
        # Contract §34: the turn paused on purpose. Name the *actual* budget —
        # blaming the continuation cap when a token/time budget fired is the
        # reported defect. `continuations == 0` must never read "已自动继续 0 次".
        if budget_hit == "tokens":
            return t("tui.turn.budgetTokens")
        if budget_hit == "seconds":
            return t("tui.turn.budgetSeconds")
        if int(continuations) > 0:
            return t("tui.turn.checkpointExhausted", count=int(continuations))
        return t("tui.turn.checkpointExhaustedPlain")
    return ""


def _checkpoint_tail(*, budget_hit: str = "", continuations: int = 0, key: str = "enter") -> str:
    """Contract §34: the right-aligned action under a paused turn.

    It must name the same limit the body named — "已达自动继续上限" next to a token
    budget hit is exactly the confusion that was reported.
    """
    if budget_hit == "tokens":
        return t("tui.checkpoint.budgetTokensTail", key=key)
    if budget_hit == "seconds":
        return t("tui.checkpoint.budgetSecondsTail", key=key)
    if int(continuations) > 0:
        return t("tui.checkpoint.exhaustedTail", key=key)
    return t("tui.checkpoint.plainTail", key=key)


def _glyph(state: str, frame: int, faded: bool) -> tuple[str, str]:
    if state in RUNNING_STATES:
        # Running turns use ``turn_mark`` (called from ``compose_status_line``);
        # this branch is only the pre-phase fallback used by older callers.
        return motion.frame(frame), pal.FAINT if faded else pal.BRAND
    if state == "completed":
        return "✓", pal.FAINT if faded else pal.OK
    if state in {"aborted", "max_iterations"}:
        return "■" if state == "aborted" else "!", pal.FAINT if faded else pal.WARN
    if state == "checkpoint_exhausted":
        # A pause, not a failure: the turn is waiting for the human.
        return "⏸", pal.FAINT if faded else pal.WARN
    if state in {"error", "empty"}:
        return "!", pal.FAINT if faded else pal.ERR
    return "·", pal.FAINT


def live_ink() -> str:
    """The two live states are the loudest thing on the row: brand ink + bold.

    A function (not a module constant) because :mod:`nini_cli.tui.palette`
    resolves ``BRAND`` per paint — a frozen string would keep the dark theme's
    indigo after a switch to the paper palette.
    """

    return f"bold {pal.BRAND}"


def _body_style(state: str, faded: bool) -> str:
    if faded:
        return pal.FAINT
    if state in RUNNING_STATES:
        return live_ink()
    if state in {"error", "empty"}:
        return pal.ERR
    if state in {"aborted", "max_iterations"}:
        return pal.WARN
    if state == "checkpoint_exhausted":
        return pal.WARN
    return pal.DIM


def model_tag(model: str, provider: str) -> str:
    """``Build · DeepSeek V4.1 Flash · deepseek-mainland`` (provider optional)."""

    model = " ".join(str(model or "").split())
    provider = " ".join(str(provider or "").split())
    if not model:
        return ""
    tag = f"{t('tui.status.build')} · {model}"
    if provider and provider != model:
        tag += f" · {provider}"
    return tag


def _tag_variants(tag: str) -> list[str]:
    """Full → provider dropped → model clipped → no tag (the drop order)."""

    if not tag:
        return [""]
    variants = [tag]
    parts = tag.split(" · ")
    if len(parts) > 2:
        variants.append(" · ".join(parts[:2]))  # provider truncated away first
    base = parts[0] + " · " + clip(parts[1], 18) if len(parts) > 1 else tag
    if base not in variants:
        variants.append(base)  # model itself clipped, still recognisable
    variants.append("")
    return variants


def _hint_variants(queue_len: int, keys: StatusKeys) -> list[str]:
    """Full → queue key → jump-the-queue key → interrupt only → none."""

    interrupt = t("tui.status.interrupt", key=keys.interrupt)
    queue = t("tui.status.queue", key=keys.queue)
    priority = t("tui.status.priority", key=keys.priority)
    variants: list[str] = []
    if queue_len > 0:
        variants.append(" · ".join((interrupt, queue, priority)))
    variants.append(" · ".join((interrupt, queue)))
    if queue_len > 0:
        variants.append(" · ".join((interrupt, priority)))
    variants.append(interrupt)
    variants.append("")
    seen: list[str] = []
    for item in variants:
        if item not in seen:
            seen.append(item)
    return seen


def _bar_text(cells: str) -> Text:
    text = Text()
    for char in cells:
        text.append(char, style=pal.FAINT if char == BAR_EMPTY else pal.BRAND)
    return text


def _tail_width(text: Text) -> int:
    return cell_len(text.plain)


def _assemble(
    *,
    glyph: str,
    glyph_style: str,
    body: str,
    body_style: str,
    tail: list[Text],
    width: int,
    loop_chip: str = "",
) -> Text | None:
    """Head + right-aligned tail, or ``None`` when it does not fit.

    ``loop_chip`` is the `/loop` prefix (``⏳ 托管 3/30 · 0→1``) — part of the
    head, so the width budget and the drop order include it.
    """

    chip = loop_chip.strip()
    head_width = (cell_len(chip) + 1 if chip else 0) + 1 + 1 + cell_len(body)
    tail_width = sum(_tail_width(item) for item in tail)
    tail_width += len(GAP) * max(0, len(tail) - 1)

    if not tail:
        if head_width > width:
            return None
        text = Text()
        if chip:
            text.append(chip, style=pal.DIM)
            text.append(" ")
        text.append(glyph, style=glyph_style)
        text.append(" ")
        text.append(body, style=body_style)
        return text

    gap = width - head_width - tail_width
    if gap < len(GAP):
        return None

    text = Text()
    if chip:
        text.append(chip, style=pal.DIM)
        text.append(" ")
    text.append(glyph, style=glyph_style)
    text.append(" ")
    text.append(body, style=body_style)
    text.append(" " * gap)
    for index, item in enumerate(tail):
        if index:
            text.append(GAP)
        text.append_text(item)
    return text


def _finished_line(
    *,
    glyph: str,
    glyph_style: str,
    body: str,
    body_style: str,
    width: int,
    tail: Text | None = None,
    loop_chip: str = "",
) -> Text:
    """A finished turn: ``✓ 完成 · 18.4s · 5 步`` — no bar, no hints.

    Contract §34 adds one exception: a turn that stopped at the continuation
    cap carries a right-aligned action hint (``已达自动继续上限 · enter 继续``).
    The hint drops before the body is clipped, so a narrow terminal still says
    what happened.
    """

    text = Text()
    chip = loop_chip.strip()
    if chip:
        text.append(chip, style=pal.DIM)
        text.append(" ")
    text.append(glyph, style=glyph_style)
    text.append(" ")
    text.append(body, style=body_style)
    if tail is not None and cell_len(tail.plain):
        gap = width - cell_len(text.plain) - cell_len(tail.plain)
        if gap >= len(GAP):
            text.append(" " * gap)
            text.append_text(tail)
    if cell_len(text.plain) > width:
        text.truncate(width)
    return text


# ----------------------------------------------------------------------- line
def compose_status_line(
    *,
    state: str,
    width: int,
    frame: int = 0,
    elapsed_ms: int = 0,
    steps: int = 0,
    tool: str = "",
    model: str = "",
    provider: str = "",
    queue_len: int = 0,
    max_iterations: int | None = None,
    error: str = "",
    faded: bool = False,
    keys: StatusKeys | None = None,
    continuations: int = 0,
    continue_key: str = "enter",
    budget_hit: str = "",
    phase: str = "",
    animate: bool | None = None,
    loop_chip: str = "",
) -> Text:
    """Build the one status row for ``state`` at ``width`` cells.

    Deterministic: same inputs → same ``Text`` (the animation is ``elapsed_ms`` /
    ``frame``).  A live turn gets one of the two coarse states (§N98): ``phase``
    is ``"streaming" | "running"`` (an empty string falls back to the state's
    implication — ``generating`` → streaming, everything else running).

    ``animate=False`` (a pipe, ``TERM=dumb``) paints the static :data:`STATIC_MARK`
    instead of a braille frame; ``None`` asks :func:`nini_cli.tui.motion.tty_enabled`
    — the app leaves it ``None`` so the decision is taken per paint, and tests
    drive it explicitly.

    Idle / unknown states return an empty ``Text`` (the row is blank, saving a
    row of chrome in the composer).
    """

    width = max(1, int(width))
    if state not in RUNNING_STATES and state not in FINAL_STATES:
        return Text("")

    keys = keys or StatusKeys()
    glyph, glyph_style = _glyph(state, frame, faded)
    body = phase_text(
        state=state,
        tool=tool,
        elapsed_ms=elapsed_ms,
        steps=steps,
        error=error,
        continuations=continuations,
        budget_hit=budget_hit,
    )
    body_style = _body_style(state, faded)

    if state in RUNNING_STATES:
        # §N98: turn level, never per step.  The glyph is one cell wide in both
        # states, so the two swap in place without reflow or flicker.
        live_phase = resolve_phase(state, phase)
        glyph = turn_mark(
            live_phase,
            elapsed_ms=elapsed_ms or max(0, int(frame)) * FRAME_MS,
            animate=motion.tty_enabled() if animate is None else bool(animate),
        )
        glyph_style = pal.FAINT if faded else live_ink()
        body = turn_phase_text(live_phase)

    if state not in RUNNING_STATES:
        tail: Text | None = None
        if state == "checkpoint_exhausted":
            # The action is the point of this line: right-aligned so it reads as
            # "the app is waiting for you", never as another failure notice.
            # Contract §34: the tail names the same budget the body just named.
            tail = Text(
                _checkpoint_tail(
                    budget_hit=budget_hit,
                    continuations=continuations,
                    key=continue_key or "enter",
                ),
                style=pal.FAINT if faded else pal.WARN,
            )
        return _finished_line(
            glyph=glyph,
            glyph_style=glyph_style,
            body=body,
            body_style=body_style,
            width=width,
            tail=tail,
            loop_chip=loop_chip,
        )

    bar = _bar_text(progress_cells(steps=steps, max_iterations=max_iterations, frame=frame))
    tag_text = model_tag(model, provider)
    hints = _hint_variants(queue_len, keys)

    # Degrade in a fixed order: help affordances first (they are how the user
    # gets unstuck), then the model tag (provider first), then the bar.
    for hint in hints:
        for tag in _tag_variants(tag_text):
            for bar_variant in (bar, None):
                tail: list[Text] = []
                if bar_variant is not None:
                    tail.append(bar_variant)
                if tag:
                    tail.append(Text(tag, style=pal.DIM))
                if hint:
                    tail.append(Text(hint, style=pal.DIM))
                line = _assemble(
                    glyph=glyph,
                    glyph_style=glyph_style,
                    body=body,
                    body_style=body_style,
                    tail=tail,
                    width=width,
                    loop_chip=loop_chip,
                )
                if line is not None:
                    return line

    # Last resort: the phase text alone, clipped to the row.
    return _finished_line(
        glyph=glyph,
        glyph_style=glyph_style,
        body=clip(body, max(1, width - 2)),
        body_style=body_style,
        width=width,
        loop_chip=loop_chip,
    )


__all__ = [
    "BAR_CELLS",
    "BAR_EMPTY",
    "BAR_FILLED",
    "FINAL_STATES",
    "FRAME_MS",
    "RUNNING_PHASE",
    "RUNNING_STATES",
    "SPINNER_FRAMES",
    "STATIC_MARK",
    "STREAMING_PHASE",
    "STREAM_FRAMES",
    "STREAM_FRAME_MS",
    "SWEEP_FRAMES_PER_CELL",
    "TURN_PHASES",
    "StatusKeys",
    "clip",
    "live_ink",
    "compose_status_line",
    "model_tag",
    "phase_text",
    "progress_cells",
    "resolve_phase",
    "spinner_glyph",
    "stream_glyph",
    "turn_mark",
    "turn_phase_text",
]
