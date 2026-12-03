"""Rich line builders for one transcript block.

Everything here is pure: :func:`render_message` takes a message plus its parts
and returns ``(lines, cards)``.  The transcript widget only caches the result
and hands visible lines to the compositor, so a 1000-message session renders
exactly one screenful.

Layout is the archive ledger: a thin rule, a lowercase role, a hairline to the
timestamp, then two columns of indent — no badges, no coloured bubbles.
"""

from __future__ import annotations

import json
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
from nini_cli.tui import palette as pal
from nini_cli.tui.markdown import RENDERER
from nini_cli.tui.models import MessageData, PartData, PolicyGroup

INDENT = "  "
"""Content indent under the role line."""

MAX_COLLAPSED_OUTPUT = 3
MAX_EXPANDED_OUTPUT = 12
#: At most this many tool kinds per turn; the rest folds into `… +N 类工具`.
MAX_POLICY_ROWS = 3

_MARKERS = ("#", "`", "*", ">", "[", "|", "~~", "\n- ", "\n1. ", "\n* ")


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


def compact(value: Any, limit: int = 120) -> str:
    """One-line summary of tool arguments / results."""

    if value is None:
        return ""
    if isinstance(value, str):
        text = value.strip()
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


def output_lines(value: Any, limit: int) -> list[str]:
    if value in (None, "", {}, []):
        return []
    if isinstance(value, str):
        text = value.rstrip("\n")
    else:
        text = compact(value, limit=4000)
    lines = text.splitlines()
    shown = lines[:limit]
    if len(lines) > limit:
        shown.append(f"… +{len(lines) - limit} lines")
    return shown


def _status_style(status: str) -> str:
    if status in {"error", "denied", "failed"}:
        return pal.ERR
    if status in {"running", "pending", "pending_approval"}:
        return pal.WARN
    if status in {"completed", "done"}:
        return pal.DIM
    return pal.FAINT


def duration_label(ms: int | None) -> str:
    """``12ms`` under a second, ``1.2s`` above it (completed tool cards)."""

    if ms is None:
        return ""
    if ms < 1000:
        return f"{max(0, int(ms))}ms"
    return f"{ms / 1000:.1f}s"


def _status_label(part: PartData) -> str:
    status = part.status or ("running" if part.running else "completed")
    if status in {"completed", "done"}:
        return "completed"
    if status == "denied":
        return "denied"
    return status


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

    def indent(self, text: Text) -> Text:
        row = Text(INDENT, style="")
        row.append_text(text)
        return row

    def wrap(self) -> list[Strip]:
        lines: list[Strip] = []
        for text in self.logical:
            wrapped = list(text.wrap(self.console, self.width)) or [Text("")]
            for line in wrapped:
                strip = Strip(list(line.render(self.console))).adjust_cell_length(self.width)
                lines.append(strip_background(strip))
        return lines


def _role_header(message: MessageData, width: int) -> Text:
    """``▏you ───────────── 10:40`` — a rule, a lowercase label, a timestamp."""

    header = Text()
    if message.role == "system":
        # A system line is chrome, not prose: plain weight, never italic, and
        # an explicit grey.  FAINT would be 3.0:1 on ink, under the 4.5:1 gate,
        # so the label uses the same readable grey as the body.
        header.append("·", style=pal.DIM)
        header.append(" system", style=pal.DIM)
        label = "system"
    else:
        header.append("▏", style=pal.EDGE)
        label = "you" if message.role == "user" else "nini"
        header.append(label, style=pal.DIM)
    stamp = "" if message.role == "system" else time_label(message.created_at)
    used = (2 if message.role == "system" else 1) + _cells(label)
    trail = (2 + _cells(stamp)) if stamp else 0
    fill = width - used - trail - 1
    if fill >= 3 and message.role != "system":
        header.append(" ")
        header.append("─" * fill, style=pal.RULE)
        used += 1 + fill
    if stamp:
        header.append(" ")
        header.append(stamp, style=pal.FAINT)
    return header


def _add_indented(lines: _Lines, indent: str, text: str, style: str = "") -> None:
    """Prefix ``indent`` to every *wrapped* line, not just the first one."""

    inner = max(4, lines.width - _cells(indent))
    for chunk in text.split("\n"):
        row = Text(chunk, style=style)
        for piece in row.wrap(lines.console, inner) or [row]:
            wrapped = Text(indent)
            wrapped.append_text(piece)
            lines.add(wrapped)


def _append_text(lines: _Lines, text: str, style: str | None = None) -> None:
    _add_indented(lines, INDENT, text or "", style or pal.BODY)


def _looks_like_markdown(text: str) -> bool:
    """Cheap fast path: plain prose keeps the pre-markdown rendering cost."""

    if len(text) < 3:
        return False
    if any(marker in text for marker in _MARKERS):
        return True
    stripped = text.lstrip()
    return stripped[:3] in {"1. ", "2. ", "- ", "+ "}


