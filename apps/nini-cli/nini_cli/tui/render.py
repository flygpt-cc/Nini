"""Rich line builders for one transcript block.

Everything here is pure: :func:`render_message` takes a message plus its parts
and returns ``(lines, cards)``.  The transcript widget only caches the result
and hands visible lines to the compositor, so a 1000-message session renders
exactly one screenful.

Layout is the archive ledger: a thin rule, a lowercase role, a hairline to the
timestamp — no badges, no coloured bubbles.

The one asymmetry is deliberate: **your message is a quote block** (``❯ `` in
brand, every wrapped row indented by the same two cells), Nini's is plain
prose at column 0.  Both roles used to be the same indented paragraph with a
different one-word label, which made the transcript unreadable while scrolling.
"""

from __future__ import annotations

import json
import re
from collections.abc import Iterable, Sequence
from datetime import UTC, datetime
from typing import Any

from rich.color import Color
from rich.console import Console
from rich.segment import Segment
from rich.style import Style
from rich.text import Text
from textual.strip import Strip

from nini_cli.i18n import t
from nini_cli.policy import policy_text
from nini_cli.tui import blocks as tblocks
from nini_cli.tui import palette as pal
from nini_cli.tui import splash
from nini_cli.tui.markdown import RENDERER
from nini_cli.tui.models import (
    CHROME_ROLES,
    MessageData,
    PartData,
    PolicyGroup,
    SteerChip,
)
from nini_cli.tui.status_line import clip, spinner_glyph

INDENT = "  "
"""Content indent under the role line."""

USER_PREFIX = "❯ "
"""A user message opens with this marker: brand ink, exactly two cells."""

USER_WIDTH = 2
"""Cells the quote gutter occupies — the body wraps at ``width - USER_WIDTH``."""

USER_INDENT = " " * USER_WIDTH
"""Continuation gutter: as wide as :data:`USER_PREFIX`, so wrapped rows align."""

MAX_COLLAPSED_OUTPUT = 3
MAX_EXPANDED_OUTPUT = 12
#: Rows an open reasoning card's body **always** occupies.  The thought hangs
#: under its message (one collapsed row, or a header + this many body rows), so
#: a step that grows line by line can only change *which* rows the body paints —
#: never how many.  Six rows is enough to follow the thought.
MAX_REASONING_PREVIEW = 6
#: At most this many tool kinds per turn; the rest folds into `… +N 类工具`.
MAX_POLICY_ROWS = 3

_MARKERS = ("#", "`", "*", ">", "[", "|", "~~", "\n- ", "\n1. ", "\n* ")

#: §4's semantic ink names → palette fields. Resolved through ``getattr(pal, …)``
#: on every call (never snapshotted at import), so `/theme` repaints tokens too.
_TOKEN_INKS: dict[str, str] = {
    "brand": "BRAND",
    "error": "ERR",
    "error-muted": "ERR",
    "success-muted": "OK",
    "warn": "WARN",
    "faint": "FAINT",
    "dim": "DIM",
    "indigo": "BRAND",
}

#: `chat.tools.*` summary segment → copy key and ink (§3.2, order fixed).
_SUMMARY_SEGMENTS: dict[str, tuple[str, str]] = {
    "chat.tools.summary": ("tui.tools.summary", "dim"),
    "chat.tools.failed": ("tui.tools.failed", "error"),
    "chat.tools.denied": ("tui.tools.denied", "error-muted"),
    "chat.tools.active": ("tui.tools.active", "warn"),
    "chat.tools.approved": ("tui.tools.approved", "success-muted"),
}

#: The folded run's glyph (not a status token: it names the *kind* of row).
RUN_GLYPH = "⚙"


def time_label(iso: str) -> str:
    """``2026-12-02T04:33:00.123Z`` → local ``04:33`` (tolerant)."""

    if not iso:
        return ""
    try:
        parsed = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return ""
    if parsed.tzinfo is not None:
        parsed = parsed.astimezone()
    return parsed.strftime("%H:%M")


def relative_time(iso: str, *, now: datetime | None = None) -> str:
    """``3m`` / ``2h`` / ``昨天`` — a ledger column, not a clock face."""

    if not iso:
        return ""
    try:
        parsed = datetime.fromisoformat(str(iso).replace("Z", "+00:00"))
    except ValueError:
        return ""
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    current = now or datetime.now(UTC)
    seconds = max(0, int((current - parsed).total_seconds()))
    if seconds < 60:
        return t("tui.time.now")
    if seconds < 3600:
        return f"{seconds // 60}m"
    if seconds < 86400:
        return f"{seconds // 3600}h"
    days = seconds // 86400
    if days == 1:
        return t("tui.time.yesterday")
    if days < 30:
        return f"{days}d"
    return parsed.astimezone().strftime("%m-%d")


def truncate_cells(text: str, limit: int) -> str:
    """Single-line ellipsis that respects display width (CJK counts as two)."""

    if limit <= 0:
        return ""
    if _cells(text) <= limit:
        return text
    out = ""
    budget = limit - 1
    for char in text:
        width = _cells(char)
        if width > budget:
            break
        out += char
        budget -= width
    return out + "…"


def _cells(text: str) -> int:
    from rich.cells import cell_len

    return cell_len(text)


#: CSI sequences: colours, cursor moves, erase-line (``\x1b[2K``), …
ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
#: OSC sequences (window titles, hyperlinks): ``\x1b]8;;url\x07``.
OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?")
#: Anything else escape-y, plus the C0 controls that break a one-row cell grid.
CONTROL_RE = re.compile(r"\x1b[@-Z\\-_]|\x1b[()#][0-9A-Za-z]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")

TAB = "    "
"""A tab in tool output: four cells, so wrapping stays cell-accurate."""

MAX_ARG_LINES = 2
"""A tool's command card shows at most two lines, then ``…``."""


def _strip_controls(text: str) -> str:
    text = ANSI_RE.sub("", text)
    text = OSC_RE.sub("", text)
    return CONTROL_RE.sub("", text)


def _resolve_cr(line: str) -> str:
    """Apply carriage-return overwrites the way a terminal does.

    Each segment after a ``\\r`` is written from column 0 and overwrites the
    text already there — a shorter write leaves the previous tail visible, and a
    trailing ``\\r`` on its own changes nothing.  That is exactly how progress
    bars (``10%\\r100%``) and echoed commands behave on screen.
    """

    if "\r" not in line:
        return line
    visible = ""
    for segment in line.split("\r"):
        visible = segment + visible[len(segment) :]
    return visible


