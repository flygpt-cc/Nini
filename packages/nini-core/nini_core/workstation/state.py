"""Task state machine for the Nini Agent Workstation (core.task.state).

Reference: architecture doc §5.1. The transition table is closed on purpose:

* ``needs_human`` edges are resolved by ``blocked_from`` (see
  :func:`resolve_needs_human_action`), so a task waiting in ``needs_human`` can
  only leave towards a state its blocked phase actually supports;
* ``verifying`` only reaches ``executing`` through a retry (never re-enters
  ``verifying`` in place — an approval must spend a new attempt);
* ``failed`` / ``cancelled`` have no outgoing edges (not reopenable — a new
  Task is required); ``passed`` / ``reverted`` can only be reopened by the host
  into ``executing`` (new attempt) or ``passed -> reverted``.
"""

from __future__ import annotations

from collections.abc import Iterable
from enum import Enum

from .models import TaskStatus

#: statuses with no outgoing edge for cancel purposes; only passed/reverted may
#: be reopened by the host into ``executing``.
TERMINAL_STATUSES: frozenset[str] = frozenset({"passed", "reverted", "failed", "cancelled"})

#: terminal statuses that can NEVER be reopened.
FINAL_STATUSES: frozenset[str] = frozenset({"failed", "cancelled"})

#: statuses in which a task is actively being worked on.
ACTIVE_STATUSES: frozenset[str] = frozenset(
    {"pending", "planning", "awaiting_plan_approval", "executing", "verifying", "awaiting_merge"}
)

#: run statuses that count as an active run (partial unique index in the store).
ACTIVE_RUN_STATUSES: tuple[str, ...] = ("running", "verifying")
RUN_STATUSES: frozenset[str] = frozenset(
    {"running", "verifying", "finished", "failed", "cancelled"}
)

#: complete transition table. Keys and targets are plain status values.
ALLOWED_TRANSITIONS: dict[str, frozenset[str]] = {
    # pending: start -> planning, or cancel.
    "pending": frozenset({"planning", "cancelled"}),
    # planning: contract valid -> executing; needs plan approval -> awaiting_plan_approval;
    # contract invalid / validator reject -> needs_human(blocked_from=planning); cancel.
    "planning": frozenset({"executing", "awaiting_plan_approval", "needs_human", "cancelled"}),
    # awaiting_plan_approval: approve -> executing, revise -> planning, reject -> cancelled.
    "awaiting_plan_approval": frozenset({"executing", "planning", "cancelled"}),
    # executing: phase_done -> verifying; budget/stuck -> needs_human; cancel.
    "executing": frozenset({"verifying", "needs_human", "cancelled"}),
    # verifying: pass -> passed (workspace) | awaiting_merge (worktree); retry -> executing;
    # exhausted / no progress / verifier error -> needs_human(blocked_from=verifying); cancel.
    "verifying": frozenset({"passed", "awaiting_merge", "executing", "needs_human", "cancelled"}),
    # awaiting_merge: approved + merged + tree matches -> passed; rejected/conflict ->
    # needs_human(blocked_from=awaiting_merge); cancel.
    "awaiting_merge": frozenset({"passed", "needs_human", "cancelled"}),
    # needs_human: targets are decided by blocked_from + action (resolve_needs_human_action).
    "needs_human": frozenset({"planning", "executing", "awaiting_merge", "failed", "cancelled"}),
    # passed: rollback -> reverted; host reopen -> executing (new attempt).
    "passed": frozenset({"reverted", "executing"}),
    # reverted: host reopen -> executing (new attempt).
    "reverted": frozenset({"executing"}),
    # failed / cancelled: final, never reopened.
    "failed": frozenset(),
    "cancelled": frozenset(),
}

#: states from which a task may legally enter ``needs_human`` (blocked_from values).
BLOCKABLE_STATUSES: frozenset[str] = frozenset(
    {"planning", "executing", "verifying", "awaiting_merge"}
)

