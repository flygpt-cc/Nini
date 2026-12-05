"""Folded rendering of §23 policy approvals (``by="policy"``).

A granted scope answers every tool call it covers, so one turn can produce a
dozen ``permission.resolved{by:"policy"}`` events in a row. Printing each one
filled the terminal with identical lines:

    已按本会话授权放行 bash
    已按本会话授权放行 bash
    ... (×12)

:class:`PolicyTally` folds them per ``(tool, scope)`` and renders **one** line
per bucket when the turn ends:

    · 已按「本会话」授权自动放行 bash ×12

Kept dependency-free (only ``i18n``) so it is testable without a terminal and
shared by ``nini run`` / ``nini attach`` / the TUI transcript.
"""

from __future__ import annotations

from nini_cli.i18n import t

#: Scope → catalog key. The wildcard (`*`) turn grant reads 「本轮全部」 so the
#: user can tell "this tool this turn" from "every tool this turn".
_SCOPE_KEYS = {
    "turn": "approval.scopeName.turn",
    "session": "approval.scopeName.session",
    "once": "approval.scopeName.once",
}


def scope_name(tool: str | None, scope: str | None) -> str:
    """Human name of the grant a policy approval came from."""

    if scope == "turn" and tool == "*":
        return t("approval.scopeName.all")
    key = _SCOPE_KEYS.get(scope or "once", "approval.scopeName.once")
    return t(key)


#: Pseudo-tool the service asks about before a tool leaves the workspace
#: (contract §21.1). It travels on the wire under this name; only its *label*
#: is translated, because 「对 external_path 授权」 explains nothing.
EXTERNAL_PATH = "external_path"


def tool_name(tool: str | None) -> str:
    """``*`` → 全部工具; missing → 该操作; ``external_path`` → 工作区外路径."""

    if tool == "*":
        return t("approval.toolAll")
    if tool == EXTERNAL_PATH:
        return t("approval.tool.externalPath")
    return tool or t("approval.toolFallback")


def policy_text(tool: str | None, scope: str | None, count: int) -> str:
    """「已按「本会话」授权自动放行 bash ×12」."""

    n = int(count) if isinstance(count, int) and count > 0 else 1
    return t(
        "approval.policyAuto",
        scope=scope_name(tool, scope),
        tool=tool_name(tool),
        count=n,
    )


class PolicyTally:
    """Per-turn counter of policy approvals, grouped by ``(tool, scope)``."""

    def __init__(self) -> None:
        # Insertion order = first time the bucket was seen, so the lines read
        # in the order the tools actually ran.
        self._counts: dict[tuple[str, str], int] = {}

    def add(self, tool: str | None, scope: str | None) -> int:
        key = ((tool or "").strip(), (scope or "once").strip())
        count = self._counts.get(key, 0) + 1
        self._counts[key] = count
        return count

    def groups(self) -> list[tuple[str, str, int]]:
        return [(tool, scope, count) for (tool, scope), count in self._counts.items()]

    @property
    def total(self) -> int:
        return sum(self._counts.values())

    def __bool__(self) -> bool:
        return bool(self._counts)

    def clear(self) -> None:
        self._counts.clear()


__all__ = ["EXTERNAL_PATH", "PolicyTally", "policy_text", "scope_name", "tool_name"]