def clean_line(text: str) -> str:
    """One line of terminal output with the control layer removed.

    Progress bars and ``git`` rewrite their line with ``\\r``; the terminal shows
    the *last* write, so that is what we keep.  ANSI colours / OSC titles / C0
    controls would otherwise land in the cell grid and shift every glyph after
    them.  Tabs become four spaces (Rich would expand them inconsistently).
    """

    if not isinstance(text, str):
        text = str(text)
    text = _strip_controls(text)
    text = text.replace("\r\n", " ")
    return _resolve_cr(text).replace("\t", TAB).rstrip()


def clean_lines(value: Any) -> list[str]:
    """Split terminal output on newlines only, cleaning every line.

    ``str.splitlines`` would also split on ``\\r`` (one carriage return per
    spinner frame ⇒ hundreds of "lines"); a carriage return is an overwrite, so
    only the last write on that line survives — what the terminal shows.
    """

    if value in (None, "", {}, []):
        return []
    text = value if isinstance(value, str) else str(value)
    text = _strip_controls(text).replace("\r\n", "\n")
    return [_resolve_cr(line).replace("\t", TAB).rstrip() for line in text.split("\n")]


def output_lines(value: Any, limit: int) -> list[str]:
    if value in (None, "", {}, []):
        return []
    if isinstance(value, str):
        lines = clean_lines(value)
    else:
        lines = clean_lines(compact(value, limit=4000))
    while lines and not lines[-1]:
        lines.pop()  # trailing blank lines are padding, not output
    shown = lines[:limit]
    if len(lines) > limit:
        shown.append(f"… +{len(lines) - limit} lines")
    return shown


def last_output_line(value: Any) -> str:
    """The most recent non-empty output line (the running card's live tail)."""

    for line in reversed(clean_lines(value)):
        if line.strip():
            return line
    return ""


def command_lines(value: Any, *, limit: int = MAX_ARG_LINES) -> list[str]:
    """The tool's main argument as at most ``limit`` cleaned lines.

    A ``bash`` heredoc keeps its first two lines; everything beyond that folds
    into a trailing ``…`` so the card never grows a third row for the command
    and never has to wrap one.
    """

    if isinstance(value, dict):
        for key in ("command", "cmd", "path", "file", "pattern", "query", "url"):
            candidate = value.get(key)
            if isinstance(candidate, (str, int, float)) and str(candidate).strip():
                return _clip_lines(clean_lines(str(candidate)), limit)
        return _clip_lines(clean_lines(compact(value)), limit)
    if isinstance(value, str):
        return _clip_lines(clean_lines(value), limit)
    return _clip_lines(clean_lines(compact(value)), limit)


def _clip_lines(lines: list[str], limit: int) -> list[str]:
    while lines and not lines[0].strip():
        lines.pop(0)  # leading blank lines would render as an empty first row
    while lines and not lines[-1].strip():
        lines.pop()
    if len(lines) <= limit:
        return lines
    shown = lines[:limit]
    shown[-1] = shown[-1].rstrip() + " …"
    return shown


def compact(value: Any, limit: int = 120) -> str:
    """One-line summary of tool arguments / results."""

    if value is None:
        return ""
    if isinstance(value, str):
        text = clean_line(value).strip()
    else:
        try:
            text = json.dumps(value, ensure_ascii=False, separators=(",", ":"))
        except TypeError:
            text = str(value)
    text = " ".join(text.split())
    return text if len(text) <= limit else text[: limit - 1] + "…"


def arg_summary(value: Any) -> str:
    """Prefer the tool's main argument over a JSON blob (``bash`` shows its command)."""

    if isinstance(value, dict):
        for key in ("command", "cmd", "path", "file", "pattern", "query", "url"):
            candidate = value.get(key)
            if isinstance(candidate, (str, int, float)) and str(candidate).strip():
                return compact(candidate)
    return compact(value)


def _ink(name: str) -> str:
    return str(getattr(pal, _TOKEN_INKS.get(name, "DIM")))


def token_ink(token: str) -> str:
    """Colour of one §4 status token (semantic name → this palette's ink).

    The palette is deliberately **not** extended for the two indigo tokens: a
    TUI theme has no indigo step, and a new colour would have to pass the
    contrast gate on both themes. `subagent_running` / `background_running` use
    the brand accent instead — the shape (`⇉` / `▣`) carries the meaning.
    """

    return _ink(tblocks.TOKEN_INKS.get(token, ""))


def part_token(part: PartData) -> str:
    """One tool part → its §4 token (`running` / `failed` / `denied` / `done`)."""

    status = part.status
    if part.running:
        # `waiting` is "the tool has not produced a result yet" (§4); a running
        # one still gets the live spinner + seconds on top.
        return "waiting" if status in {"pending", "pending_approval"} else "running"
    if status in {"error", "failed", "failure"}:
        return "failed"
    if status == "denied":
        return "denied"
    return "done"


def status_label(part: PartData) -> str:
    """The card's status word — **the token name**, not the raw wire status.

    The ledger prints `bash · done · 12ms`, not `bash · completed · 12ms`:
    `completed` is a 19th word the closed vocabulary does not have (§4). The
    word is ASCII like the tool name next to it, so the row stays language
    independent (a Chinese terminal also reads `done`/`⏹`… not a mixed sentence).
    """

    status = part.status
    if status in {"completed", "done"}:
        return "done"
    if status in {"error", "failed", "failure"}:
        return "failed"
    if status == "denied":
        return "denied"
    if status in {"pending", "pending_approval"}:
        return "waiting"
    return status or "running"


def duration_label(ms: int | None) -> str:
    """``12ms`` under a second, ``1.2s`` above it (completed tool cards)."""

    if ms is None:
        return ""
    if ms < 1000:
        return f"{max(0, int(ms))}ms"
    return f"{ms / 1000:.1f}s"


_INK_STYLES: dict[str, Style] = {}


def _ink_style(background: str) -> Style:
    """One ``Style`` per background: ``strip_background`` runs per painted line."""

    style = _INK_STYLES.get(background)
    if style is None:
        style = Style(bgcolor=Color.parse(background))
        _INK_STYLES[background] = style
    return style