#: default ``phase`` for a status, when the caller does not set one explicitly.
STATUS_PHASE: dict[str, str] = {
    "pending": "plan",
    "planning": "plan",
    "awaiting_plan_approval": "plan",
    "executing": "execute",
    "verifying": "verify",
    "awaiting_merge": "deliver",
    "passed": "deliver",
    "reverted": "deliver",
}

#: actions accepted by :func:`resolve_needs_human_action`.
NEEDS_HUMAN_ACTIONS: frozenset[str] = frozenset(
    {
        "approve",
        "reject",
        "cancel",
        "extend_budget",
        "retry_new_attempt",
        "revise_contract",
        "resume_merge",
    }
)

#: ``approve`` / ``extend_budget`` targets keyed by ``blocked_from``.
_APPROVE_TARGETS: dict[str, str] = {
    "planning": "planning",
    "executing": "executing",
    "awaiting_merge": "awaiting_merge",
}


class InvalidTransition(ValueError):
    """Raised when a transition is not in :data:`ALLOWED_TRANSITIONS`."""

    def __init__(self, src: str, dst: str, reason: str | None = None) -> None:
        self.src = src
        self.dst = dst
        self.reason = reason
        message = f"invalid task transition {src} -> {dst}"
        if reason:
            message = f"{message} ({reason})"
        super().__init__(message)


def status_value(status: str | TaskStatus | Enum) -> str:
    """Normalise a status-like value to its plain string, rejecting unknowns."""
    raw = status.value if isinstance(status, Enum) else str(status)
    value = raw.strip().lower()
    if value not in ALLOWED_TRANSITIONS:
        raise ValueError(f"unknown task status: {status!r}")
    return value


def is_terminal(status: str | TaskStatus | Enum) -> bool:
    try:
        return status_value(status) in TERMINAL_STATUSES
    except ValueError:
        return False


def is_active(status: str | TaskStatus | Enum) -> bool:
    try:
        return status_value(status) in ACTIVE_STATUSES
    except ValueError:
        return False


def phase_for_status(status: str | TaskStatus | Enum) -> str | None:
    """Default phase for a status, or ``None`` when the current phase is kept."""
    try:
        return STATUS_PHASE.get(status_value(status))
    except ValueError:
        return None


def can_transition(src: str | TaskStatus | Enum, dst: str | TaskStatus | Enum) -> bool:
    """True when ``src -> dst`` is an allowed edge of the task state machine."""
    try:
        source = status_value(src)
        target = status_value(dst)
    except ValueError:
        return False
    return target in ALLOWED_TRANSITIONS[source]


def assert_transition(
    src: str | TaskStatus | Enum,
    dst: str | TaskStatus | Enum,
    *,
    reason: str | None = None,
) -> str:
    """Return the normalised target status, or raise :class:`InvalidTransition`."""
    try:
        source = status_value(src)
        target = status_value(dst)
    except ValueError as exc:
        raise InvalidTransition(str(src), str(dst), reason or str(exc)) from exc
    if target not in ALLOWED_TRANSITIONS[source]:
        raise InvalidTransition(source, target, reason)
    return target


def _parse_actions(action: str | Iterable[str]) -> list[str]:
    if isinstance(action, str):
        raw_parts: list[str] = []
        for chunk in action.replace(",", "+").split("+"):
            raw_parts.append(chunk)
    else:
        raw_parts = [str(part) for part in action]
    actions: list[str] = []
    for raw in raw_parts:
        name = raw.strip().lower()
        if not name:
            continue
        if name not in NEEDS_HUMAN_ACTIONS:
            raise ValueError(f"unknown needs_human action: {raw!r}")
        if name not in actions:
            actions.append(name)
    if not actions:
        raise ValueError("needs_human action is required")
    return actions


