"""Permission approval shared by ``nini run`` and ``nini attach`` (ADR-0003).

The CLI is a first-class client: a tool call that needs approval must be
answerable **here**, not only in the GUI. A permission request can arrive after
the assistant message that triggered it already completed (the agent completes
the message, then executes the tool), so the turn must not end until the
session is idle *and* nothing is waiting for a decision.

The service only accepts ``allow`` / ``deny`` (``ResolvePermissionInput``), so
"always allow this tool" lives in the CLI: :class:`PermissionBroker` remembers
tool names for the rest of the command's life (a single ``run`` or one open
``attach`` REPL).

Decisions and where they come from:

===========  ===========================================================
``yes``      ``--yes``: allow everything without asking
``always``   earlier ``a`` answer for the same tool in this session
``you``      the human answered ``y`` / anything else means deny
``auto``     non-interactive (``--json``, ``--no-input``, no TTY): deny
``timeout``  nobody answered within the (default 30s) window: deny
``interrupt`` Ctrl-C while the prompt was up: deny, keep the client alive
===========  ===========================================================
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

from nini_cli import ui

DEFAULT_PROMPT_TIMEOUT = 30.0
PARAM_PREVIEW_CHARS = 500
CHOICES = "[y/N/a]"

Reader = Callable[[str, float], Awaitable[str | None]]
"""``(prompt, timeout) -> typed line``; ``None`` means nothing arrived in time."""


@dataclass(slots=True, frozen=True)
class Decision:
    """One answer to one permission request."""

    decision: str  # allow | deny
    source: str  # yes | always | you | auto | timeout | interrupt

    @property
    def allowed(self) -> bool:
        return self.decision == "allow"

    @property
    def refused(self) -> bool:
        """The human said no (or hit Ctrl-C): the turn went nowhere because of it."""
        return self.decision == "deny" and self.source in {"you", "interrupt"}

    @property
    def auto(self) -> bool:
        return self.source != "you"


def tool_name(request: dict[str, Any]) -> str:
    tool = request.get("tool")
    if isinstance(tool, dict):
        tool = tool.get("name") or tool.get("tool")
    return str(tool or "tool")


def request_label(request: dict[str, Any]) -> str:
    title = str(request.get("title") or "").strip()
    return f"{tool_name(request)} {title}".strip()


def parameter_preview(request: dict[str, Any], limit: int = PARAM_PREVIEW_CHARS) -> str:
    """JSON summary of the call arguments, truncated to ``limit`` characters."""
    payload = request.get("payload")
    if payload in (None, {}, ""):
        return ""
    rendered = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    rendered = " ".join(rendered.split())
    if len(rendered) > limit:
        return rendered[: limit - 3] + "..."
    return rendered


async def read_answer(prompt: str, timeout: float) -> str | None:
    """Default reader: one line from stdin, ``None`` when nothing was typed.

    Runs the blocking read off the event loop; the caller adds a hard cap so a
    stuck read can never hang the CLI.
    """
    from nini_cli.cli_util import read_line

    return await asyncio.to_thread(read_line, prompt, timeout)


class PermissionBroker:
    """Decides every ``permission.requested`` for one command invocation."""

    def __init__(
        self,
        *,
        interactive: bool,
        allow_all: bool = False,
        timeout: float = DEFAULT_PROMPT_TIMEOUT,
        reader: Reader | None = None,
        notice: Callable[[str], None] | None = None,
    ) -> None:
        self.interactive = bool(interactive)
        self.allow_all = bool(allow_all)
        self.timeout = max(float(timeout), 0.0)
        self.reader = reader
        self.notice = notice or (lambda text: ui.line(text, style="yellow"))
        self.always: set[str] = set()

    # ------------------------------------------------------------------ api
    async def decide(self, request: dict[str, Any]) -> Decision:
        tool = tool_name(request)
        if self.allow_all:
            return Decision("allow", "yes")
        if tool in self.always:
            return Decision("allow", "always")
        if not self.interactive:
            return Decision("deny", "auto")
        return await self._ask(request, tool)

    # ------------------------------------------------------------ internals
    async def _ask(self, request: dict[str, Any], tool: str) -> Decision:
        _render_request(request, self.notice)
        prompt = f"Allow {tool}? {CHOICES} "
        reader = self.reader or read_answer
        call = reader(prompt, self.timeout)
        try:
            if self.timeout > 0:
                answer = await asyncio.wait_for(call, self.timeout + _READER_SLACK)
            else:  # 0 = wait forever
                answer = await call
        except TimeoutError:
            self.notice(f"no answer in {self.timeout:g}s — denying {tool}")
            return Decision("deny", "timeout")
        except asyncio.CancelledError:
            # Ctrl-C with the prompt up: deny *this* request and keep the turn
            # (and the REPL) alive instead of tearing the client down.
            _uncancel()
            self.notice(f"permission interrupted — denying {tool}")
            return Decision("deny", "interrupt")
        except (EOFError, OSError):
            return Decision("deny", "you")

        if answer is None:
            # The reader's own timeout fired (e.g. select() saw nothing to read).
            self.notice(f"no answer in {self.timeout:g}s — denying {tool}")
            return Decision("deny", "timeout")

        choice = (answer or "").strip().lower()
        if choice in {"a", "always", "all"}:
            self.always.add(tool)
            return Decision("allow", "always")
        if choice in {"y", "yes"}:
            return Decision("allow", "you")
        if choice not in {"", "n", "no"}:
            self.notice(f"unrecognised answer {choice!r} — treating it as no")
        return Decision("deny", "you")


_READER_SLACK = 0.25
"""Extra time allowed on top of the prompt timeout before we force a deny."""


def _render_request(
    request: dict[str, Any], notice: Callable[[str], None]
) -> None:
    notice(f"permission requested: {request_label(request)}")
    preview = parameter_preview(request)
    if preview:
        notice(f"  {preview}")


def _uncancel() -> None:
    """Swallow one cancellation so the turn keeps running after Ctrl-C."""
    task = asyncio.current_task()
    uncancel = getattr(task, "uncancel", None)
    if uncancel is None:  # pragma: no cover - Python < 3.11
        return
    while task is not None and task.cancelling():
        uncancel()


__all__ = [
    "DEFAULT_PROMPT_TIMEOUT",
    "Decision",
    "PARAM_PREVIEW_CHARS",
    "PermissionBroker",
    "parameter_preview",
    "read_answer",
    "request_label",
    "tool_name",
]