def strip_background(strip: Strip, background: str | None = None) -> Strip:
    """Stamp an explicit background on every cell of a strip.

    Rich emits ``bgcolor=None`` for any run that did not ask for one, and
    Textual does *not* paint a widget background behind a ``ScrollView``'s
    ``render_line`` output.  On a light terminal those cells therefore fall
    through to the terminal's own background and the transcript turns white.
    Existing backgrounds (code plate, inline code, selection) are preserved.
    """

    background = background or pal.INK
    segments = list(strip)
    if segments and all(
        segment.style is not None and segment.style.bgcolor is not None for segment in segments
    ):
        return strip
    ink = _ink_style(background)
    styled: list[Segment] = []
    for segment in segments:
        style = segment.style
        if style is None or style.bgcolor is None:
            style = (style or Style()) + ink
        styled.append(Segment(segment.text, style))
    return Strip(styled)


def tint_row(strip: Strip, background: str) -> Strip:
    """Recolour one row's background (hover feedback), keeping every foreground."""

    tint = _ink_style(background)
    return Strip([Segment(segment.text, (segment.style or Style()) + tint) for segment in strip])


def emphasize_card(strip: Strip, background: str, bar: str) -> Strip:
    """Hover on a card: raised background **and** the left ``│`` bar in brand.

    The bar is the clickable affordance; colouring it makes the card read as
    one object even when the pointer is over the plain output lines.
    """

    tint = _ink_style(background)
    bar_style = Style(color=bar)
    out: list[Segment] = []
    for segment in strip:
        style = (segment.style or Style()) + tint
        if "│" in segment.text:
            style += bar_style
        out.append(Segment(segment.text, style))
    return Strip(out)


class _Lines:
    """Collects logical Rich lines, then wraps them to the viewport width."""

    def __init__(self, console: Console, width: int) -> None:
        self.console = console
        self.width = max(1, width)
        self.logical: list[Text] = []
        self.cards: list[tuple[str, int, int]] = []

    def add(self, text: Text) -> int:
        self.logical.append(text)
        return len(self.logical) - 1

    def blank(self) -> None:
        self.logical.append(Text(""))

    def add_card(self, part: PartData, start: int, end: int) -> None:
        self.cards.append((part.id, start, end))

    def wrap(self) -> list[Strip]:
        lines: list[Strip] = []
        for text in self.logical:
            wrapped = list(text.wrap(self.console, self.width)) or [Text("")]
            for line in wrapped:
                strip = Strip(list(line.render(self.console))).adjust_cell_length(self.width)
                lines.append(strip_background(strip))
        return lines


def _is_chrome(role: str) -> bool:
    return role in CHROME_ROLES


def _role_header(message: MessageData, width: int) -> Text:
    """``❯ ───────────── 10:40`` for you, ``▏nini ──────── 10:40`` for Nini.

    A user block has no ``you`` label: the quote prefix on the body *is* the
    identity, so a second word would say the same thing twice.  The header
    marker matches that prefix (brand ``❯``) so header and body read as one
    quoted object even when the first line has scrolled off.
    """

    header = Text()
    if _is_chrome(message.role):
        # A system line is chrome, not prose: plain weight, never italic, and
        # an explicit grey.  FAINT would be 3.0:1 on ink, under the 4.5:1 gate,
        # so the label uses the same readable grey as the body.
        # T1293: the role label is appended once (`· system`); the old
        # `label = "system"` below rendered it twice (`systemsystem`).
        header.append("·", style=pal.DIM)
        header.append(" system", style=pal.DIM)
        label = ""
    elif message.role == "user":
        header.append("❯", style=pal.BRAND)
        label = ""
    else:
        header.append("▏", style=pal.EDGE)
        label = "nini"
    if label:
        header.append(label, style=pal.DIM)
    stamp = "" if _is_chrome(message.role) else time_label(message.created_at)
    used = (2 if _is_chrome(message.role) else 1) + _cells(label)
    trail = (2 + _cells(stamp)) if stamp else 0
    fill = width - used - trail - 1
    if fill >= 3 and not _is_chrome(message.role):
        header.append(" ")
        header.append("─" * fill, style=pal.RULE)
        used += 1 + fill
    if stamp:
        header.append(" ")
        header.append(stamp, style=pal.FAINT)
    return header


def _add_indented(
    lines: _Lines,
    indent: str,
    text: str,
    style: str = "",
    *,
    max_lines: int | None = None,
) -> None:
    """Prefix ``indent`` to every *wrapped* line, not just the first one.

    ``max_lines`` caps the block (a command card shows two rows at most) and
    marks the cut with ``…``; the last piece is re-truncated so the ellipsis
    still fits inside the viewport.
    """

    inner = max(4, lines.width - _cells(indent))
    rows: list[Text] = []
    for chunk in text.split("\n"):
        row = Text(chunk, style=style)
        for piece in row.wrap(lines.console, inner) or [row]:
            rows.append(piece)
    if max_lines is not None and len(rows) > max_lines:
        rows = rows[:max_lines]
        last = rows[-1]
        if _cells(last.plain) >= inner:
            last.truncate(max(1, inner - 1))
        last.append("…")
    for piece in rows:
        wrapped = Text(indent)
        wrapped.append_text(piece)
        lines.add(wrapped)


def _append_text(lines: _Lines, text: str, style: str | None = None, *, indent: str = "") -> None:
    """Plain prose: assistant body sits at column 0, so the two roles differ."""

    _add_indented(lines, indent, text or "", style or pal.BODY)


def _append_user_text(
    lines: _Lines,
    text: str,
    style: str | None = None,
    *,
    lead: bool = True,
) -> None:
    """Your prose is a **quote block**, Nini's is not.

    The marker is ``❯ `` (brand, two cells) on the first row and the same-width
    blank gutter on every wrapped continuation, so a long paragraph reads as one
    quoted block instead of a list whose only bullet is the first line.  The
    body wraps at ``width - USER_WIDTH`` and the gutter is then prepended to
    each wrapped row — the width budget includes the marker instead of being
    drawn over it, so nothing ever overflows the viewport.

    ``lead=False`` keeps the marker on the message's first text part only (a
    streamed or split user message must not open a second quote block).
    """

    inner = max(1, lines.width - USER_WIDTH)
    rows: list[Text] = []
    for chunk in (text or "").split("\n"):
        row = Text(chunk, style=style or pal.BODY)
        rows.extend(row.wrap(lines.console, inner) or [row])
    if not rows:
        rows = [Text("")]
    for index, piece in enumerate(rows):
        wrapped = Text()
        if index == 0 and lead:
            wrapped.append("❯", style=pal.BRAND)
            wrapped.append(" ")
        else:
            wrapped.append(USER_INDENT)
        wrapped.append_text(piece)
        lines.add(wrapped)


