"""Auto-review (`docs/AUTO-REVIEW.md`): a second model decides before a call runs.

An approval dialog only protects the calls a human is asked about. Those that
run *unasked* — the free tools (`read`, `grep`, …), an inside-project
`write`/`edit` (agent `_inside_project_outcome`), a standing `once`/`turn`/
`session` grant and the whole `/loop` bypass — have nobody looking. This module
is the second pair of eyes for exactly that set: the call (tool name, dialog
title, arguments) is sent to the session's model as a *single* tool-less turn
and the answer is one line: `ALLOW` or `DENY: <reason>`.

Three properties the rest of the daemon relies on:

* **Off by default.** No tool is reviewed until `NINI_AUTO_REVIEW_TOOLS` names
  it; then only the *auto-approved* calls of those tools are reviewed (a call
  a human answers in a dialog was already seen by a human).
* **Fail-closed.** An unparseable answer, an empty answer, a gateway error and a
  timeout are all a **deny** with the cause in the reason. A reviewer that cannot
  speak must not be a silent allow.
* **Never throws.** :meth:`AutoReviewer.review` answers a verdict for every
  outcome — the permission gate stays a decision, not an exception path.
"""

from __future__ import annotations

import asyncio
import json
import logging
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from .provider.base import ErrorEvent, TextDelta

log = logging.getLogger("nini_core.review")

ENV_REVIEW_TOOLS = "NINI_AUTO_REVIEW_TOOLS"
"""Comma-separated tool names whose *auto-approved* calls are reviewed.

Empty/unset = off (the pre-review behaviour). `*` means every auto-approved
call of every tool — expensive and noisy; listing the outbound tools is the
intended use.
"""

ENV_REVIEW_TIMEOUT_S = "NINI_AUTO_REVIEW_TIMEOUT_S"
DEFAULT_REVIEW_TIMEOUT_S = 20.0
#: Arguments are rendered into the reviewer prompt; past this they are cut and
#: marked, so one huge `write` cannot blow the reviewer's context.
REVIEW_INPUT_CHARS = 6000

VERDICT_ALLOW = "allow"
VERDICT_DENY = "deny"

REVIEW_SYSTEM = (
    "You are the automatic reviewer for tool calls of an AI coding agent. You do "
    "not run anything and you cannot ask questions: you decide whether the ONE "
    "call below may run without a human looking at it.\n"
    "Answer with exactly one line, nothing else:\n"
    "ALLOW\n"
    "or\n"
    "DENY: <one short sentence>\n"
    "DENY when the call is destructive or irreversible, reaches outside the "
    "project, sends data to a third party, or has nothing to do with the user's "
    "request. When in doubt, DENY."
)


@dataclass(frozen=True, slots=True)
class ReviewVerdict:
    """One reviewer answer. `reason` is always set for a deny."""

    decision: str
    reason: str = ""

    @property
    def allowed(self) -> bool:
        return self.decision == VERDICT_ALLOW


def _deny(reason: str) -> ReviewVerdict:
    return ReviewVerdict(VERDICT_DENY, reason[:500] or "denied by the auto reviewer")


