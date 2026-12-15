"""Permission approval shared by ``nini run`` and ``nini attach`` (ADR-0003).

The CLI is a first-class client: a tool call that needs approval must be
answerable **here**, not only in the GUI. A permission request can arrive after
the assistant message that triggered it already completed (the agent completes
the message, then executes the tool), so the turn must not end until the
session is idle *and* nothing is waiting for a decision.

Batch approval (contract §23)
-----------------------------
One task used to ask a dozen times in a row. The prompt therefore offers a
scope per answer, and the scope is sent to the service so the *service* keeps the
grant (other clients see the same rules):

=============================  ==========================================
``y``                          allow this one call (``scope="once"``)
``a``                          allow this tool for the rest of the session
``t``                          allow this tool for the rest of this turn
``A``                          allow **every** tool for the rest of this turn
``N`` / ``n`` / anything else   deny
=============================  ==========================================

The letters are case-sensitive (``a`` ≠ ``A``). A local ``always`` set stays as a
fallback for services that predate §23: if an old daemon ignores ``scope``, the
CLI still does not ask again for that tool in this command.

Decisions and where they come from:

===========  ===========================================================
``yes``      ``--yes``: allow everything without asking
``always``   earlier ``a`` answer for the same tool in this session
``you``      the human answered ``y`` / ``t`` / ``A`` / anything else deny
``auto``     non-interactive (``--json``, ``--no-input``, no TTY): deny
``timeout``  nobody answered within the (default 30s) window: deny
``interrupt`` Ctrl-C while the prompt was up: deny, keep the client alive
``host_only`` a non-host caller cannot settle a host-only ask: wait, never prompt
===========  ===========================================================

T1110: the CLI is a host-token client (``/api/info.actor_role == "host"``), so a
host-only ask is its own to approve. The role-aware guard below still keeps a
future patched/guest connection from drawing a dead approve prompt.
"""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from nini_cli import ui
from nini_cli.i18n import t
from nini_cli.policy import EXTERNAL_PATH

DEFAULT_PROMPT_TIMEOUT = 30.0
PARAM_PREVIEW_CHARS = 500


def choices() -> str:
    """The letters are stable; only the labels are localized (contract §23)."""
    return t("cli.permission.choices")


ALL_TOOLS = "*"

Reader = Callable[[str, float], Awaitable[str | None]]
"""``(prompt, timeout) -> typed line``; ``None`` means nothing arrived in time."""


@dataclass(slots=True, frozen=True)
class Decision:
    """One answer to one permission request."""

    decision: str  # allow | deny
    source: str  # yes | always | you | auto | timeout | interrupt | host_only
    scope: str = "once"  # once | turn | session (contract §23)
    tool: str | None = None  # the granted tool; "*" = every tool this turn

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


def permission_host_only(request: Mapping[str, Any], data: Mapping[str, Any] | None = None) -> bool:
    """T1110: read ``host_only`` from the event data (top level) or the request.

    The service writes the derived boolean at the top level of a runtime ask and
    the host-only queue view also echoes it inside ``request``; either true means
    only the machine owner may settle it.
    """
    if isinstance(data, Mapping) and data.get("host_only") is True:
        return True
    return request.get("host_only") is True


def waits_for_host(host_only: object, actor_role: object) -> bool:
    """A paired visitor (``member`` / ``admin``) cannot settle a host-only ask.

    Same role rule as web/mobile (`isGuestConnection`): the host (or an old
    daemon that does not report ``actor_role`` on this direct CLI connection)
    may still approve. A guest sees a waiting line, never an allowed prompt.
    """
    return host_only is True and actor_role in {"member", "admin"}


def tool_name(request: dict[str, Any]) -> str:
    tool = request.get("tool")
    if isinstance(tool, dict):
        tool = tool.get("name") or tool.get("tool")
    return str(tool or "tool")


def tool_label(request: dict[str, Any]) -> str:
    """Display name for the request's tool.

    Split from `tool_name` on purpose: that one is the *wire* value — it keys the
    `always` set and travels back inside `scope` grants, so translating it would
    send 「工作区外路径」 where the service expects `external_path`. Only what a
    person reads is translated here.
    """
    raw = tool_name(request)
    if raw == EXTERNAL_PATH:
        return t("approval.tool.externalPath")
    return raw