def _looks_like_markdown(text: str) -> bool:
    """Cheap fast path: plain prose keeps the pre-markdown rendering cost."""

    if len(text) < 3:
        return False
    if any(marker in text for marker in _MARKERS):
        return True
    stripped = text.lstrip()
    return stripped[:3] in {"1. ", "2. ", "- ", "+ "}


def _append_markdown(lines: _Lines, part: PartData) -> None:
    """Nini's answer: markdown at column 0, full width — the counterpart of ``❯``.

    The indent is what makes the two voices tell apart (the user's block is
    quoted two cells in), so the assistant keeps the whole viewport.
    """

    text = part.text or ""
    if not text.strip():
        return
    inner = max(8, lines.width)
    if not _looks_like_markdown(text):
        _append_text(lines, text)
        return
    rendered = RENDERER.render(part.id, text, inner, lines.console)
    for row in rendered:
        lines.add(row)


def _add_clipped_line(lines: _Lines, indent: str, text: str, style: str = "") -> None:
    """One output row, truncated (never wrapped) to the available width.

    Tool output is log data: a 400-column JSON line must stay one row, or the
    card's height would change every time a long line scrolls in.
    """

    inner = max(4, lines.width - _cells(indent))
    row = Text(indent)
    row.append(clip(text.rstrip(), inner), style=style)
    lines.add(row)


def _append_tool(
    lines: _Lines,
    part: PartData,
    *,
    now: float | None = None,
    time: str = "",
    approved: bool = False,
) -> None:
    expanded = part.expanded
    start = len(lines.logical)
    token = part_token(part)
    elapsed = ""
    seconds = 0
    if part.running and part.started_at is not None and now is not None:
        seconds = max(0, int(now - part.started_at))
        if seconds >= 1:
            elapsed = f"{seconds}s"

    header = Text()
    header.append(INDENT)
    header.append("│ ", style=pal.EDGE)
    if approved:
        # §4 `approved`: the marker sits *before* the tool name, in
        # success-muted. It is live-only (a reload loses it) and never a
        # separate row — the same `✓` as `done` is told apart by this slot.
        header.append(f"{tblocks.TOKEN_ICONS['approved']} ", style=token_ink("approved"))
    if part.running:
        # `⠹ bash · 12s`: the card owns a spinner too, but it advances once per
        # second — the 1 Hz tick repaints this card, never the 10 fps one.
        header.append(f"{spinner_glyph(seconds)} ", style=pal.BRAND)
    else:
        header.append("▾ " if expanded else "▸ ", style=pal.DIM)
    header.append(part.tool_name or "tool", style=f"bold {pal.TEXT}")
    if elapsed:
        # A running card shows the live clock instead of the static "running"
        # word: `bash · 12s`, repainted once per second.
        header.append(f" · {elapsed}", style=pal.WARN)
    else:
        # §4: the word is the token name (`done` / `denied` / `failed`), the ink
        # comes from the token — never a hard-coded colour.
        header.append(f" · {status_label(part)}", style=token_ink(token))
        if part.duration_ms is not None:
            header.append(f" · {duration_label(part.duration_ms)}", style=pal.FAINT)
    if time:
        # §3.3: the single row carries its own `HH:MM` (from the owning
        # message), because a folded run's header only shows the total span.
        header.append(f" · {time}", style=pal.FAINT)
    lines.add(header)

    # The command itself: cleaned, at most two rows, cut with `…`.
    args = "\n".join(command_lines(part.tool_input))
    if args:
        _add_indented(
            lines,
            INDENT + "│ ",
            args,
            pal.DIM,
            max_lines=MAX_ARG_LINES,
        )

    if part.running:
        # The last line the tool has printed so far — the live tail of a long
        # `bash` run, one row, always truncated.
        tail = last_output_line(part.output)
        if tail:
            _add_clipped_line(lines, INDENT + "│ ", tail, pal.FAINT)
    else:
        limit = MAX_EXPANDED_OUTPUT if expanded else MAX_COLLAPSED_OUTPUT
        value = part.error if part.error else part.output
        for row in output_lines(value, limit):
            _add_clipped_line(
                lines,
                INDENT + "│ ",
                row,
                pal.ERR if part.error else pal.BODY,
            )

    footer = Text()
    footer.append(INDENT)
    footer.append("│ ", style=pal.EDGE)
    if expanded:
        footer.append(t("tui.card.collapse"), style=pal.FAINT)
    else:
        total = len(output_lines(part.error if part.error else part.output, 10_000))
        hint = t("tui.card.expand")
        if total > MAX_COLLAPSED_OUTPUT:
            hint = t("tui.card.expandCount", n=total)
        footer.append(hint, style=pal.FAINT)
    lines.add(footer)
    lines.add_card(part, start, len(lines.logical) - 1)


def _reasoning_body_rows(text_lines: list[str], *, tail: bool) -> list[str]:
    """Exactly :data:`MAX_REASONING_PREVIEW` rows of ``text_lines``.

    ``tail`` keeps the **newest** lines (a live step; the padding goes on top so
    the last thought stays on the last row, closest to the prompt), otherwise the
    **first** lines are kept (a finished preview; the padding goes below).  Either
    way the returned list has the same length, which is the whole contract: a
    delta may only change *which* rows the body paints.
    """

    count = MAX_REASONING_PREVIEW
    if tail:
        rows = text_lines[-count:]
        return [""] * (count - len(rows)) + rows
    rows = text_lines[:count]
    return rows + [""] * (count - len(rows))


