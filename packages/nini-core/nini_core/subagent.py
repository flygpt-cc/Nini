"""Subagent fan-in contract, budgets and the attached cancellation cascade.

Implements the *order-independent* half of the subagent design:

* ADR-0014 — per-child budget caps, fan-in summary contract, dependency cycles.
* ADR-0020 — Agent as Tool: the child returns a summary, it never takes over
  the parent's conversation.
* ADR-0021 — attached cancellation: parent dies ⇒ child dies, with a forced
  terminal state as the orphan fallback.

The spawner (:class:`SubagentOrchestrator`) lives here too, but it owns no I/O:
every effect — creating a session, starting a turn, aborting it, reading the
child's transcript — arrives as an injected callable, so this module never
touches a store or a provider and stays testable with fakes.

That spawner exists *before* the S2 admission layer, which the build plan forbids
in general ("子代理与后台 job 必须晚于 S2，否则绕过全局配额"). The reason it is
allowed to exist: it carries the minimum guard itself — one semaphore per parent
and one per process — so nothing fans out unbounded. When S2 lands those two
semaphores become admission callers; until then they are the only thing capping
subagent spend, so they must not be removed without a replacement.
"""

from __future__ import annotations

import asyncio
import logging
import time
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

#: ADR-0006: the provider concurrency window is 4 (canary 2). Inherited here so a
#: fan-out cannot open more provider streams than the daemon is allowed to hold.
GLOBAL_SUBAGENT_CONCURRENCY = 4

#: ADR-0020. The child's whole contract in one system append: it is a subagent,
#: nobody is watching, and the *only* thing that leaves this session is its last
#: assistant text. Without this a child happily narrates progress ("let me look
#: around…") and the parent's summary reads like a status log instead of an
#: answer. Stable text, not a per-call string, so it stays prompt-cacheable.
SUBAGENT_SYSTEM_PROMPT = """\
You are a subagent: a child session spawned by a parent agent through the `task` tool.

Your final assistant message is the *entire* result the parent will ever see. The
parent cannot read your transcript, your intermediate steps, or any file you did
not write — it receives only your last message, cut to fit a hard token cap.

Therefore:
- Do the work with your tools, then answer the question that was asked. No
  play-by-play, no "I will now…", no summary of what you are about to do.
- Lead with the finding. Keep it short: a few sentences, plus concrete details
  (paths, line numbers, values) that let the parent act without re-doing the work.
- If something blocked you, say exactly what and what you tried. A clear failure
  is worth more to the parent than a confident guess.
- Do not ask the parent questions; it cannot answer you mid-turn. If the task is
  ambiguous, pick the most reasonable reading, do it, and state the assumption.
"""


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


def detect_write_conflicts(summaries: Sequence[SubagentSummary]) -> dict[str, list[str]]:
    """Paths written by more than one child, mapped to the labels that wrote them.

    This is what ``files_touched`` exists for: ``fit()`` never drops it, on the
    promise that the parent can detect a merge conflict. Without this function
    that promise is unkept — the parent receives N path lists and has to compute
    the intersection itself, which no model does reliably.

    Only *duplicates* are returned. A path one child wrote is not a conflict, and
    reporting it would train the parent to ignore the field. Failed children are
    included: a child that wrote half a file and then died is exactly the case
    where its sibling's write needs re-checking.
    """

    writers: dict[str, list[str]] = {}
    for summary in summaries:
        # A label can repeat a path if the child wrote it twice; `dict.fromkeys`
        # keeps that from counting as a conflict with itself.
        for path in dict.fromkeys(summary.files_touched):
            writers.setdefault(path, [])
            if summary.label not in writers[path]:
                writers[path].append(summary.label)
    return {path: labels for path, labels in writers.items() if len(labels) > 1}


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


#: Defensive bound on a single ``task`` call. The semaphores cap how many run at
#: once, not how many exist: without this, one tool call could ask for 200 real
#: sessions and the fan-in would still be "legal". Same rationale as the
#: semaphores themselves — a stand-in until S2 admission answers "may I?".
SUBAGENT_MAX_PER_CALL = 8