def request_label(request: dict[str, Any]) -> str:
    title = str(request.get("title") or "").strip()
    return f"{tool_label(request)} {title}".strip()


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
        actor_role: str | None = None,
    ) -> None:
        self.interactive = bool(interactive)
        self.actor_role = actor_role
        self.allow_all = bool(allow_all)
        self.timeout = max(float(timeout), 0.0)
        self.reader = reader
        self.notice = notice or (lambda text: ui.line(text, style="yellow"))
        self.always: set[str] = set()

    # ------------------------------------------------------------------ api
    async def decide(self, request: dict[str, Any], *, host_only: bool = False) -> Decision:
        if waits_for_host(host_only or permission_host_only(request), self.actor_role):
            self.notice(t("cli.permission.hostOnly.waiting", label=request_label(request)))
            return Decision("deny", "host_only")
        tool = tool_name(request)
        if self.allow_all:
            return Decision("allow", "yes")
        if tool in self.always:
            return Decision("allow", "always", scope="session", tool=tool)
        if not self.interactive:
            return Decision("deny", "auto")
        return await self._ask(request, tool)

    # ------------------------------------------------------------ internals
    async def _ask(self, request: dict[str, Any], tool: str) -> Decision:
        _render_request(request, self.notice)
        # `tool` stays raw for the grants below; only the wording is translated.
        label = tool_label(request)
        prompt = t("cli.permission.prompt", tool=label, choices=choices())
        reader = self.reader or read_answer
        call = reader(prompt, self.timeout)
        try:
            if self.timeout > 0:
                answer = await asyncio.wait_for(call, self.timeout + _READER_SLACK)
            else:  # 0 = wait forever
                answer = await call
        except TimeoutError:
            self.notice(t("cli.permission.timeout", seconds=f"{self.timeout:g}", tool=label))
            return Decision("deny", "timeout")
        except asyncio.CancelledError:
            # Ctrl-C with the prompt up: deny *this* request and keep the turn
            # (and the REPL) alive instead of tearing the client down.
            _uncancel()
            self.notice(t("cli.permission.interrupted", tool=label))
            return Decision("deny", "interrupt")
        except (EOFError, OSError):
            return Decision("deny", "you")

        if answer is None:
            # The reader's own timeout fired (e.g. select() saw nothing to read).
            self.notice(t("cli.permission.timeout", seconds=f"{self.timeout:g}", tool=label))
            return Decision("deny", "timeout")

        # Case-sensitive on purpose: `a` (this tool, this session) and `A` (every
        # tool, this turn) are different grants, and the prompt says so.
        choice = (answer or "").strip()
        if choice in {"a", "always", "all"}:
            self.always.add(tool)
            return Decision("allow", "always", scope="session", tool=tool)
        if choice == "t":
            return Decision("allow", "you", scope="turn", tool=tool)
        if choice == "A":
            # `A`: allow every tool for the rest of this turn (contract §23).
            return Decision("allow", "you", scope="turn", tool=ALL_TOOLS)
        if choice in {"y", "yes"}:
            return Decision("allow", "you")
        if choice not in {"", "n", "N", "no", "No", "deny"}:
            self.notice(t("cli.permission.unrecognised", choice=repr(choice)))
        return Decision("deny", "you")


_READER_SLACK = 0.25
"""Extra time allowed on top of the prompt timeout before we force a deny."""


def _render_request(request: dict[str, Any], notice: Callable[[str], None]) -> None:
    notice(t("cli.permission.requested", label=request_label(request)))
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
    "ALL_TOOLS",
    "permission_host_only",
    "waits_for_host",
    "DEFAULT_PROMPT_TIMEOUT",
    "Decision",
    "PARAM_PREVIEW_CHARS",
    "PermissionBroker",
    "choices",
    "parameter_preview",
    "read_answer",
    "request_label",
    "tool_label",
    "tool_name",
]