def _append_reasoning(lines: _Lines, part: PartData, *, streaming: bool = False) -> None:
    """One thinking block, folded into the message it belongs to.

    The card is **one collapsed row** (``▸ thinking``) or a **fixed-height body**
    of :data:`MAX_REASONING_PREVIEW` rows under it:

    * the header never carries a line count, so it reads the same on the first
      delta as on the last (a count that changes per token rewrites the row under
      the reader and is what the old fixed pane existed to avoid);
    * the body is capped at ``MAX_REASONING_PREVIEW`` rows and every row is
      clipped instead of wrapped, so the transcript's height is a function of the
      message and the click state — never of how long the thought is;
    * while the step streams the body shows the **tail** (newest thought); once
      it settles it shows the beginning, and a second click
      (``part.expanded_all``) shows the whole text.

    A click on the header or anywhere in the body cycles
    collapsed → preview → full → collapsed (see ``TuiStore._cycle_part``).
    """

    start = len(lines.logical)
    text_lines = (part.text or "").splitlines() or [""]
    opening = bool(part.expanded)
    header = Text()
    header.append(INDENT)
    header.append("▾ " if opening else "▸ ", style=pal.FAINT)
    header.append("thinking", style=f"italic {pal.DIM}")
    lines.add(header)
    if not opening:
        lines.add_card(part, start, len(lines.logical) - 1)
        return

    if part.expanded_all and not streaming:
        # The reader asked for everything: this is the only state whose height
        # follows the text (and the only one that wraps).
        _add_indented(lines, INDENT + INDENT, part.text or "", f"italic {pal.FAINT}")
        lines.add_card(part, start, len(lines.logical) - 1)
        return

    rows = _reasoning_body_rows(text_lines, tail=streaming)
    hidden = max(0, len(text_lines) - MAX_REASONING_PREVIEW)
    gutter = INDENT + INDENT
    inner = max(4, lines.width - _cells(gutter))
    for index, row in enumerate(rows):
        # The elision hint rides on the last row instead of adding one: the body
        # stays MAX_REASONING_PREVIEW rows whether or not text is hidden.
        note = f" … +{hidden}" if hidden and not streaming and index == len(rows) - 1 else ""
        if note:
            row = clip(row.rstrip(), max(1, inner - _cells(note)))
        _add_clipped_line(lines, gutter, row + note, f"italic {pal.FAINT}")
    lines.add_card(part, start, len(lines.logical) - 1)


def _append_file(lines: _Lines, part: PartData) -> None:
    meta = part.meta or {}
    name = str(meta.get("name") or meta.get("path") or "attachment")
    _add_indented(lines, INDENT + "· ", name, pal.BODY)


def render_message(
    message: MessageData,
    parts: Sequence[PartData],
    width: int,
    console: Console,
    *,
    now: float | None = None,
    notice: str | None = None,
    error: str | None = None,
    streaming: bool = False,
) -> tuple[list[Strip], list[tuple[str, int, int]]]:
    """Render one message block; returns wrapped lines and clickable card ranges.

    ``now`` (``time.monotonic``) drives the live `bash · 12s` label on running
    tool cards; when omitted, a running card keeps the static `running` word.
    ``notice`` (§29.2) appends the turn's "why there is no prose" hint inside
    the row: an empty response / tools-only tail / step-cap tail.
    ``error`` is the code of a turn that **did** stream prose and then failed:
    the body stays and the failure is one extra line under it (the counterpart
    of ``render_error_block``, which owns turns with no prose at all).
    ``streaming`` says this message is still being written: a reasoning body
    then follows its *tail* (the newest thought) instead of its beginning.
    """

    lines = _Lines(console, width)
    lines.add(_role_header(message, max(1, width)))
    quoted = False  # the quote marker opens the user block exactly once
    for index, part in enumerate(parts):
        # Cards get a blank line on either side so prose never butts against a
        # box; consecutive text parts (a streamed answer) stay glued together.
        if index and (
            part.type in {"tool", "reasoning"} or parts[index - 1].type in {"tool", "reasoning"}
        ):
            lines.blank()
        if part.type == "tool":
            _append_tool(lines, part, now=now)
        elif part.type == "reasoning":
            _append_reasoning(lines, part, streaming=streaming or part.running)
        elif part.type == "file":
            _append_file(lines, part)
        elif message.role == "assistant":
            _append_markdown(lines, part)
        elif _is_chrome(message.role):
            _append_text(lines, part.text or "", pal.DIM, indent=INDENT)
        else:
            # A quote line, not another paragraph: the marker and the
            # two-cell gutter are what make the two roles tell apart.
            _append_user_text(lines, part.text or "", lead=not quoted)
            quoted = True
    if not parts:
        placeholder = Text()
        placeholder.append(INDENT)
        placeholder.append("…", style=pal.FAINT)
        lines.add(placeholder)
    if error:
        # 「答到一半失败」：正文已经在了，失败补在下面一行，不顶掉正文。
        failed = Text()
        failed.append(INDENT, style=pal.FAINT)
        failed.append(f"{tblocks.TOKEN_ICONS['failed']} ", style=token_ink("failed"))
        failed.append(
            t("tui.error.line", code=error or t("tui.unknownError")), style=token_ink("failed")
        )
        lines.add(failed)
    hint = notice_row(notice)
    if hint is not None:
        lines.add(hint)
    lines.blank()
    return lines.wrap(), lines.cards


def render_checkpoint_marker(count: int, console: Console, width: int) -> list[Strip]:
    """Contract §34: one muted marker line after the message a checkpoint hit.

    ``count`` is the message's continuation attempt (`2` → `↳ 已自动继续 ×2`),
    indented two cells to sit under the message body rather than the role rule.
    ``0`` renders nothing, so a session with no checkpoints keeps its old layout.
    """

    if count <= 0:
        return []
    lines = _Lines(console, max(1, width))
    row = Text()
    row.append(INDENT, style=pal.FAINT)
    row.append(t("tui.checkpoint.marker", count=count), style=pal.DIM)
    lines.add(row)
    return lines.wrap()


def notice_row(notice: str | None) -> Text | None:
    """§29.2 / §7: the hint a ``message`` block carries inside itself.

    ``empty`` is the only one that claims the `empty_response` token (the
    service answered an empty turn); ``tools_only`` / ``max_iterations`` are
    explanatory tails of a turn that ended on its tool cap — they name the
    reason but never invent a token of their own (§4 is a closed set).
    """

    if not notice:
        return None
    row = Text()
    row.append(INDENT, style=pal.FAINT)
    if notice == "empty":
        row.append(f"{tblocks.TOKEN_ICONS['empty_response']} ", style=token_ink("empty_response"))
        row.append(t("tui.notice.empty"), style=token_ink("empty_response"))
    elif notice == "tools_only":
        row.append(f"{tblocks.TOKEN_ICONS['empty_response']} ", style=pal.FAINT)
        row.append(t("tui.notice.toolsOnly"), style=pal.FAINT)
    elif notice == "max_iterations":
        row.append(f"{tblocks.TOKEN_ICONS['empty_response']} ", style=pal.WARN)
        row.append(t("tui.notice.maxIterations"), style=pal.WARN)
    else:
        return None
    return row