def _append_markdown(lines: _Lines, part: PartData) -> None:
    text = part.text or ""
    if not text.strip():
        return
    inner = max(8, lines.width - len(INDENT))
    if not _looks_like_markdown(text):
        _append_text(lines, text)
        return
    rendered = RENDERER.render(part.id, text, inner, lines.console)
    for row in rendered:
        lines.add(lines.indent(row))


def _append_tool(lines: _Lines, part: PartData, *, now: float | None = None) -> None:
    expanded = part.expanded
    start = len(lines.logical)
    status = _status_label(part)
    elapsed = ""
    if part.running and part.started_at is not None and now is not None:
        seconds = max(0, int(now - part.started_at))
        if seconds >= 1:
            elapsed = f"{seconds}s"

    header = Text()
    header.append(INDENT)
    header.append("│ ", style=pal.EDGE)
    header.append("▾ " if expanded else "▸ ", style=pal.DIM)
    header.append(part.tool_name or "tool", style=f"bold {pal.TEXT}")
    if elapsed:
        # A running card shows the live clock instead of the static "running"
        # word: `bash · 12s`, repainted once per second.
        header.append(f" · {elapsed}", style=pal.WARN)
    else:
        header.append(f" · {status}", style=_status_style(part.status))
        if part.duration_ms is not None:
            header.append(f" · {duration_label(part.duration_ms)}", style=pal.FAINT)
    lines.add(header)

    args = arg_summary(part.tool_input)
    if args:
        _add_indented(lines, INDENT + "│ ", args, pal.DIM)

    limit = MAX_EXPANDED_OUTPUT if expanded else MAX_COLLAPSED_OUTPUT
    value = part.error if part.error else part.output
    output = output_lines(value, limit)
    for row in output:
        _add_indented(lines, INDENT + "│ ", row, pal.ERR if part.error else pal.BODY)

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


def _append_reasoning(lines: _Lines, part: PartData) -> None:
    start = len(lines.logical)
    count = len((part.text or "").splitlines()) or 1
    header = Text()
    header.append(INDENT)
    header.append("▾ " if part.expanded else "▸ ", style=pal.FAINT)
    header.append("thinking", style=f"italic {pal.DIM}")
    header.append(f" ({count} lines)", style=pal.DIM)
    lines.add(header)
    if part.expanded and part.text:
        _add_indented(lines, INDENT + INDENT, part.text, f"italic {pal.FAINT}")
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
) -> tuple[list[Strip], list[tuple[str, int, int]]]:
    """Render one message block; returns wrapped lines and clickable card ranges.

    ``now`` (``time.monotonic``) drives the live `bash · 12s` label on running
    tool cards; when omitted, a running card keeps the static `running` word.
    """

    lines = _Lines(console, width)
    lines.add(_role_header(message, max(1, width)))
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
            _append_reasoning(lines, part)
        elif part.type == "file":
            _append_file(lines, part)
        elif message.role == "assistant":
            _append_markdown(lines, part)
        elif message.role == "system":
            _append_text(lines, part.text or "", pal.DIM)
        else:
            _append_text(lines, part.text or "")
    if not parts:
        placeholder = Text()
        placeholder.append(INDENT)
        placeholder.append("…", style=pal.FAINT)
        lines.add(placeholder)
    lines.blank()
    return lines.wrap(), lines.cards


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


def render_opening(*, width: int, console: Console, title: str) -> list[Strip]:
    """One dim line while a cold session's first page is in flight."""

    lines = _Lines(console, max(1, width))
    row = Text()
    row.append(INDENT)
    row.append("· ", style=pal.DIM)
    row.append(t("tui.opening", title=title), style=pal.DIM)
    lines.add(row)
    return lines.wrap()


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


def render_earlier(state: str, *, width: int, console: Console, limit: int = 500) -> list[Strip]:
    """The row above the oldest loaded message: load / loading / failure / cap.

    ``state`` is one of ``idle`` / ``loading`` / ``error`` / ``capped``. The row
    lives in the transcript (not in a status widget) because it scrolls with the
    history it belongs to and is clickable for a retry.
    """

    lines = _Lines(console, width)
    row = Text()
    row.append(INDENT)
    if state == "loading":
        row.append("· ", style=pal.DIM)
        row.append(t("tui.history.loading"), style=pal.WARN)
    elif state == "error":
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
    "arg_summary",
    "compact",
    "duration_label",
    "empty_transcript",
    "flatten_tree",
    "output_lines",
    "relative_time",
    "render_earlier",
    "render_opening",
    "render_message",
    "render_policy_summary",
    "render_system_notice",
    "render_welcome",
    "strip_background",
    "time_label",
    "emphasize_card",
    "tint_row",
    "truncate_cells",
]