def resolve_needs_human_action(
    blocked_from: str | TaskStatus | Enum, action: str | Iterable[str]
) -> str:
    """Resolve the target status for a ``needs_human`` decision.

    ``blocked_from`` is the status the task entered ``needs_human`` from; the
    action semantics are closed by it (architecture doc §5.1):

    * ``approve``: ``planning -> planning`` (after contract revision),
      ``executing -> executing``, ``awaiting_merge -> awaiting_merge``
      (resume merge). From ``verifying`` an approval MUST pick
      ``retry_new_attempt`` or ``revise_contract`` — never re-enter
      ``verifying`` in place.
    * ``reject`` -> ``failed``; ``cancel`` -> ``cancelled``.
    * ``retry_new_attempt`` -> ``executing`` (new attempt; from ``verifying`` /
      ``executing`` / ``awaiting_merge``).
    * ``revise_contract`` -> ``planning`` (new contract version).
    * ``resume_merge`` -> ``awaiting_merge`` (only from ``awaiting_merge``).
    * ``extend_budget`` -> back to ``blocked_from`` for ``planning`` /
      ``executing`` / ``awaiting_merge``; from ``verifying`` it MUST be combined
      with ``retry_new_attempt`` (``"extend_budget+retry_new_attempt"`` or an
      iterable of both) and then goes to ``executing``.

    Compound actions may be passed as ``"a+b"`` / ``"a,b"`` or an iterable.
    Raises :class:`ValueError` for unknown actions or illegal combinations.
    """
    try:
        blocked = status_value(blocked_from)
    except ValueError as exc:
        raise ValueError(f"invalid blocked_from: {blocked_from!r}") from exc
    if blocked not in BLOCKABLE_STATUSES:
        raise ValueError(f"status {blocked!r} cannot block a task in needs_human")

    actions = _parse_actions(action)

    if len(actions) == 1:
        name = actions[0]
        if name == "reject":
            return "failed"
        if name == "cancel":
            return "cancelled"
        if name == "retry_new_attempt":
            if blocked not in {"verifying", "executing", "awaiting_merge"}:
                raise ValueError(f"retry_new_attempt not allowed from blocked_from={blocked!r}")
            return "executing"
        if name == "revise_contract":
            if blocked not in {"verifying", "planning", "executing"}:
                raise ValueError(f"revise_contract not allowed from blocked_from={blocked!r}")
            return "planning"
        if name == "resume_merge":
            if blocked != "awaiting_merge":
                raise ValueError(f"resume_merge only allowed from awaiting_merge, not {blocked!r}")
            return "awaiting_merge"
        if name == "approve":
            if blocked == "verifying":
                raise ValueError(
                    "approve from verifying requires retry_new_attempt or revise_contract"
                )
            target = _APPROVE_TARGETS.get(blocked)
            if target is None:
                raise ValueError(f"approve not allowed from blocked_from={blocked!r}")
            return target
        if name == "extend_budget":
            if blocked == "verifying":
                raise ValueError(
                    "extend_budget from verifying must be combined with retry_new_attempt"
                )
            target = _APPROVE_TARGETS.get(blocked)
            if target is None:
                raise ValueError(f"extend_budget not allowed from blocked_from={blocked!r}")
            return target
        raise ValueError(f"unknown needs_human action: {name!r}")  # pragma: no cover

    combo = frozenset(actions)
    if combo == {"extend_budget", "retry_new_attempt"}:
        if blocked not in {"verifying", "executing", "awaiting_merge"}:
            raise ValueError(
                f"extend_budget+retry_new_attempt not allowed from blocked_from={blocked!r}"
            )
        return "executing"
    if combo == {"extend_budget", "approve"} and blocked != "verifying":
        target = _APPROVE_TARGETS.get(blocked)
        if target is not None:
            return target
    if combo == {"extend_budget", "resume_merge"} and blocked == "awaiting_merge":
        return "awaiting_merge"
    raise ValueError(f"invalid needs_human action combination: {sorted(combo)}")


__all__ = [
    "ACTIVE_RUN_STATUSES",
    "ACTIVE_STATUSES",
    "ALLOWED_TRANSITIONS",
    "BLOCKABLE_STATUSES",
    "FINAL_STATUSES",
    "NEEDS_HUMAN_ACTIONS",
    "RUN_STATUSES",
    "STATUS_PHASE",
    "TERMINAL_STATUSES",
    "InvalidTransition",
    "assert_transition",
    "can_transition",
    "is_active",
    "is_terminal",
    "phase_for_status",
    "resolve_needs_human_action",
    "status_value",
]