def render_error_block(code: str | None, console: Console, width: int) -> list[Strip]:
    """A failed turn is one terminal row, never a bubble with an empty body.

    The turn died before producing prose (no parts at all), so a role header
    would only make the page look like the assistant said nothing; the row
    names the outcome and the machine code (`http_error`, `rate_limit`, …).
    """

    lines = _Lines(console, max(1, width))
    row = Text()
    row.append(INDENT, style=pal.FAINT)
    row.append(f"{tblocks.TOKEN_ICONS['failed']} ", style=token_ink("failed"))
    row.append(t("tui.error.line", code=code or t("tui.unknownError")), style=token_ink("failed"))
    lines.add(row)
    lines.blank()
    return lines.wrap()


def render_run(
    block: tblocks.RunBlock,
    parts: Sequence[PartData],
    width: int,
    console: Console,
    *,
    expanded: bool,
    now: float | None = None,
    duration_ms: int | None = None,
    approved: Iterable[str] = (),
    times: dict[str, str] | None = None,
    marker: str = "",
    streaming: bool = False,
) -> tuple[list[Strip], list[tuple[str, int, int]]]:
    """One folded tool run: a header row (collapsed) or its cards (expanded).

    The header is a single cell-wide row — ``⚙ 12 次工具调用 · 2 失败 · 41s`` —
    because that is the whole point of folding: 87% of assistant messages carry
    no prose, and one row each is the noise the transcript was drowning in.
    ``calls == 0`` (a reasoning-only run, fixture D) has no foldable header: the
    parts are rendered in order and no ``⚙ 0`` is ever shown (§3.2).

    Failure and denial counts stay **on the header** (§3.2): folding hides the
    detail, never the outcome. ``approved`` is appended as a secondary segment
    after the span — a live-only trace, not part of ``summary``.
    """

    lines = _Lines(console, max(1, width))
    summary = tblocks.summarize_run(parts)
    segments = tblocks.summary_segments(summary)
    # An approval is a live-only trace (§4): the caller maps live decisions to
    # part ids; a wire `state.approved` (replayed) counts too. Never a summary
    # segment and never a block of its own.
    marked = set(approved) | {part.id for part in parts if tblocks.part_approved(part)}
    folded = any(segment.key == "chat.tools.summary" for segment in segments)
    if folded:
        head = Text()
        head.append(INDENT)
        head.append("▾ " if expanded else "▸ ", style=pal.DIM)
        head.append(f"{RUN_GLYPH} ", style=pal.DIM)
        first = True
        for segment in segments:
            # Approvals are a trace, not an outcome: rendered after the span.
            if segment.key == "chat.tools.approved":
                continue
            copy, ink = _SUMMARY_SEGMENTS[segment.key]
            if not first:
                head.append(" · ", style=pal.FAINT)
            if segment.key == "chat.tools.active" and marker:
                # §4: `running`'s icon is the spinner, painted in the brand ink.
                head.append(f"{marker} ", style=token_ink("running"))
            head.append(t(copy, n=segment.n), style=_ink(ink))
            first = False
        span = tblocks.format_tool_duration(
            duration_ms if duration_ms is not None else block.duration_ms
        )
        if span:
            head.append(" · ", style=pal.FAINT)
            head.append(span, style=pal.FAINT)
        if marked:
            head.append(" · ", style=pal.FAINT)
            head.append(t("tui.tools.approved", n=len(marked)), style=token_ink("approved"))
        lines.add(head)

    show_parts = expanded or not folded
    seen = 0
    for part in parts:
        if not show_parts:
            break
        if seen:
            lines.blank()
        seen += 1
        stamp = (times or {}).get(part.id, "")
        if part.type == "tool":
            _append_tool(lines, part, now=now, time=stamp, approved=part.id in marked)
        elif part.type == "reasoning":
            _append_reasoning(lines, part, streaming=streaming or part.running)
        elif part.type == "file":
            _append_file(lines, part)
        else:
            _append_text(lines, part.text or "", pal.DIM)
    lines.blank()
    return lines.wrap(), lines.cards


def render_subagent_block(
    block: tblocks.SubagentBlock,
    width: int,
    console: Console,
    *,
    expanded: bool = False,
    marker: str = "",
) -> list[Strip]:
    """§5.2 tail row: ``⇉ 3 个子代理 · ⠋ 1 运行中`` (+ children when expanded)."""

    from nini_cli.tui.session_timeline import child_meta

    lines = _Lines(console, max(1, width))
    total = max(0, int(block.total))
    running = max(0, min(int(block.running), total))
    head = Text()
    head.append(INDENT)
    head.append("▾ " if expanded and block.children else "▸ ", style=pal.DIM)
    head.append(f"{tblocks.TOKEN_ICONS['subagent_running']} ", style=token_ink("subagent_running"))
    copy = "tui.subagent.row" if running > 0 else "tui.subagent.done"
    # §4: the *running* count carries the spinner; a finished row keeps the kind
    # glyph alone (`marker` is only painted while `running > 0`).
    live = f"{marker} " if running > 0 and marker else ""
    head.append(
        t(copy, total=total, running=running, marker=live) if running > 0 else t(copy, total=total),
        style=token_ink("subagent_running"),
    )
    lines.add(head)
    if expanded:
        for child in list(block.children)[:12]:
            row = Text()
            row.append(INDENT + INDENT, style=pal.FAINT)
            row.append(f"{tblocks.TOKEN_ICONS['done']} ", style=pal.FAINT)
            row.append(child_meta(child), style=pal.DIM)
            lines.add(row)
    lines.blank()
    return lines.wrap()


