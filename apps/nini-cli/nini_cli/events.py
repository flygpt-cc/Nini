"""Event rendering for ``nini run`` and ``nini attach``.

Text deltas stream straight to stdout; fenced code blocks are buffered and
rendered once the fence closes (``rich.syntax`` when interactive, an indented
block when piped). Tool calls, permission requests and usage go through small
dedicated methods so both commands share one look.

In ``json`` mode every protocol event is echoed as one NDJSON line and no human
facing output is produced on stdout.
"""

from __future__ import annotations

import json
import sys
from typing import Any

from rich.console import Console
from rich.syntax import Syntax

from nini_cli import ui
from nini_cli.policy import PolicyTally, policy_text

SYNTAX_THEMES = {"dark": "monokai", "light": "friendly", "mono": "bw"}


def _backtick_tail(text: str, start: int) -> int:
    """Number of trailing backticks (<3) that could still become a fence."""
    count = 0
    index = len(text) - 1
    while index >= start and text[index] == "`":
        count += 1
        index -= 1
    return min(count, 2)


class FenceStream:
    """Split a text delta stream into prose and fenced code blocks."""

    def __init__(self, write_text, render_code) -> None:
        self._write = write_text
        self._render_code = render_code
        self._pending = ""
        self._state = "text"
        self._lang = ""
        self._code: list[str] = []

    def feed(self, delta: str) -> None:
        if not delta:
            return
        delta = self._pending + delta
        self._pending = ""
        index = 0
        size = len(delta)
        while index < size:
            if self._state == "text":
                fence = delta.find("```", index)
                if fence < 0:
                    tail = _backtick_tail(delta, index)
                    self._write(delta[index : size - tail])
                    if tail:
                        self._pending = delta[size - tail :]
                    index = size
                else:
                    self._write(delta[index:fence])
                    index = fence + 3
                    self._state = "lang"
                    self._lang = ""
            elif self._state == "lang":
                newline = delta.find("\n", index)
                if newline < 0:
                    self._lang += delta[index:]
                    index = size
                else:
                    self._lang = (self._lang + delta[index:newline]).strip()
                    index = newline + 1
                    self._state = "code"
                    self._code = []
            else:  # code
                fence = delta.find("```", index)
                if fence < 0:
                    tail = _backtick_tail(delta, index)
                    self._code.append(delta[index : size - tail])
                    if tail:
                        self._pending = delta[size - tail :]
                    index = size
                else:
                    self._code.append(delta[index:fence])
                    self._render_code("".join(self._code), self._lang)
                    self._code = []
                    self._state = "text"
                    index = fence + 3

    def finish(self) -> None:
        if self._state == "code":
            self._render_code("".join(self._code), self._lang)
            self._state = "text"
            self._code = []
        if self._pending:
            self._write(self._pending)
            self._pending = ""