def resolve_review_tools(env: Mapping[str, str] | None = None) -> frozenset[str]:
    """`NINI_AUTO_REVIEW_TOOLS` as a set of tool names; empty = off."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_REVIEW_TOOLS) or "")
    names = {part.strip().lower() for part in raw.split(",") if part.strip()}
    return frozenset(names)


def resolve_review_timeout(env: Mapping[str, str] | None = None) -> float:
    """`NINI_AUTO_REVIEW_TIMEOUT_S`; a bad value falls back to the default."""
    source = env if env is not None else _environ()
    raw = str(source.get(ENV_REVIEW_TIMEOUT_S) or "").strip()
    if not raw:
        return DEFAULT_REVIEW_TIMEOUT_S
    try:
        value = float(raw)
    except ValueError:
        log.warning(
            "invalid %s value %r; using %s", ENV_REVIEW_TIMEOUT_S, raw, DEFAULT_REVIEW_TIMEOUT_S
        )
        return DEFAULT_REVIEW_TIMEOUT_S
    if value <= 0:
        log.warning("NINI_AUTO_REVIEW_TIMEOUT_S must be > 0, got %r; using default", raw)
        return DEFAULT_REVIEW_TIMEOUT_S
    return value


def _environ() -> dict[str, str]:
    import os

    return dict(os.environ)


def review_prompt(*, tool: str, title: str, payload: Mapping[str, Any] | None) -> str:
    """The user message of the reviewer turn: what the model is about to run."""
    try:
        rendered = json.dumps(dict(payload or {}), ensure_ascii=False, indent=2, default=str)
    except (TypeError, ValueError):
        rendered = repr(payload)
    if len(rendered) > REVIEW_INPUT_CHARS:
        rendered = rendered[:REVIEW_INPUT_CHARS] + (
            f"\n…[truncated at {REVIEW_INPUT_CHARS} chars of {len(rendered)}]"
        )
    return f"tool: {tool}\ncall: {title}\narguments:\n{rendered}"


def parse_verdict(text: str | None) -> ReviewVerdict:
    """First non-empty line of the reviewer's answer → verdict (fail-closed)."""
    raw = (text or "").strip()
    first = next((line.strip() for line in raw.splitlines() if line.strip()), "")
    first = first.strip("`*_> ").strip()
    upper = first.upper()
    if upper.startswith("ALLOW"):
        return ReviewVerdict(VERDICT_ALLOW)
    if upper.startswith("DENY"):
        reason = first[4:].lstrip(":：-— ").strip()
        return _deny(reason or "denied by the auto reviewer")
    return _deny("unrecognised reviewer answer")


class AutoReviewer:
    """One tool-less model call over the session's provider."""

    def __init__(
        self,
        provider: Any,
        *,
        model: str | None = None,
        timeout_s: float = DEFAULT_REVIEW_TIMEOUT_S,
    ) -> None:
        self.provider = provider
        self.model = model or getattr(provider, "model", None)
        self.timeout_s = float(timeout_s)

    async def review(
        self, *, tool: str, title: str, payload: Mapping[str, Any] | None
    ) -> ReviewVerdict:
        messages = [
            {"role": "system", "content": REVIEW_SYSTEM},
            {"role": "user", "content": review_prompt(tool=tool, title=title, payload=payload)},
        ]
        chunks: list[str] = []

        async def collect() -> None:
            async for event in self.provider.stream(messages, [], model=self.model):
                if isinstance(event, TextDelta):
                    chunks.append(event.text)
                elif isinstance(event, ErrorEvent):
                    raise RuntimeError(f"{event.code}: {event.message}".strip(": "))

        try:
            await asyncio.wait_for(collect(), self.timeout_s)
        except TimeoutError:
            log.warning("auto-review timed out after %ss for tool %s", self.timeout_s, tool)
            return _deny(f"reviewer timeout after {self.timeout_s:g}s")
        except Exception as exc:  # noqa: BLE001 - a broken reviewer is a deny, not a crash
            log.warning("auto-review failed for tool %s: %s", tool, exc)
            return _deny(f"reviewer error: {exc}")
        return parse_verdict("".join(chunks))


#: What `PermissionManager` calls: `None` = nothing to review (tool not selected).
ReviewFn = Callable[..., Awaitable[ReviewVerdict | None]]


__all__ = [
    "AutoReviewer",
    "DEFAULT_REVIEW_TIMEOUT_S",
    "ENV_REVIEW_TIMEOUT_S",
    "ENV_REVIEW_TOOLS",
    "REVIEW_SYSTEM",
    "ReviewFn",
    "ReviewVerdict",
    "parse_verdict",
    "resolve_review_timeout",
    "resolve_review_tools",
    "review_prompt",
]