def render_background_block(
    block: tblocks.BackgroundBlock,
    width: int,
    console: Console,
    *,
    expanded: bool = False,
    marker: str = "",
) -> list[Strip]:
    """§5.2 tail row: ``▣ 2 个后台任务 · ⠋ 2 运行中`` (+ one row per job)."""

    lines = _Lines(console, max(1, width))
    total = max(0, int(block.total))
    running = max(0, min(int(block.running), total))
    head = Text()
    head.append(INDENT)
    head.append("▾ " if expanded and block.jobs else "▸ ", style=pal.DIM)
    head.append(
        f"{tblocks.TOKEN_ICONS['background_running']} ",
        style=token_ink("background_running"),
    )
    copy = "tui.background.row" if running > 0 else "tui.background.done"
    live = f"{marker} " if running > 0 and marker else ""
    head.append(
        t(copy, total=total, running=running, marker=live) if running > 0 else t(copy, total=total),
        style=token_ink("background_running"),
    )
    lines.add(head)
    if expanded:
        for job in list(block.jobs)[:12]:
            row = Text()
            row.append(INDENT + INDENT, style=pal.FAINT)
            row.append(f"{tblocks.TOKEN_ICONS['done']} ", style=pal.FAINT)
            row.append(
                t(
                    "tui.background.job",
                    id=_attr(job, "job_id") or _attr(job, "id"),
                    command=_attr(job, "command"),
                    status=_job_status_label(job),
                ),
                style=pal.DIM,
            )
            lines.add(row)
    lines.blank()
    return lines.wrap()


def _job_status_label(job: Any) -> str:
    """A background job's state in the closed vocabulary (no raw wire words)."""

    if (_attr(job, "status") or "running") == "running":
        return str(t("tui.status.running"))
    timed_out = job.get("timed_out") if isinstance(job, dict) else getattr(job, "timed_out", False)
    if timed_out:
        return str(t("tui.shell.jobTimedOut"))
    code = job.get("exit_code") if isinstance(job, dict) else getattr(job, "exit_code", None)
    if isinstance(code, int) and not isinstance(code, bool):
        return str(t("tui.shell.jobExit", code=code))
    return str(t("tui.shell.jobExitUnknown"))


def _attr(item: Any, name: str, default: str = "") -> str:
    """A field of a dict-shaped *or* object-shaped job/child row."""

    value = item.get(name) if isinstance(item, dict) else getattr(item, name, None)
    return value if isinstance(value, str) else default


def steer_chip_label(chip: SteerChip, *, now: float | None = None, phase: str = "") -> str:
    """The one status line for a chip (ADR-0007 §8; copy is verbatim)."""
    if chip.origin == "break":
        if chip.state == "break_failed":
            return "▸ " + t("tui.steer.breakFailed", reason=chip.reason or "turn_stuck")
        if chip.state == "broken_queued":
            return "▸ " + t("tui.steer.brokenQueued", position=chip.position or 1)
        return "▸ " + t("tui.steer.brokenKept")
    if chip.pending_visible:
        seconds = 0
        if now is not None:
            seconds = max(0, int(now - chip.accepted_at))
        label = t("tui.steer.pending")
        if phase == "tool" and chip.step is not None:
            # The data still records the boundary step; the chip just never
            # prints an ordinal any more (no per-step status in the UI).
            label += t("tui.steer.pendingTools")
        return f"▸ {label} ({seconds}s)"
    if chip.state == "consumed":
        return "▸ " + t("tui.steer.consumed")
    if chip.state == "queued":
        return "▸ " + t("tui.steer.queued", position=chip.position or 1)
    return "▸ " + t("tui.steer.discarded")


def _steer_chip_style(chip: SteerChip) -> str:
    if chip.origin == "break":
        return pal.ERR if chip.state == "break_failed" else pal.WARN
    if chip.pending_visible:
        return pal.BRAND
    if chip.state == "consumed":
        return pal.DIM
    if chip.state == "queued":
        return pal.WARN
    return pal.FAINT


def render_steer_chips(
    chips: Sequence[SteerChip],
    console: Console,
    width: int,
    *,
    now: float | None = None,
    phase: str = "",
    marker: str = "",
) -> list[Strip]:
    """ADR-0007 §8 delivery chips, one status line (+ the message body) each.

    The client only renders the state the service reported — it never infers a
    timeout or a "should have been read by now".  ``pending`` seconds tick from
    ``accepted_at`` so the wait is visible without a per-frame network poll.
    """

    lines = _Lines(console, max(1, width))
    inner = max(8, lines.width - _cells(INDENT))
    for index, chip in enumerate(chips):
        if index:
            lines.blank()
        label = Text()
        label.append(INDENT)
        if chip.pending_visible:
            seconds = max(0, int((now or 0.0) - chip.accepted_at))
            # §4: the pending / inflight chip carries the same running marker as
            # the summary rows (the non-TTY `●` fallback included).
            glyph = marker or spinner_glyph(seconds)
            label.append(f"{glyph} ", style=pal.BRAND)
            body_label = steer_chip_label(chip, now=now, phase=phase).lstrip("▸ ").strip()
            label.append(body_label, style=_steer_chip_style(chip))
        else:
            label.append(
                steer_chip_label(chip, now=now, phase=phase),
                style=_steer_chip_style(chip),
            )
        lines.add(label)
        snippet = " ".join((chip.text or "").split())
        if snippet:
            _add_indented(lines, INDENT, truncate_cells(snippet, inner), pal.FAINT)
    return lines.wrap()


def render_policy_summary(
    groups: Sequence[PolicyGroup],
    console: Console,
    width: int,
) -> list[Strip]:
    """The turn's folded auto-approvals: one quiet line per tool (max 3).

    Same rule as the web console: a granted scope can answer a dozen tool calls,
    but the transcript shows one row per `(turn, tool)` and folds the fourth tool
    onward into `… +N 类工具`.
    """

    lines = _Lines(console, max(1, width))
    shown = list(groups)[:MAX_POLICY_ROWS]
    for group in shown:
        row = Text()
        row.append(INDENT)
        row.append("· ", style=pal.DIM)
        row.append(policy_text(group.tool, group.scope, group.count), style=pal.FAINT)
        lines.add(row)
    hidden = len(groups) - len(shown)
    if hidden > 0:
        row = Text()
        row.append(INDENT)
        row.append("· ", style=pal.DIM)
        row.append(t("tui.policyMore", n=hidden), style=pal.FAINT)
        lines.add(row)
    lines.blank()
    return lines.wrap()


def render_system_notice(text: str, console: Console, width: int) -> list[Strip]:
    """A single CLI-local notice line (command output, hints, errors)."""

    lines = _Lines(console, max(1, width))
    body = (text or "").strip()
    error = body.startswith("!")
    row = Text()
    row.append("!" if error else "·", style=pal.ERR if error else pal.DIM)
    row.append(" ")
    row.append(body.lstrip("! "), style=pal.ERR if error else pal.DIM)
    lines.add(row)
    return lines.wrap()