class SubagentSpecError(RuntimeError):
    """A ``tasks=[...]`` batch is internally inconsistent; nothing was spawned.

    Raised for a duplicate label, a ``depends_on`` naming a spec that is not in
    the batch, and an over-size batch. Separate from :class:`SubagentLimitError`
    because the fix is different: this one is a *malformed request* the model can
    correct, that one is a cap it cannot.
    """

    def __init__(self, message: str, *, code: str = "subagent_spec") -> None:
        super().__init__(message)
        self.code = code


class SubagentLimitError(RuntimeError):
    """A spawn was refused by a hard cap, before any session was created."""

    def __init__(self, message: str, *, code: str = "subagent_limit") -> None:
        super().__init__(message)
        self.code = code


@dataclass(slots=True)
class SubagentSpec:
    """One child to spawn. ``label`` is what the parent sees in the fan-in.

    ``depends_on`` names *sibling labels* in the same batch (ADR-0014 §5): the
    child is not started until those have finished. It exists for the shard plans
    that cannot be fully parallel — "write the module" after "decide the module
    layout" — where a blind fan-out would have both children guess independently.
    """

    prompt: str
    label: str = "subagent"
    depends_on: tuple[str, ...] = ()


class SubagentOrchestrator:
    """Spawns children, enforces the caps, and folds their work into summaries.

    ADR-0020 *agent as tool*: a child is a real session with a real turn, but the
    parent only ever receives a :class:`SubagentSummary` — the child's transcript
    never enters the parent's context.

    Quota guard (why this class exists at all): the build plan requires subagents
    to sit *behind* a global concurrency limit. S2 admission is not built yet, so
    this class carries the minimum guard itself — ``SUBAGENT_MAX_PARALLEL_PER_PARENT``
    per parent and ``global_parallel`` per process. When S2 lands, these become
    admission callers instead of local semaphores; until then nothing else in the
    codebase limits concurrency, so removing them would uncap spend outright.

    Every dependency is injected, so the orchestration logic is testable without
    a store, a provider or a bus.
    """

    def __init__(
        self,
        *,
        create_child: Callable[[str, str], Awaitable[str]],
        start_child: Callable[[str, str], Awaitable[asyncio.Task[None]]],
        abort_child: Callable[[str], Awaitable[bool]],
        force_cancel: Callable[[str], Awaitable[None]],
        child_summary: Callable[[str], Awaitable[SubagentSummary]],
        depth_of: Callable[[str], Awaitable[int]],
        child_usage: Callable[[str], Awaitable[int]] | None = None,
        max_parallel: int = SUBAGENT_MAX_PARALLEL_PER_PARENT,
        global_parallel: int = GLOBAL_SUBAGENT_CONCURRENCY,
        abort_timeout: float = ABORT_CONFIRM_TIMEOUT_SECONDS,
    ) -> None:
        self.create_child = create_child
        self.start_child = start_child
        self.abort_child = abort_child
        self.force_cancel = force_cancel
        self.child_summary = child_summary
        self.depth_of = depth_of
        # ADR-0014 §3: the child's tokens are *its* spend, never the parent's.
        # Read from an injected callable so this module keeps owning no I/O.
        self.child_usage = child_usage
        self.max_parallel = max(int(max_parallel), 1)
        self.global_parallel = max(int(global_parallel), 1)
        self.abort_timeout = float(abort_timeout)
        self._global = asyncio.Semaphore(self.global_parallel)
        self._parents: dict[str, asyncio.Semaphore] = {}
        #: parent_id -> [tokens, wall_ms] spent by its children since the last
        #: drain. Drained by the parent's `turn.finished` (ADR-0014 §3).
        self._usage: dict[str, list[int]] = {}

    def _parent_sem(self, parent_id: str) -> asyncio.Semaphore:
        sem = self._parents.get(parent_id)
        if sem is None:
            sem = asyncio.Semaphore(self.max_parallel)
            self._parents[parent_id] = sem
        return sem

    async def run_one(self, parent_id: str, spec: SubagentSpec) -> SubagentSummary:
        """Spawn one child and wait for its summary. Never raises on child failure.

        Acquires its semaphores only after being called, so a caller that waits on
        a dependency *before* calling this holds no permit while waiting — which
        is what keeps a dependent shard from starving its own prerequisite.
        """

        depth = await self.depth_of(parent_id) + 1
        if depth_exceeded(depth):
            # ADR-0014 §2: refuse *before* creating anything, so a runaway tree
            # cannot leave empty sessions behind.
            raise SubagentLimitError(
                f"subagent depth {depth} exceeds the cap of {SUBAGENT_MAX_DEPTH}",
                code="subagent_depth_exceeded",
            )

        async with self._parent_sem(parent_id), self._global:
            started = time.monotonic()
            child_id = await self.create_child(parent_id, spec.label)
            try:
                task = await self.start_child(child_id, spec.prompt)
                await run_attached(
                    task,
                    child_id=child_id,
                    abort_child=self.abort_child,
                    force_cancel=self.force_cancel,
                    timeout=self.abort_timeout,
                )
            except asyncio.CancelledError:
                # ADR-0021: the parent was cancelled; the child is already down
                # (run_attached did that) and the cancellation must keep going.
                raise
            except Exception as exc:  # noqa: BLE001 - ADR-0014 §5 failure isolation
                log.warning("subagent %s failed: %s", child_id, exc)
                # A failed child still spent tokens and wall time; charging it
                # keeps the parent's cost report honest about what it bought.
                await self._record_usage(parent_id, child_id, started)
                return SubagentSummary(
                    ok=False,
                    label=spec.label,
                    reason=f"{type(exc).__name__}: {exc}",
                    partial=False,
                )
            summary = await self.child_summary(child_id)
            await self._record_usage(parent_id, child_id, started)
            return summary.fit(FAN_IN_MAX_TOKENS)

    async def _record_usage(self, parent_id: str, child_id: str, started: float) -> None:
        """Charge one child's spend to its parent (ADR-0014 §3).

        A cancellation is deliberately *not* recorded: the await below cannot run
        while unwinding, and the parent's own turn is ending anyway, so there is
        no `turn.finished` left to carry the numbers.
        """

        wall_ms = max(0, int((time.monotonic() - started) * 1000))
        tokens = 0
        if self.child_usage is not None:
            try:
                tokens = max(0, int(await self.child_usage(child_id)))
            except Exception:  # noqa: BLE001 - accounting must never fail a shard
                log.debug("no token usage for subagent %s", child_id, exc_info=True)
        bucket = self._usage.setdefault(parent_id, [0, 0])
        bucket[0] += tokens
        bucket[1] += wall_ms

    def drain_usage(self, parent_id: str) -> tuple[int, int]:
        """`(tokens, wall_ms)` its children spent, and reset the accumulator.

        Draining (not reading) is what keeps the numbers turn-scoped: the parent's
        `turn.finished` reports this turn's delegation, and a later turn starts
        from zero instead of inheriting the previous wave's bill.
        """

        bucket = self._usage.pop(parent_id, None)
        if bucket is None:
            return (0, 0)
        return (bucket[0], bucket[1])

    async def run_many(
        self, parent_id: str, specs: Sequence[SubagentSpec]
    ) -> list[SubagentSummary]:
        """Fan out, honouring ``depends_on``; results in request order.

        Three things happen before a single child exists, because ADR-0014 §5
        requires every one of them at *enqueue* time:

        * the batch is bounded (``SUBAGENT_MAX_PER_CALL``);
        * labels are unique — ``depends_on`` names labels, so two shards called
          ``explore`` make the graph ambiguous;
        * every ``depends_on`` resolves inside the batch, and the graph is a DAG.

        A dependent shard waits for its prerequisites *outside* the semaphores.
        ``run_one`` only takes permits once it is called, so a waiting shard holds
        none — which is what makes a dependency chain safe at the concurrency cap.

        A failed prerequisite is not a wave failure: its dependents are skipped
        with an ``ok=False`` summary that says so, and the parent gets every other
        result. That is the §5 failure-isolation rule — one bad shard must not cost
        the parent the whole wave.
        """

        batch = list(specs)
        if not batch:
            raise SubagentSpecError("tasks must not be empty", code="bad_arguments")
        # Depth is a property of the parent, not of a shard: every spec in the
        # batch would sit at the same depth. Checking it here refuses the whole
        # wave before any session exists, and keeps the cap error out of the
        # per-shard failure path where its reason would turn into "1 of 1
        # subagents failed" (the reason the parent needs is *depth*).
        depth = await self.depth_of(parent_id) + 1
        if depth_exceeded(depth):
            raise SubagentLimitError(
                f"subagent depth {depth} exceeds the cap of {SUBAGENT_MAX_DEPTH}",
                code="subagent_depth_exceeded",
            )
        if len(batch) > SUBAGENT_MAX_PER_CALL:
            raise SubagentLimitError(
                f"{len(batch)} subagents exceeds the per-call cap of {SUBAGENT_MAX_PER_CALL}",
                code="subagent_batch_too_large",
            )
        labels = [spec.label for spec in batch]
        duplicates = sorted({label for label in labels if labels.count(label) > 1})
        if duplicates:
            raise SubagentSpecError(
                "subagent labels must be unique, repeated: " + ", ".join(duplicates),
                code="bad_arguments",
            )
        graph = {spec.label: tuple(spec.depends_on) for spec in batch}
        for label, deps in graph.items():
            unknown = sorted(set(deps) - graph.keys())
            if unknown:
                raise SubagentSpecError(
                    f"subagent {label!r} depends_on unknown label(s): " + ", ".join(unknown),
                    code="bad_arguments",
                )
            if label in deps:
                raise SubagentSpecError(
                    f"subagent {label!r} cannot depend on itself", code="bad_arguments"
                )
        try:
            check_acyclic(graph)
        except DependencyCycle as exc:
            # Re-raised as a spec error so the tool layer reports one code for
            # "your plan is malformed" instead of leaking the DAG exception.
            raise SubagentSpecError(str(exc), code="bad_arguments") from exc

        results: dict[str, SubagentSummary] = {}
        done: dict[str, asyncio.Event] = {label: asyncio.Event() for label in graph}
        # A failure settles the label too: dependents must wake and skip rather
        # than wait forever for a summary that will never arrive.
        failed: dict[str, str] = {}

        async def run_shard(spec: SubagentSpec) -> None:
            for dep in spec.depends_on:
                await done[dep].wait()
            blocked = [dep for dep in spec.depends_on if dep in failed]
            if blocked:
                results[spec.label] = SubagentSummary(
                    ok=False,
                    label=spec.label,
                    reason=(
                        "not started: depends on failed subagent(s) " + ", ".join(sorted(blocked))
                    ),
                    partial=False,
                )
                failed[spec.label] = results[spec.label].reason
                done[spec.label].set()
                return
            try:
                summary = await self.run_one(parent_id, spec)
            except asyncio.CancelledError:
                # Settle dependents on the way out, then keep unwinding: a
                # cancelled wave must not leave coroutines parked on an Event.
                done[spec.label].set()
                raise
            except (SubagentLimitError, SubagentSpecError):
                # A cap is not a shard failure: it says nothing about this child's
                # work, so folding it into a summary would hide the real reason.
                # Settle dependents first so none is left parked on an Event.
                done[spec.label].set()
                raise
            except Exception as exc:  # noqa: BLE001 - §5: one shard, not the wave
                log.warning("subagent %s failed: %s", spec.label, exc)
                summary = SubagentSummary(
                    ok=False,
                    label=spec.label,
                    reason=f"{type(exc).__name__}: {exc}",
                    partial=False,
                )
            results[spec.label] = summary
            if not summary.ok:
                failed[spec.label] = summary.reason
            done[spec.label].set()

        await asyncio.gather(*(run_shard(spec) for spec in batch))
        return [results[spec.label] for spec in batch]
