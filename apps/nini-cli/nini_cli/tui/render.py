"""Rich line builders for one transcript block.

Everything here is pure: :func:`render_message` takes a message plus its parts
and returns ``(lines, cards)``.  The transcript widget only caches the result
and hands visible lines to the compositor, so a 1000-message session renders
exactly one screenful.
"""

from __future__ import annotations

import json
from collections.abc import Iterable, Sequence
from datetime import datetime
from typing import Any

from rich.console import Console
from rich.text import Text
from textual.strip import Strip

from nini_cli.tui.models import MessageData, PartData

BRAND = "#5B5BF5"
SUCCESS = "#3DDC97"
MUTED = "#8C8FA3"
WARN = "#E8C46A"
DANGER = "#FF6B6B"
BODY = "#D7D9E4"
INK = "#0B0B10"

MAX_COLLAPSED_OUTPUT = 2
MAX_EXPANDED_OUTPUT = 12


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
        shown.append(f"… (+{len(lines) - limit} lines)")
    return shown


def _status_style(status: str) -> str:
    if status in {"error", "denied", "failed"}:
        return DANGER
    if status in {"running", "pending", "pending_approval"}:
        return WARN
    if status in {"completed", "done"}:
        return SUCCESS
    return MUTED


def _status_label(part: PartData) -> str:
    status = part.status or ("running" if part.running else "completed")
    if status in {"completed", "done"}:
        return "completed"
    if status == "denied":
        return "denied"
    return status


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
            wrapped = list(text.wrap(self.console, self.width))
            if not wrapped:
                lines.append(Strip([]))
                continue
            for line in wrapped:
                lines.append(Strip(list(line.render(self.console))))
        return lines


def _role_header(message: MessageData) -> Text:
    header = Text()
    stamp = time_label(message.created_at)
    if message.role == "user":
        header.append("▌ You", style=f"bold {BRAND}")
    elif message.role == "system":
        header.append("· system", style=f"italic {MUTED}")
    else:
        header.append("✦ Nini", style=f"bold {SUCCESS}")
    if stamp:
        header.append(f"  {stamp}", style=MUTED)
    return header


def _append_text(lines: _Lines, text: str) -> None:
    chunks = text.split("\n")
    for chunk in chunks:
        line = Text()
        line.append("  ", style=MUTED)
        line.append(chunk, style=BODY)
        lines.add(line)


def _append_tool(lines: _Lines, part: PartData) -> None:
    expanded = part.expanded
    start = len(lines.logical)
    status = _status_label(part)
    header = Text()
    header.append("  ╭─ ", style=MUTED)
    header.append("▾ " if expanded else "▸ ", style=BRAND)
    header.append(part.tool_name or "tool", style=f"bold {BRAND}")
    header.append(f"  · {status}", style=_status_style(part.status))
    if part.duration_ms is not None:
        header.append(f" · {part.duration_ms}ms", style=MUTED)
    lines.add(header)

    args = arg_summary(part.tool_input)
    if args:
        arg_line = Text()
        arg_line.append("  │ ", style=MUTED)
        arg_line.append(args, style=MUTED)
        lines.add(arg_line)

    limit = MAX_EXPANDED_OUTPUT if expanded else MAX_COLLAPSED_OUTPUT
    output = output_lines(part.error if part.error else part.output, limit)
    for row in output:
        body = Text()
        body.append("  │ ", style=MUTED)
        body.append(row, style=DANGER if part.error else BODY)
        lines.add(body)

    footer = Text()
    footer.append("  ╰─ ", style=MUTED)
    if expanded:
        footer.append("ctrl+t 折叠", style=MUTED)
    else:
        hint = "ctrl+t 展开"
        count = len(output_lines(part.error if part.error else part.output, 10_000))
        if count > MAX_COLLAPSED_OUTPUT:
            hint = f"ctrl+t 展开 · {count} 行输出"
        footer.append(hint, style=MUTED)
    lines.add(footer)
    lines.add_card(part, start, len(lines.logical) - 1)


def _append_reasoning(lines: _Lines, part: PartData) -> None:
    start = len(lines.logical)
    chars = len(part.text or "")
    header = Text()
    header.append("  ~ ", style=MUTED)
    header.append("▾ " if part.expanded else "▸ ", style=MUTED)
    header.append("reasoning", style=f"italic {MUTED}")
    header.append(f" · {chars} chars", style=MUTED)
    lines.add(header)
    if part.expanded and part.text:
        for chunk in part.text.split("\n"):
            row = Text()
            row.append("    ", style=MUTED)
            row.append(chunk, style=f"italic {MUTED}")
            lines.add(row)
    lines.add_card(part, start, len(lines.logical) - 1)


def _append_file(lines: _Lines, part: PartData) -> None:
    meta = part.meta or {}
    name = str(meta.get("name") or meta.get("path") or "attachment")
    row = Text()
    row.append("  [file] ", style=MUTED)
    row.append(name, style=BODY)
    lines.add(row)


def render_message(
    message: MessageData,
    parts: Sequence[PartData],
    width: int,
    console: Console,
) -> tuple[list[Strip], list[tuple[str, int, int]]]:
    """Render one message block; returns wrapped lines and clickable card ranges."""

    lines = _Lines(console, width)
    lines.add(_role_header(message))
    for part in parts:
        if part.type == "tool":
            _append_tool(lines, part)
        elif part.type == "reasoning":
            _append_reasoning(lines, part)
        elif part.type == "file":
            _append_file(lines, part)
        else:
            _append_text(lines, part.text or "")
    if not parts:
        placeholder = Text()
        placeholder.append("  ", style=MUTED)
        placeholder.append("…", style=MUTED)
        lines.add(placeholder)
    lines.blank()
    return lines.wrap(), lines.cards


def render_system_notice(text: str, console: Console, width: int) -> list[Strip]:
    """A single CLI-local notice line (command output, hints, errors)."""

    lines = _Lines(console, max(1, width))
    row = Text()
    row.append("· ", style=MUTED)
    row.append(text, style=f"italic {MUTED}")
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


__all__ = [
    "BRAND",
    "BODY",
    "DANGER",
    "INK",
    "MUTED",
    "SUCCESS",
    "WARN",
    "arg_summary",
    "compact",
    "flatten_tree",
    "output_lines",
    "render_message",
    "render_system_notice",
    "time_label",
]