class EventPrinter:
    """Human (or NDJSON) rendering of a single turn."""

    def __init__(
        self, *, mode: str = "live", console: Console | None = None, theme: str = "dark"
    ) -> None:
        self.mode = mode
        self.console = console or ui.console()
        self.plain = ui.is_plain()
        self.syntax_theme = SYNTAX_THEMES.get(theme, "monokai")
        self._line_open = False
        self._text_stream = FenceStream(self._write_text, self._render_code)
        # §23: policy approvals fold into one line per (tool, scope) at turn end.
        self.policy_tally = PolicyTally()
        self._policy_flushed = False

    # ------------------------------------------------------------- plumbing
    @property
    def _human(self) -> bool:
        return self.mode != "json"

    def event(self, event: dict[str, Any]) -> None:
        """In json mode echo the raw protocol event as one NDJSON line."""
        if self.mode == "json":
            sys.stdout.write(json.dumps(event, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def local(self, kind: str, data: dict[str, Any]) -> None:
        """Machine-readable CLI records (summary, permission decisions) in json mode."""
        if self.mode == "json":
            payload = {"type": kind, "data": data}
            sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
            sys.stdout.flush()

    def _write_text(self, chunk: str) -> None:
        if not chunk or not self._human:
            return
        sys.stdout.write(chunk)
        sys.stdout.flush()
        self._line_open = not chunk.endswith("\n")

    def _render_code(self, code: str, lang: str) -> None:
        if not self._human:
            return
        code = code.rstrip("\n")
        if not code:
            return
        self._newline_if_needed()
        if self.plain:
            for line in code.splitlines():
                sys.stdout.write(f"    {line}\n")
            sys.stdout.flush()
        else:
            self.console.print(
                Syntax(
                    code,
                    lang or "text",
                    theme=self.syntax_theme,
                    word_wrap=True,
                    padding=(0, 2),
                )
            )
        self._line_open = False

    def _newline_if_needed(self) -> None:
        if self._line_open:
            sys.stdout.write("\n")
            sys.stdout.flush()
            self._line_open = False

    # ------------------------------------------------------------- pieces
    def delta(self, text: str) -> None:
        if self._human:
            self._text_stream.feed(text)

    def tool_call(self, data: dict[str, Any]) -> None:
        if not self._human:
            return
        tool = data.get("tool") or "tool"
        if isinstance(tool, dict):  # Part.tool may be an object
            tool = tool.get("name") or tool.get("tool") or json.dumps(tool, ensure_ascii=False)
        args = data.get("input")
        suffix = ""
        if args not in (None, {}, ""):
            rendered = args if isinstance(args, str) else json.dumps(args, ensure_ascii=False)
            if len(rendered) > 120:
                rendered = rendered[:117] + "..."
            suffix = f" {rendered}"
        self._newline_if_needed()
        ui.line(f"→ {tool}{suffix}", style="cyan")
        self._line_open = False

    def tool_result(self, data: dict[str, Any]) -> None:
        if not self._human:
            return
        status = data.get("status") or "completed"
        duration = data.get("duration_ms")
        tail = f" ({duration} ms)" if duration is not None else ""
        self._newline_if_needed()
        ui.line(f"  · tool {status}{tail}", style="dim")
        self._line_open = False

    def permission(self, request: dict[str, Any], decision: str, *, source: str = "auto") -> None:
        if not self._human:
            return
        label = f"{request.get('tool') or 'tool'} {request.get('title') or ''}".strip()
        self._newline_if_needed()
        ui.line(f"  · permission {label}: {decision} ({source})", style="yellow")
        self._line_open = False

    def policy(self, tool: str | None, scope: str | None) -> None:
        """Record a ``permission.resolved{by:"policy"}`` for the turn summary.

        Nothing is printed here: one line per event is exactly the noise this
        replaces. ``finish`` writes the folded line(s) (or the NDJSON records).
        """
        self.policy_tally.add(tool, scope)

    def flush_policy(self) -> None:
        """Write the folded policy line(s); idempotent, called from ``finish``."""

        if self._policy_flushed:
            return
        self._policy_flushed = True
        groups = self.policy_tally.groups()
        if not groups:
            return
        for tool, scope, count in groups:
            if self.mode == "json":
                # Structured record, one per bucket — never human prose on stdout.
                self.local(
                    "nini.policy",
                    {"tool": tool or None, "scope": scope, "count": count},
                )
                continue
            self._newline_if_needed()
            ui.line(f"· {policy_text(tool, scope, count)}", style="dim")
        self._line_open = False

    def notice(self, text: str, *, style: str | None = None) -> None:
        if not self._human:
            return
        self._newline_if_needed()
        ui.line(text, style=style)
        self._line_open = False

    def summary(self, result, session_id: str) -> None:
        self._newline_if_needed()
        if self.mode == "json":
            self.local(
                "nini.run.summary",
                {
                    "session": session_id,
                    "status": result.status,
                    "elapsed_s": round(result.elapsed, 3),
                    "usage": result.usage,
                    "message_id": result.message_id,
                    "error": result.error,
                },
            )
            return
        parts = [
            ui.fmt_duration(result.elapsed),
            ui.fmt_usage(result.usage),
            f"session {session_id}",
        ]
        if result.status != "done":
            parts.insert(0, result.status)
        ui.line("· " + " · ".join(parts), style="dim")

    def finish(self) -> None:
        self._text_stream.finish()
        self.flush_policy()
        self._newline_if_needed()


__all__ = ["EventPrinter", "FenceStream"]
