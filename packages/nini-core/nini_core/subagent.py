"""Subagent fan-in contract, budgets and the attached cancellation cascade.

Implements the *order-independent* half of the subagent design:

* ADR-0014 — per-child budget caps, fan-in summary contract, dependency cycles.
* ADR-0020 — Agent as Tool: the child returns a summary, it never takes over
  the parent's conversation.
* ADR-0021 — attached cancellation: parent dies ⇒ child dies, with a forced
  terminal state as the orphan fallback.

Deliberately **not** here: spawning a child turn. That needs the S2 admission
layer first (``docs/arch-design/plan/…-build-plan.md``: "子代理与后台 job 必须
晚于 S2，否则绕过全局配额"), and ``ToolContext`` currently has no handle that
can reach an :class:`~nini_core.agent.Agent`. Shipping a spawner before those
two land would create exactly the quota bypass the plan forbids, so this module
stays a pure contract: no session writes, no provider calls, no I/O.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

from .tokens import tokens_est_hi

log = logging.getLogger("nini_core.subagent")


#: ADR-0014 §2. 3 × 60k = 180k = 45% of the 400k parent turn, leaving room for
#: the parent itself and a second wave.
SUBAGENT_TURN_BUDGET_TOKENS = 60_000
SUBAGENT_TURN_BUDGET_SECONDS = 900.0
SUBAGENT_MAX_PARALLEL_PER_PARENT = 3
#: ADR-0014 §2: stops recursive explosion (parent → child → grandchild → …).
SUBAGENT_MAX_DEPTH = 2

#: ADR-0014 §4: the parent only ever receives a summary this small, so fan-in
#: cost is `children × 500` rather than `children × transcript length`.
FAN_IN_MAX_TOKENS = 500

#: ADR-0021 §3: how long the cascade waits for a child to confirm its own end
#: before forcing the terminal state.
ABORT_CONFIRM_TIMEOUT_SECONDS = 10.0


@dataclass(slots=True)
class SubagentSummary:
    """The single object a child hands back to its parent (ADR-0014 §4).

    ``ok=False`` still carries a usable object: the parent needs ``reason`` to
    decide between re-dispatching and degrading to a serial plan, and
    ``partial`` says whether anything at all was written.
    """

    ok: bool
    label: str
    conclusion: str = ""
    files_touched: list[str] = field(default_factory=list)
    open_questions: list[str] = field(default_factory=list)
    reason: str = ""
    partial: bool = False
    #: Set by :meth:`fit` when the conclusion had to be cut to meet the cap.
    truncated: bool = False

    def to_dict(self) -> dict[str, Any]:
        if not self.ok:
            payload: dict[str, Any] = {"ok": False, "label": self.label, "reason": self.reason}
            if self.partial:
                payload["partial"] = True
            return payload
        payload = {
            "ok": True,
            "label": self.label,
            "conclusion": self.conclusion,
            "files_touched": list(self.files_touched),
            "open_questions": list(self.open_questions),
        }
        if self.truncated:
            # Visible, not silently swallowed: the parent learns that detail was
            # dropped instead of assuming the conclusion is complete.
            payload["truncated"] = True
        return payload

    def render(self) -> str:
        """Compact JSON — the exact bytes charged against ``FAN_IN_MAX_TOKENS``."""

        import json

        return json.dumps(self.to_dict(), ensure_ascii=False, separators=(",", ":"))

    def tokens(self) -> float:
        return tokens_est_hi(self.render())

    def fit(self, limit: int = FAN_IN_MAX_TOKENS) -> SubagentSummary:
        """Cut this summary down until it fits ``limit`` estimated tokens.

        Order of sacrifice is deliberate: ``open_questions`` first (the parent can
        re-dispatch), then the tail of ``conclusion`` (binary search, so a long
        conclusion loses as few characters as possible). ``files_touched`` is
        **never** dropped — it is the write-conflict signal at merge time. If even
        the bare summary cannot fit, ``conclusion`` is emptied rather than
        exceeding the cap: a hard budget is a hard budget.
        """

        if tokens_est_hi(self.render()) <= limit:
            return self

        self.open_questions = []
        self.truncated = True
        if tokens_est_hi(self.render()) <= limit:
            return self

        original = self.conclusion
        low, high = 0, len(original)
        while low < high:
            mid = (low + high + 1) // 2
            self.conclusion = original[:mid]
            if tokens_est_hi(self.render()) <= limit:
                low = mid
            else:
                high = mid - 1
        self.conclusion = original[:low]
        # A mid-string cut can split a surrogate pair's visual unit; strip any
        # dangling whitespace so the parent never gets a ragged edge.
        self.conclusion = self.conclusion.rstrip()
        return self


def depth_exceeded(depth: int) -> bool:
    """True when a child at ``depth`` may not spawn further (ADR-0014 §2).

    ``depth`` is the child's own depth: a root session spawning its first child
    passes 1, so ``SUBAGENT_MAX_DEPTH == 2`` still permits a grandchild.
    """

    return depth > SUBAGENT_MAX_DEPTH


class DependencyCycle(ValueError):
    """``depends_on`` formed a cycle — rejected at enqueue, before any spawn."""

    def __init__(self, cycle: Sequence[str]) -> None:
        self.cycle = list(cycle)
        super().__init__("subagent depends_on cycle: " + " -> ".join(self.cycle))


def check_acyclic(depends_on: dict[str, Iterable[str]]) -> None:
    """Raise :class:`DependencyCycle` if ``depends_on`` is not a DAG.

    ADR-0014 §5 requires the check at *enqueue* time. A cycle would otherwise
    deadlock the orchestrator with every shard waiting on another, and the
    parent would sit until its 900 s wall clock expired for no reason.
    """

    WHITE, GREY, BLACK = 0, 1, 2
    colour: dict[str, int] = {}
    for start in depends_on:
        if colour.get(start, WHITE) != WHITE:
            continue
        # Iterative DFS: a deep graph must not blow the recursion limit.
        stack: list[tuple[str, bool]] = [(start, False)]
        path: list[str] = []
        while stack:
            node, leaving = stack.pop()
            if leaving:
                colour[node] = BLACK
                path.pop()
                continue
            if colour.get(node, WHITE) == BLACK:
                continue
            if colour.get(node, WHITE) == GREY:
                raise DependencyCycle([*path, node])
            colour[node] = GREY
            path.append(node)
            stack.append((node, True))
            for dep in depends_on.get(node, ()):
                if colour.get(dep, WHITE) == GREY:
                    raise DependencyCycle([*path, dep])
                if colour.get(dep, WHITE) == WHITE:
                    stack.append((dep, False))


async def run_attached[T](
    work: Awaitable[T],
    *,
    child_id: str,
    abort_child: Callable[[str], Awaitable[bool]],
    force_cancel: Callable[[str], Awaitable[None]],
    timeout: float = ABORT_CONFIRM_TIMEOUT_SECONDS,
) -> T:
    """Await a child's work; on parent cancellation, take the child down first.

    ADR-0021 §3, step by step:

    1. ``await shield(work)`` so a parent cancel does not simply orphan the task.
    2. On ``CancelledError`` call ``abort_child`` (the runtime's ``agent.abort``
       with ``wait=True``), giving the child a chance to emit its own single
       ``turn.finished``.
    3. If that does not confirm within ``timeout``, ``force_cancel`` and log
       ``subagent_abort_orphan_forced`` — the异常 path ADR-0021 expects to be 0.
    4. Re-raise, so the parent's own cancellation still completes.

    A child that fails normally propagates its exception untouched: failure
    isolation (ADR-0014 §5) is the caller's business, not this helper's.
    """

    task: asyncio.Task[T] = asyncio.ensure_future(work)
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        await _take_down(child_id, abort_child, force_cancel, timeout)
        raise
    finally:
        # An orphan is only acceptable on the path above; on every other exit a
        # still-pending child means we lost track of it.
        if not task.done():
            task.cancel()


async def _take_down(
    child_id: str,
    abort_child: Callable[[str], Awaitable[bool]],
    force_cancel: Callable[[str], Awaitable[None]],
    timeout: float,
) -> None:
    """Best-effort child teardown; never raises into the parent's cancel path."""

    confirmed = False
    try:
        confirmed = await asyncio.wait_for(abort_child(child_id), timeout=timeout)
    except TimeoutError:
        log.warning("subagent %s did not confirm abort within %.1fs", child_id, timeout)
    except Exception:  # noqa: BLE001 - teardown must not mask the cancellation
        log.exception("abort of subagent %s failed", child_id)

    if confirmed:
        return
    log.error(
        "subagent_abort_orphan_forced{child_id=%s}: forcing terminal state after %.1fs",
        child_id,
        timeout,
    )
    try:
        await force_cancel(child_id)
    except Exception:  # noqa: BLE001 - last resort, log and let the parent cancel
        log.exception("forced cancel of subagent %s failed", child_id)