def flatten_tree(nodes: Iterable[dict], prefix: str = "") -> list[str]:
    """``GET /api/files/tree`` children → indented text lines (for ``/files``)."""

    out: list[str] = []
    for node in nodes:
        name = str(node.get("name") or node.get("path") or "?")
        kind = str(node.get("type") or "file")
        marker = "▸" if kind == "dir" else "·"
        out.append(f"{prefix}{marker} {name}" + ("/" if kind == "dir" else ""))
        children = node.get("children")
        if isinstance(children, list) and children:
            out.extend(flatten_tree(children, prefix + "  "))
    return out


def empty_transcript(*, width: int, console: Console) -> list[Strip]:
    """The zero-message state: one faint line, wrapped to the viewport.

    Rendered through the transcript itself so the empty state keeps the same
    width, background and indent as a real message instead of a separate panel.
    """
    lines = _Lines(console, width)
    lines.add(Text(t("onboard.tui.title"), style=f"bold {pal.TEXT}"))
    lines.blank()
    lines.add(Text(INDENT + t("tui.empty.transcript"), style=pal.FAINT))
    return lines.wrap()


def render_loading(
    kind: str,
    *,
    width: int,
    console: Console,
    elapsed_ms: float = 0.0,
    title: str = "",
    theme: str | None = None,
    truecolor: bool | None = None,
) -> list[Strip]:
    """A small pulsing mark + label + one indigo sweep (MOTION.md loading).

    ``kind`` is ``opening`` / ``earlier`` / ``waiting``; the frame depends only
    on ``elapsed_ms``, so the app's motion timer can repaint exactly this block.
    """

    resolved_theme = theme or pal.active().name
    if truecolor is None:
        truecolor = splash.truecolor_console(console)
    lines = _Lines(console, max(1, width))
    for row in splash.loading_lines(
        kind,
        elapsed_ms,
        title=title,
        theme=resolved_theme,
        truecolor=truecolor,
        reduced=splash.reduced_motion(),
        width=width,
    ):
        lines.add(row)
    return lines.wrap()


def render_opening(
    *,
    width: int,
    console: Console,
    title: str,
    elapsed_ms: float = 0.0,
    theme: str | None = None,
    truecolor: bool | None = None,
) -> list[Strip]:
    """While a cold session's first page is in flight: mark + ``正在打开 …``."""

    return render_loading(
        "opening",
        width=width,
        console=console,
        elapsed_ms=elapsed_ms,
        title=title,
        theme=theme,
        truecolor=truecolor,
    )


def render_welcome(
    *, width: int, console: Console, hint: str, notices: Sequence[str] = ()
) -> list[Strip]:
    """Startup state: a list is loaded but no transcript is open yet.

    The TUI deliberately does not auto-open the newest session (that would mean
    a snapshot request and a transcript in memory before the user asked for
    either), so the main pane says what will open one.  Chrome lines (config
    warnings) render here because there is no transcript to carry them yet.
    """

    lines = _Lines(console, width)
    lines.add(Text(t("onboard.tui.title"), style=f"bold {pal.TEXT}"))
    lines.blank()
    lines.add(Text(INDENT + hint, style=pal.FAINT))
    for notice in notices:
        lines.add(Text(INDENT + "! " + notice, style=pal.WARN))
    return lines.wrap()


def render_earlier(
    state: str,
    *,
    width: int,
    console: Console,
    limit: int = 500,
    elapsed_ms: float = 0.0,
    theme: str | None = None,
    truecolor: bool | None = None,
) -> list[Strip]:
    """The row above the oldest loaded message: load / loading / failure / cap.

    ``state`` is one of ``idle`` / ``loading`` / ``error`` / ``capped``. The row
    lives in the transcript (not in a status widget) because it scrolls with the
    history it belongs to and is clickable for a retry.  ``loading`` is the
    motion frame (small mark + sweep) so a slow page never looks frozen.
    """

    if state == "loading":
        # One line, exactly the height of the idle row: the earlier row sits at
        # the top of the scrollback, so a taller loading block would shift the
        # history before the anchor-preserving reflow captures its position.
        resolved_theme = theme or pal.active().name
        palette = pal.PALETTES.get(resolved_theme, pal.DARK)
        lines = _Lines(console, max(1, width))
        row = Text()
        row.append(INDENT)
        row.append("· ", style=palette.DIM)
        row.append(t("tui.history.loading"), style=palette.WARN)
        row.append("  ")
        cells = max(1, min(12, width - 14))
        position = splash.sweep_index(elapsed_ms, cells, reduced=splash.reduced_motion())
        for index in range(cells):
            near = abs(index - position) <= 1
            row.append(
                "▁",
                style=palette.BRAND if near else palette.FAINT,
            )
        lines.add(row)
        lines.blank()
        return lines.wrap()
    lines = _Lines(console, width)
    row = Text()
    row.append(INDENT)
    if state == "error":
        row.append("! ", style=pal.ERR)
        row.append(t("tui.history.loadFailed"), style=pal.ERR)
    elif state == "capped":
        row.append("· ", style=pal.DIM)
        row.append(t("tui.history.capRow", limit=limit), style=pal.FAINT)
    else:
        row.append("↑ ", style=pal.DIM)
        row.append(t("tui.history.loadEarlier"), style=pal.FAINT)
    lines.add(row)
    lines.blank()
    return lines.wrap()


__all__ = [
    "ANSI_RE",
    "RUN_GLYPH",
    "USER_PREFIX",
    "USER_WIDTH",
    "arg_summary",
    "clean_line",
    "clean_lines",
    "command_lines",
    "compact",
    "duration_label",
    "empty_transcript",
    "flatten_tree",
    "last_output_line",
    "notice_row",
    "output_lines",
    "part_token",
    "relative_time",
    "render_background_block",
    "render_earlier",
    "render_error_block",
    "render_loading",
    "render_opening",
    "render_checkpoint_marker",
    "render_message",
    "render_policy_summary",
    "render_run",
    "render_subagent_block",
    "render_system_notice",
    "render_welcome",
    "status_label",
    "strip_background",
    "time_label",
    "token_ink",
    "emphasize_card",
    "tint_row",
    "truncate_cells",
]
