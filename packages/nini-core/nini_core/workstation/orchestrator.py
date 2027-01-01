"""Task orchestrator for the Nini Agent Workstation (app.task-orchestrator).

Reference: architecture doc §5.1 (state machine), §5.2 (role routing),
§5.4 (verification loop), §5.6 (approval), §5.8 (queries/snapshot).

``TaskOrchestrator`` is the only writer of task state: every status change goes
through :meth:`WorkstationStore.transition` (which writes ``task_audit`` +
``task_event_outbox`` in the same transaction), every model choice becomes a
``role_decisions`` row, every verification attempt goes through
:class:`VerificationRunner` and every human decision is audited.

Lifecycle driven by :meth:`run_task` (``pending -> planning -> executing ->
verifying -> passed | awaiting_merge | needs_human`` with ``verifying ->
executing`` retries on attempt+1):

* planning resolves the acceptance contract: an explicit ``task.acceptance`` is
  validated, otherwise a supplied executor is called with ``phase="plan"`` (it
  may return an ``artifacts`` entry carrying the contract) and then the host
  detector (:func:`policy.detect_contract`) proposes one. Invalid contracts go
  to ``needs_human(blocked_from=planning)``; valid-but-untrusted contracts
  (model-authored / waiver / high risk) wait in ``awaiting_plan_approval``;
  auto-freezable contracts are frozen (version + hash) and enter ``executing``
  when ``config.auto_freeze`` is true (otherwise they wait for approval too).
* executing picks the model at the phase boundary (``choose_role_model``),
  creates the task worktree for ``delivery_mode="worktree"``, runs the executor
  in a ``task_runs`` row, accounts tokens/seconds into the task budget (plan and
  execute are capped at ``1 - reserve_ratio``), commits worktree edits so the
  task branch HEAD is the verified tree, then moves to ``verifying``.
* verifying snapshots the tree (``base_sha`` / ``tree_sha`` / ``patch_sha256``),
  calls :class:`VerificationRunner`, and on ``pass`` re-checks the tree equals
  ``verified_tree_sha`` before ``passed`` (workspace) or ``awaiting_merge``
  (worktree). On ``fail`` :func:`policy.retry_decision` decides retry/escalate
  (``executing`` on attempt+1) or ``needs_human``; ``error`` (verifier error)
  always goes to ``needs_human``.

Executors and verifiers are injected callables (see :class:`ExecResult` for the
result shape); without an executor a noop executor is used so pure probe /
state-machine tasks and API tests work.
"""

from __future__ import annotations

import asyncio
import contextlib
import dataclasses
import inspect
import json
import time
import traceback
import uuid
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import probes
from .git_worktrees import (
    MergeConflict,
    TreeMismatch,
    WorkspaceDirty,
    WorktreeError,
    WorktreeManager,
)
from .models import (
    ExecResult,
    Task,
    TaskArtifact,
    TaskStatus,
    iso_now,
)
from .policy import (
    AcceptanceContract,
    budget_allows_phase,
    contract_hash,
    default_task_budget,
    detect_contract,
    retry_decision,
    validate_contract,
)
from .routing import ROLE_NAMES, RoleConfig, choose_role_model
from .state import (
    BLOCKABLE_STATUSES,
    NEEDS_HUMAN_ACTIONS,
    can_transition,
    resolve_needs_human_action,
)
from .store import TaskNotFound
from .verification import VerificationRunner

TASK_ID_PREFIX = "task_"
#: statuses from which :meth:`TaskOrchestrator.approve_task` accepts a decision.
APPROVABLE_STATUSES: frozenset[str] = frozenset(
    {"needs_human", "awaiting_plan_approval", "awaiting_merge"}
)


@dataclass
class WorkstationConfig:
    """Runtime configuration for the workstation application layer."""

    enabled: bool = True
    max_verification_attempts: int = 3
    escalate_after_failures: int = 2
    verifier_reserve_ratio: float = 0.15
    per_attempt_tokens: int = 1_000_000
    per_attempt_seconds: int = 3600
    per_attempt_steps: int = 160
    default_model: str | None = None
    roles: RoleConfig | dict[str, Any] | None = None
    allowlist: tuple[str, ...] = ()
    denylist: tuple[str, ...] | None = None
    probe_parallel: int = 4
    probe_total_seconds: float = 600.0
    auto_freeze: bool = True
    cleanup_keep_hours: float = 24
    worktree_max_bytes: int = 10 * 1024**3
    verifier_timeout_s: float = 300.0

    def __post_init__(self) -> None:
        if not isinstance(self.roles, RoleConfig):
            self.roles = RoleConfig.from_dict(self.roles)
        self.allowlist = tuple(
            str(item) for item in (self.allowlist or ()) if str(item).strip()
        )
        if self.denylist is not None:
            self.denylist = tuple(
                str(item) for item in self.denylist if str(item).strip()
            )
        self.max_verification_attempts = int(self.max_verification_attempts)
        self.escalate_after_failures = int(self.escalate_after_failures)
        self.probe_parallel = int(self.probe_parallel)
        self.probe_total_seconds = float(self.probe_total_seconds)
        self.per_attempt_tokens = int(self.per_attempt_tokens)
        self.per_attempt_seconds = int(self.per_attempt_seconds)
        self.per_attempt_steps = int(self.per_attempt_steps)
        self.worktree_max_bytes = int(self.worktree_max_bytes)
        self.cleanup_keep_hours = float(self.cleanup_keep_hours)
        self.verifier_timeout_s = float(self.verifier_timeout_s)


async def _noop_executor(
    task: Task,
    phase: str,
    model_ref: str | None,
    attempt: int,
    feedback: str | None,
    work_cwd: str,
) -> ExecResult:
    """Default executor: does nothing and succeeds (pure probe / state tests)."""
    return ExecResult(ok=True, summary="no executor", tokens_in=0, tokens_out=0)


# ---------------------------------------------------------------------------
# coercion helpers
# ---------------------------------------------------------------------------


def _task_from_dict(record: Mapping[str, Any] | None) -> Task | None:
    if record is None:
        return None
    valid = {field.name for field in dataclasses.fields(Task)}
    return Task(**{key: value for key, value in record.items() if key in valid})


def _coerce_exec_result(raw: Any) -> ExecResult:
    if isinstance(raw, ExecResult):
        return raw
    if raw is None:
        return ExecResult(ok=True, summary="")
    if isinstance(raw, Mapping):
        valid = {field.name for field in dataclasses.fields(ExecResult)}
        data = {key: value for key, value in raw.items() if key in valid}
        try:
            return ExecResult(**data)
        except TypeError as exc:
            raise ValueError(f"invalid ExecResult mapping: {exc}") from exc
    raise ValueError(f"executor returned unsupported type {type(raw).__name__}")


def _coerce_acceptance(acceptance: Any) -> dict[str, Any] | None:
    if acceptance is None:
        return None
    if isinstance(acceptance, AcceptanceContract):
        return acceptance.to_dict()
    if isinstance(acceptance, str):
        try:
            parsed = json.loads(acceptance)
        except ValueError as exc:
            raise ValueError(f"acceptance is not valid JSON: {exc}") from exc
        if not isinstance(parsed, Mapping):
            raise ValueError("acceptance JSON must be an object")
        return dict(parsed)
    if isinstance(acceptance, Mapping):
        return dict(acceptance)
    raise TypeError(f"unsupported acceptance type: {type(acceptance).__name__}")


def _title_from_goal(goal: str) -> str:
    first = (goal or "").strip().splitlines()
    text = first[0].strip() if first else ""
    return (text[:80] or "untitled task").strip()


#: actions accepted by :meth:`TaskOrchestrator.approve_task` in addition to the
#: closed ``NEEDS_HUMAN_ACTIONS`` set (plan-stage shorthands).
_PLAN_ACTIONS: frozenset[str] = frozenset({"revise"})


def _parse_action_names(
    action: str | Iterable[str], *, extra: Iterable[str] = ()
) -> list[str]:
    allowed = NEEDS_HUMAN_ACTIONS | frozenset(extra)
    if isinstance(action, str):
        raw_parts = action.replace(",", "+").split("+")
    else:
        raw_parts = [str(part) for part in action]
    actions: list[str] = []
    for raw in raw_parts:
        name = raw.strip().lower()
        if not name:
            continue
        if name not in allowed:
            raise ValueError(f"unknown action: {raw!r}")
        if name not in actions:
            actions.append(name)
    if not actions:
        raise ValueError("action is required")
    return actions


def _contract_from_artifacts(artifacts: Sequence[Mapping[str, Any]] | None) -> Any:
    """Find a proposed acceptance contract in ``ExecResult.artifacts``."""
    for artifact in artifacts or []:
        if not isinstance(artifact, Mapping):
            continue
        kind = str(artifact.get("kind") or "").lower()
        candidate: Any = None
        if kind == "contract":
            candidate = (
                artifact.get("contract")
                or artifact.get("acceptance")
                or artifact.get("data")
                or artifact
            )
        elif "contract" in artifact or "acceptance" in artifact:
            candidate = artifact.get("contract") or artifact.get("acceptance")
        elif kind == "plan" and ("required" in artifact or "optional" in artifact):
            candidate = artifact
        if candidate is None:
            continue
        if isinstance(candidate, str):
            try:
                candidate = json.loads(candidate)
            except ValueError:
                continue
        if isinstance(candidate, AcceptanceContract):
            return candidate
        if isinstance(candidate, Mapping) and (
            "required" in candidate or "optional" in candidate or "waiver" in candidate
        ):
            return dict(candidate)
    return None


def _trailing_failures(finals: Sequence[Mapping[str, Any]]) -> int:
    streak = 0
    ordered = sorted(finals, key=lambda item: int(item.get("attempt") or 0))
    for item in ordered:
        if str(item.get("verdict") or "") == "pass":
            streak = 0
        else:
            streak += 1
    return streak


def _resolve_ref_sha(cwd: str, ref: str) -> str | None:
    code, out, _err = probes._run_git(  # noqa: SLF001 - same package helper
        cwd, ["rev-parse", "--verify", "--quiet", f"{ref}^{{commit}}"], timeout=30.0
    )
    if code != 0:
        return None
    sha = out.decode("utf-8", errors="replace").strip()
    return sha or None


# ---------------------------------------------------------------------------
# TaskOrchestrator
# ---------------------------------------------------------------------------


class TaskOrchestrator:
    """Drives tasks through the workstation state machine."""

    def __init__(
        self,
        store: Any,
        *,
        git: WorktreeManager | None = None,
        verification: VerificationRunner | None = None,
        executor: Callable[..., Any] | None = None,
        verifier: Callable[..., Any] | None = None,
        config: WorkstationConfig | Mapping[str, Any] | Any | None = None,
        publish: Callable[[list[dict[str, Any]]], Any] | None = None,
        home: str | Path | None = None,
        clock: Callable[[], datetime] | None = None,
    ) -> None:
        self.store = store
        self.config = self._coerce_config(config)
        store_path = getattr(store, "path", None)
        if home is not None:
            self.home = Path(home).expanduser().resolve()
        elif store_path is not None:
            self.home = Path(store_path).expanduser().resolve().parent
        else:  # pragma: no cover - store always has .path
            self.home = Path.cwd()
        self.git = git
        self.executor = executor if executor is not None else _noop_executor
        self.verifier = verifier
        self.verification = verification or VerificationRunner(
            store, config=self.config, verifier=verifier
        )
        self.publish = publish
        self.clock = clock or (lambda: datetime.now(UTC))
        self._handles: dict[str, asyncio.Task[Any]] = {}
        self._closed = False

    @staticmethod
    def _coerce_config(config: Any) -> WorkstationConfig:
        if config is None:
            return WorkstationConfig()
        if isinstance(config, WorkstationConfig):
            return config
        if isinstance(config, Mapping):
            return WorkstationConfig(**dict(config))
        overrides: dict[str, Any] = {}
        for item in dataclasses.fields(WorkstationConfig):
            if hasattr(config, item.name):
                overrides[item.name] = getattr(config, item.name)
        return WorkstationConfig(**overrides)

    # -- lifecycle ----------------------------------------------------------

    async def start(self) -> None:
        await self.store.open()

    async def close(self) -> None:
        self._closed = True
        handles = list(self._handles.values())
        self._handles.clear()
        for handle in handles:
            if not handle.done():
                handle.cancel()
        if handles:
            await asyncio.gather(*handles, return_exceptions=True)
        with contextlib.suppress(Exception):
            await self.store.close()

    async def __aenter__(self) -> TaskOrchestrator:
        await self.start()
        return self

    async def __aexit__(self, *exc_info: Any) -> None:
        await self.close()

    def _git_manager(self) -> WorktreeManager:
        if self.git is None:
            self.git = WorktreeManager(self.home)
        return self.git

    # -- task creation / queries --------------------------------------------

    async def create_task(
        self,
        *,
        goal: str,
        cwd: str | Path,
        title: str | None = None,
        project_id: str | None = None,
        acceptance: Any = None,
        delivery_mode: str = "workspace",
        isolation: str = "shared",
        base_ref: str = "HEAD",
        roles: Any = None,
        budget: Mapping[str, Any] | None = None,
        owner: str = "host",
        auto_start: bool = False,
    ) -> Task:
        if not self.config.enabled:
            raise RuntimeError("task workstation is disabled (config.enabled=False)")
        if delivery_mode not in {"workspace", "worktree"}:
            raise ValueError(f"invalid delivery_mode: {delivery_mode!r}")
        if isolation not in {"shared", "worktree"}:
            raise ValueError(f"invalid isolation: {isolation!r}")
        if not str(goal or "").strip():
            raise ValueError("goal is required")
        task_id = f"{TASK_ID_PREFIX}{uuid.uuid4().hex[:12]}"
        acceptance_dict = _coerce_acceptance(acceptance)
        merged_budget = default_task_budget(
            per_attempt_tokens=self.config.per_attempt_tokens,
            per_attempt_seconds=self.config.per_attempt_seconds,
            per_attempt_steps=self.config.per_attempt_steps,
            max_attempts=self.config.max_verification_attempts,
            reserve_ratio=self.config.verifier_reserve_ratio,
        )
        if isinstance(budget, Mapping):
            merged_budget.update({str(k): v for k, v in budget.items()})
        role_cfg = RoleConfig.from_dict(
            roles if roles is not None else self.config.roles
        )
        cwd_text = str(Path(cwd).expanduser().resolve()) if cwd else None
        task = Task(
            id=task_id,
            title=title or _title_from_goal(goal),
            goal=str(goal),
            project_id=project_id,
            cwd=cwd_text,
            base_ref=base_ref,
            delivery_mode=delivery_mode,
            workspace_strategy="worktree" if isolation == "worktree" else "shared",
            acceptance=acceptance_dict,
            contract_version=0,
            contract_hash=None,
            budget=merged_budget,
            roles=role_cfg.to_dict() if not role_cfg.is_empty() else {},
            isolation=isolation,
            owner=owner,
            status=TaskStatus.PENDING.value,
        )
        record = await self.store.create_task(task, actor=owner or "system")
        created = _task_from_dict(record)
        assert created is not None
        if auto_start:
            self._schedule(task_id)
        return created

    async def get_task(self, task_id: str) -> Task | None:
        return _task_from_dict(await self.store.get_task(task_id))

    async def list_tasks(
        self,
        status: str | Iterable[str] | None = None,
        *,
        project_id: str | None = None,
        limit: int = 100,
        offset: int = 0,
    ) -> list[Task]:
        records = await self.store.list_tasks(
            status, project_id=project_id, limit=limit, offset=offset
        )
        out = []
        for record in records:
            task = _task_from_dict(record)
            if task is not None:
                out.append(task)
        return out

    async def task_detail(self, task_id: str) -> dict[str, Any] | None:
        snapshot = await self.store.snapshot(task_id)
        if snapshot is None:
            return None
        return {
            "task": snapshot["task"],
            "runs": snapshot["runs"],
            "verifications": snapshot["verifications"],
            "artifacts": snapshot["artifacts"],
            "worktrees": snapshot["worktrees"],
            "role_decisions": snapshot["role_decisions"],
            "audit": snapshot["audit"],
            "events": snapshot["events"],
            "last_task_seq": snapshot["last_task_seq"],
            "resync_required": snapshot["resync_required"],
        }

    async def snapshot(
        self,
        task_id: str | None = None,
        since_task_seq: int = 0,
        project_id: str | None = None,
    ) -> dict[str, Any]:
        """Projection snapshot: ``{tasks, events, latest_task_seq, ...}``."""
        since = int(since_task_seq)
        if task_id is not None:
            single = await self.store.snapshot(task_id, since)
            if single is None:
                return {
                    "tasks": [],
                    "events": [],
                    "latest_task_seq": since,
                    "since_task_seq": since,
                    "generated_at": iso_now(),
                    "resync_required": False,
                }
            return {
                "tasks": [single["task"]],
                "events": single["events"],
                "latest_task_seq": single["last_task_seq"],
                "since_task_seq": since,
                "generated_at": iso_now(),
                "resync_required": single["resync_required"],
            }
        tasks = await self.store.list_tasks(project_id=project_id, limit=5_000)
        all_events = await self.store.list_outbox(0, 100_000)
        if project_id is not None:
            project_ids = {str(task["id"]) for task in tasks}
            all_events = [
                event for event in all_events if str(event.get("task_id")) in project_ids
            ]
        seqs = [int(event["seq"]) for event in all_events if event.get("seq") is not None]
        latest = max(seqs) if seqs else since
        events = [
            event for event in all_events if int(event.get("seq") or 0) > since
        ]
        return {
            "tasks": tasks,
            "events": events,
            "latest_task_seq": max(latest, since),
            "since_task_seq": since,
            "generated_at": iso_now(),
            "resync_required": any(bool(task.get("resync_required")) for task in tasks),
        }

    def roles_config(self) -> dict[str, Any]:
        """Redacted role routing config (role -> model + enabled/reserve only)."""
        roles = (
            self.config.roles
            if isinstance(self.config.roles, RoleConfig)
            else RoleConfig.from_dict(self.config.roles)
        )
        return {
            "enabled": not roles.is_empty(),
            "reserve_ratio": self.config.verifier_reserve_ratio,
            "roles": {name: roles.model_for(name) for name in ROLE_NAMES},
            "default_model": self.config.default_model,
            "escalate_after_failures": self.config.escalate_after_failures,
            "max_verification_attempts": self.config.max_verification_attempts,
            "auto_freeze": self.config.auto_freeze,
        }

    # -- background handles --------------------------------------------------

    def _schedule(self, task_id: str) -> asyncio.Task[Any]:
        existing = self._handles.get(task_id)
        if existing is not None and not existing.done():
            return existing
        handle = asyncio.create_task(self._run_task_safe(task_id), name=f"ws:{task_id}")
        self._handles[task_id] = handle
        return handle

    async def wait(self, task_id: str, *, timeout: float | None = None) -> Task | None:
        """Await the background ``run_task`` handle for ``task_id`` (if any)."""
        handle = self._handles.get(task_id)
        if handle is not None and not handle.done():
            if timeout is None:
                await asyncio.shield(handle)
            else:
                await asyncio.wait({handle}, timeout=float(timeout))
        return await self.get_task(task_id)

    async def _run_task_safe(self, task_id: str) -> None:
        try:
            await self.run_task(task_id)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - never let a background run die silently
            with contextlib.suppress(Exception):
                await self.store.append_audit(
                    task_id,
                    "task.orchestrator_error",
                    {
                        "error": f"{type(exc).__name__}: {exc}",
                        "traceback": traceback.format_exc()[-2000:],
                    },
                    actor="system",
                )
            with contextlib.suppress(Exception):
                task = await self.get_task(task_id)
                if task is not None and task.status in BLOCKABLE_STATUSES:
                    await self.store.transition(
                        task_id,
                        "needs_human",
                        reason=f"orchestrator_error: {type(exc).__name__}: {exc}",
                        actor="system",
                        payload={"error": str(exc)},
                    )
                    await self._flush()

    # -- state machine driver ------------------------------------------------

    async def run_task(self, task_id: str) -> Task | None:
        """Drive ``task_id`` until it needs a human, a merge, or a terminal state."""
        if not self.config.enabled:
            raise RuntimeError("task workstation is disabled (config.enabled=False)")
        task = await self._require_task(task_id)
        if task.status == "pending":
            await self.store.transition(
                task_id,
                "planning",
                reason="start",
                actor="system",
                audit_type="task.phase_changed",
                payload={"trigger": "run_task"},
            )
            await self._flush()
        max_iterations = 64 + 6 * max(1, self.config.max_verification_attempts)
        for _ in range(max_iterations):
            current = await self._require_task(task_id)
            status = current.status
            if status == "planning":
                await self._plan_phase(task_id)
                await self._flush()
                continue
            if status == "executing":
                await self._execute_phase(task_id)
                await self._flush()
                continue
            if status == "verifying":
                await self._verify_phase(task_id)
                await self._flush()
                continue
            break
        return await self.get_task(task_id)

    # -- helpers -------------------------------------------------------------

    async def _require_task(self, task_id: str) -> Task:
        task = await self.get_task(task_id)
        if task is None:
            raise TaskNotFound(f"task not found: {task_id}")
        return task

    def _roles_for(self, task: Task) -> RoleConfig:
        if task.roles:
            return RoleConfig.from_dict(task.roles)
        return (
            self.config.roles
            if isinstance(self.config.roles, RoleConfig)
            else RoleConfig.from_dict(self.config.roles)
        )

    def _budget_near(self, task: Task) -> bool:
        budget = task.budget or {}
        cap = budget.get("execute_cap_tokens")
        if not cap:
            return False
        used = int(
            (task.budget_used or {}).get("tokens")
            or task.total_tokens_used
            or 0
        )
        try:
            return used >= 0.8 * float(cap)
        except (TypeError, ValueError):
            return False

    def _choose_model(
        self,
        task: Task,
        roles: RoleConfig,
        phase: str,
        *,
        attempt: int,
        consecutive_failures: int,
        no_progress: bool = False,
    ) -> tuple[str | None, str, str]:
        budget_near = self._budget_near(task)
        # ``choose_role_model`` guards escalation with ``attempt < max_attempts``
        # ("another attempt remains"); we pass the *failed* attempt number
        # (current attempt - 1) so escalation fires on the retry that still has
        # an attempt left (attempt 3 of 3 after two consecutive failures).
        return choose_role_model(
            roles,
            phase,
            self.config.default_model,
            attempt=max(1, int(attempt) - 1),
            consecutive_failures=int(consecutive_failures),
            escalate_after=self.config.escalate_after_failures,
            max_attempts=self.config.max_verification_attempts,
            no_progress=no_progress,
            budget_near=budget_near,
        )

    async def _role_decision(
        self,
        task: Task,
        roles: RoleConfig,
        run_id: str | None,
        phase: str,
        attempt: int,
        chosen_role: str,
        model_ref: str | None,
        reason: str,
    ) -> dict[str, Any] | None:
        if roles.is_empty() and chosen_role != "escalate" and model_ref is None:
            return None
        previous = await self.store.list_role_decisions(task.id, limit=500)
        from_role = previous[-1]["chosen_role"] if previous else None
        budget_cap = (
            task.budget.get("execute_cap_tokens")
            if phase in {"plan", "execute"}
            else task.budget.get("task_total_tokens")
        )
        decision = await self.store.add_role_decision(
            task_id=task.id,
            run_id=run_id,
            attempt=int(attempt),
            phase=phase,
            from_role=from_role,
            chosen_role=chosen_role,
            model_ref=model_ref,
            reason=reason,
            budget={
                "tokens_used": int(task.total_tokens_used or 0),
                "tokens_cap": budget_cap,
                "attempt": int(attempt),
            },
        )
        await self._emit(
            task.id,
            "role.decided",
            {
                "phase": phase,
                "attempt": int(attempt),
                "from_role": from_role,
                "chosen_role": chosen_role,
                "model_ref": model_ref,
                "reason": reason,
                "role_decision_id": decision.get("id"),
            },
            attempt=int(attempt),
        )
        return decision

    async def _emit(
        self,
        task_id: str,
        event_type: str,
        payload: Mapping[str, Any] | None = None,
        *,
        actor: str = "system",
        attempt: int | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"task_id": task_id, **dict(payload or {})}
        with contextlib.suppress(Exception):
            await self.store.append_audit(
                task_id, event_type, body, attempt=attempt, actor=actor
            )
        return await self.store.append_outbox(task_id, event_type, body)

    async def flush_outbox(self) -> int:
        """Publish unpublished outbox events through ``publish`` and mark them."""
        events = await self.store.list_outbox(0, 500, include_published=False)
        if not events or self.publish is None:
            return 0
        result = self.publish(events)
        if inspect.isawaitable(result):
            result = await result
        seqs = [int(event["seq"]) for event in events if event.get("seq") is not None]
        if seqs:
            await self.store.mark_outbox_published(seqs)
        return len(seqs)

    async def _flush(self) -> None:
        if self.publish is None:
            return
        with contextlib.suppress(Exception):
            await self.flush_outbox()

    async def _max_attempt(self, task_id: str) -> int:
        runs = await self.store.list_runs(task_id)
        verifications = await self.store.list_verifications(task_id, scope="task_verify")
        values = [int(run.get("attempt") or 0) for run in runs if run.get("phase") == "execute"]
        values += [int(item.get("attempt") or 0) for item in verifications]
        return max(values) if values else 0

    async def _next_attempt(self, task_id: str) -> int:
        return (await self._max_attempt(task_id)) + 1

    async def _current_attempt(self, task_id: str) -> int:
        return max(1, await self._max_attempt(task_id))

    async def _executor_run_id(self, task_id: str, attempt: int) -> str | None:
        runs = await self.store.list_runs(task_id, attempt=int(attempt), phase="execute")
        return str(runs[-1]["id"]) if runs else None

    async def _failure_feedback(self, task_id: str, attempt: int) -> str | None:
        finals = await self.store.list_verifications(
            task_id, scope="task_verify", final_only=True
        )
        failed = [
            item
            for item in finals
            if int(item.get("attempt") or 0) < int(attempt)
            and str(item.get("verdict") or "") != "pass"
        ]
        if not failed:
            return None
        last = failed[-1]
        parts = [
            f"Previous attempt {last.get('attempt')} verification verdict={last.get('verdict')} "
            f"failure_class={last.get('failure_class') or 'unknown'}"
        ]
        if last.get("summary"):
            parts.append(str(last["summary"]))
        evidence = last.get("evidence") or {}
        for failure in (evidence.get("failures") or [])[:6]:
            if isinstance(failure, Mapping):
                parts.append(
                    f"- check={failure.get('check')} status={failure.get('status')} "
                    f"reason={failure.get('reason')} class={failure.get('failure_class')}"
                )
        return "\n".join(parts)[:4000]

    async def _record_artifacts(
        self, task_id: str, run_id: str | None, artifacts: Sequence[Mapping[str, Any]] | None
    ) -> None:
        for artifact in list(artifacts or [])[:20]:
            if not isinstance(artifact, Mapping):
                continue
            kind = str(artifact.get("kind") or "evidence")
            meta = {str(k): v for k, v in artifact.items() if k not in {"path", "sha256", "bytes"}}
            record = await self.store.add_artifact(
                TaskArtifact(
                    task_id=task_id,
                    run_id=run_id,
                    kind=kind,
                    retention=str(artifact.get("retention") or "evidence"),
                    path=str(artifact["path"]) if artifact.get("path") else None,
                    sha256=str(artifact["sha256"]) if artifact.get("sha256") else None,
                    bytes=int(artifact.get("bytes") or 0),
                    meta=meta,
                )
            )
            await self._emit(
                task_id,
                "artifact.created",
                {"artifact_id": record.get("id"), "kind": kind, "path": record.get("path")},
            )

    # -- phase: planning -----------------------------------------------------

    async def _plan_phase(self, task_id: str) -> None:
        task = await self._require_task(task_id)
        if task.status != "planning":
            return
        roles = self._roles_for(task)
        contract_data: Any = task.acceptance

        # planning executor call (phase="plan") may propose the contract
        if (
            contract_data is None
            and self.executor is not None
            and self.executor is not _noop_executor
        ):
            attempt_hint = max(1, int(task.contract_version or 0) + 1)
            model_ref, chosen_role, reason = self._choose_model(
                task, roles, "plan", attempt=attempt_hint, consecutive_failures=0
            )
            run = await self.store.add_run(
                task_id=task_id,
                attempt=1,
                phase="plan",
                role="plan",
                model_ref=model_ref,
                status="running",
            )
            await self._role_decision(
                task, roles, run["id"], "plan", attempt_hint, chosen_role, model_ref, reason
            )
            await self._emit(
                task_id,
                "task.run.started",
                {
                    "attempt": 1,
                    "phase": "plan",
                    "role": "plan",
                    "run_id": run["id"],
                    "model_ref": model_ref,
                },
                attempt=1,
            )
            started = time.monotonic()
            try:
                raw = self.executor(
                    task, "plan", model_ref, 1, None, str(task.cwd or "")
                )
                if inspect.isawaitable(raw):
                    raw = await raw
                result = _coerce_exec_result(raw)
            except Exception as exc:  # noqa: BLE001 - executor crash is a run failure
                result = ExecResult(ok=False, error=f"{type(exc).__name__}: {exc}")
            elapsed = max(0.0, time.monotonic() - started)
            await self.store.finish_run(
                run["id"],
                "finished" if result.ok else "failed",
                summary=result.summary,
                error=result.error,
                tokens_in=result.tokens_in,
                tokens_out=result.tokens_out,
                cached_tokens=result.cached_tokens,
                reasoning_tokens=result.reasoning_tokens,
                active_ms=int(elapsed * 1000),
                tool_ms=result.tool_ms,
            )
            await self.store.account_usage(
                task_id,
                tokens=result.tokens_in + result.tokens_out,
                seconds=elapsed,
                tool_ms=result.tool_ms,
                steps=1,
                tokens_in=result.tokens_in,
                tokens_out=result.tokens_out,
                cached_tokens=result.cached_tokens,
                reasoning_tokens=result.reasoning_tokens,
            )
            await self._emit(
                task_id,
                "task.run.finished",
                {
                    "attempt": 1,
                    "phase": "plan",
                    "run_id": run["id"],
                    "ok": result.ok,
                    "tokens_in": result.tokens_in,
                    "tokens_out": result.tokens_out,
                    "duration_ms": int(elapsed * 1000),
                },
                attempt=1,
            )
            await self._record_artifacts(task_id, run["id"], result.artifacts)
            if not result.ok:
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason="plan_executor_failed",
                    actor="system",
                    attempt=1,
                    payload={"error": result.error},
                )
                return
            proposed = _contract_from_artifacts(result.artifacts)
            if proposed is not None:
                contract_data = proposed
                task = await self._require_task(task_id)

        errors: list[str] = []
        contract: AcceptanceContract | None = None
        if contract_data is not None:
            try:
                contract = AcceptanceContract.from_dict(contract_data)
            except (TypeError, ValueError, json.JSONDecodeError) as exc:
                errors.append(f"schema_error:{exc}")
        else:
            detected = detect_contract(task.cwd) if task.cwd else None
            if detected is not None:
                contract = detected
            else:
                errors.append("no_contract")

        if contract is not None and not errors:
            validation = validate_contract(
                contract,
                host_allowlist=self.config.allowlist,
                host_denylist=self.config.denylist,
                mutates_files=True,
            )
            errors.extend(validation.errors)
        else:
            validation = None

        if errors or contract is None or validation is None:
            fields: dict[str, Any] = {}
            if contract is not None:
                fields["acceptance"] = contract.to_dict()
            await self.store.transition(
                task_id,
                "needs_human",
                reason="contract_invalid",
                actor="system",
                audit_type="task.contract_invalid",
                payload={"errors": errors or ["contract_invalid"]},
                **fields,
            )
            return

        contract = validation.contract
        new_hash = contract_hash(contract)
        if int(task.contract_version or 0) <= 0:
            version = 1
        elif not task.contract_hash or task.contract_hash == new_hash:
            version = int(task.contract_version)
        else:
            version = int(task.contract_version) + 1

        # pin base_ref to the resolved commit when possible (stable delivery base)
        if task.cwd and task.base_ref and probes.is_git_worktree(task.cwd):
            try:
                sha = await asyncio.to_thread(_resolve_ref_sha, task.cwd, task.base_ref)
            except probes.ProbeError:
                sha = None
            if sha and sha != task.base_ref:
                await self.store.update_task(task_id, base_ref=sha)
                task = await self._require_task(task_id)

        contract_fields = {
            "acceptance": contract.to_dict(),
            "contract_version": version,
            "contract_hash": new_hash,
        }
        needs_approval = bool(validation.requires_approval or not self.config.auto_freeze)
        if needs_approval:
            await self.store.transition(
                task_id,
                "awaiting_plan_approval",
                reason="plan_approval_required",
                actor="system",
                audit_type="task.phase_changed",
                payload={
                    "contract_version": version,
                    "contract_hash": new_hash,
                    "requires_approval": True,
                    "auto_freeze": False,
                },
                **contract_fields,
            )
            await self._emit(
                task_id,
                "contract.proposed",
                {
                    "contract_version": version,
                    "contract_hash": new_hash,
                    "requires_approval": True,
                },
            )
            return

        await self.store.transition(
            task_id,
            "executing",
            reason="contract_auto_frozen",
            actor="system",
            audit_type="task.phase_changed",
            contract_approved_by="auto",
            payload={
                "contract_version": version,
                "contract_hash": new_hash,
                "auto_freeze": True,
            },
            **contract_fields,
        )
        await self._emit(
            task_id,
            "contract.frozen",
            {
                "contract_version": version,
                "contract_hash": new_hash,
                "approved_by": "auto",
            },
        )

    # -- phase: executing ----------------------------------------------------

    async def _execute_phase(self, task_id: str) -> None:
        task = await self._require_task(task_id)
        if task.status != "executing":
            return
        attempt = await self._next_attempt(task_id)
        roles = self._roles_for(task)
        streak = await self._failure_streak(task_id, before_attempt=attempt)
        if not budget_allows_phase(task.budget, task.budget_used, "execute"):
            await self._emit(
                task_id,
                "task.budget_exhausted",
                {
                    "phase": "execute",
                    "attempt": attempt,
                    "budget": task.budget,
                    "used": task.budget_used,
                },
                attempt=attempt,
            )
            await self.store.transition(
                task_id,
                "needs_human",
                reason="budget_exhausted",
                actor="system",
                attempt=attempt,
                payload={"phase": "execute", "attempt": attempt},
            )
            return

        work_cwd = task.cwd
        worktree_record: dict[str, Any] | None = None
        if task.delivery_mode == "worktree":
            if not task.cwd:
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason="missing_cwd",
                    actor="system",
                    attempt=attempt,
                    payload={"attempt": attempt},
                )
                return
            git = self._git_manager()
            try:
                worktree_record = await asyncio.to_thread(
                    git.create_task_worktree, task_id, task.cwd, task.base_ref or "HEAD"
                )
            except WorktreeError as exc:
                await self._emit(
                    task_id,
                    "worktree.create_failed",
                    {"error": str(exc), "attempt": attempt},
                    attempt=attempt,
                )
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason=f"worktree_error: {exc}",
                    actor="system",
                    attempt=attempt,
                    payload={"error": str(exc), "attempt": attempt},
                )
                return
            work_cwd = str(worktree_record["path"])
            with contextlib.suppress(Exception):
                await git.reconcile_projection(self.store, task_id)
            await self._emit(
                task_id,
                "worktree.created",
                {
                    "path": work_cwd,
                    "branch": worktree_record.get("branch"),
                    "base_sha": worktree_record.get("base_sha"),
                    "role": "task",
                    "attempt": attempt,
                },
                attempt=attempt,
            )

        model_ref, chosen_role, reason = self._choose_model(
            task, roles, "execute", attempt=attempt, consecutive_failures=streak
        )
        run = await self.store.add_run(
            task_id=task_id,
            attempt=attempt,
            phase="execute",
            role="execute",
            model_ref=model_ref,
            status="running",
        )
        await self._role_decision(
            task, roles, run["id"], "execute", attempt, chosen_role, model_ref, reason
        )
        await self._emit(
            task_id,
            "task.run.started",
            {
                "attempt": attempt,
                "phase": "execute",
                "role": "execute",
                "run_id": run["id"],
                "model_ref": model_ref,
                "cwd": str(work_cwd or ""),
            },
            attempt=attempt,
        )
        feedback = await self._failure_feedback(task_id, attempt)
        started = time.monotonic()
        try:
            raw = self.executor(
                task, "execute", model_ref, attempt, feedback, str(work_cwd or "")
            )
            if inspect.isawaitable(raw):
                raw = await raw
            result = _coerce_exec_result(raw)
        except asyncio.CancelledError:
            with contextlib.suppress(Exception):
                await self.store.finish_run(run["id"], "cancelled", error="cancelled")
            raise
        except Exception as exc:  # noqa: BLE001 - executor crash becomes a failed run
            result = ExecResult(ok=False, error=f"{type(exc).__name__}: {exc}")
        elapsed = max(0.0, time.monotonic() - started)
        await self.store.finish_run(
            run["id"],
            "finished" if result.ok else "failed",
            summary=result.summary,
            error=result.error,
            tokens_in=result.tokens_in,
            tokens_out=result.tokens_out,
            cached_tokens=result.cached_tokens,
            reasoning_tokens=result.reasoning_tokens,
            active_ms=int(elapsed * 1000),
            tool_ms=result.tool_ms,
        )
        await self.store.account_usage(
            task_id,
            tokens=result.tokens_in + result.tokens_out,
            seconds=elapsed,
            tool_ms=result.tool_ms,
            steps=1,
            tokens_in=result.tokens_in,
            tokens_out=result.tokens_out,
            cached_tokens=result.cached_tokens,
            reasoning_tokens=result.reasoning_tokens,
        )
        await self._emit(
            task_id,
            "task.run.finished",
            {
                "attempt": attempt,
                "phase": "execute",
                "run_id": run["id"],
                "ok": result.ok,
                "tokens_in": result.tokens_in,
                "tokens_out": result.tokens_out,
                "duration_ms": int(elapsed * 1000),
                "summary": (result.summary or "")[:500],
            },
            attempt=attempt,
        )
        await self._record_artifacts(task_id, run["id"], result.artifacts)

        if not result.ok:
            await self.store.transition(
                task_id,
                "needs_human",
                reason="executor_failed",
                actor="system",
                attempt=attempt,
                payload={"error": result.error, "run_id": run["id"], "attempt": attempt},
            )
            return

        refreshed = await self._require_task(task_id)
        if not budget_allows_phase(refreshed.budget, refreshed.budget_used, "execute"):
            await self._emit(
                task_id,
                "task.budget_exhausted",
                {
                    "phase": "execute",
                    "attempt": attempt,
                    "budget": refreshed.budget,
                    "used": refreshed.budget_used,
                },
                attempt=attempt,
            )
            await self.store.transition(
                task_id,
                "needs_human",
                reason="budget_exhausted",
                actor="system",
                attempt=attempt,
                payload={"phase": "execute", "attempt": attempt},
            )
            return

        if task.delivery_mode == "worktree" and work_cwd:
            git = self._git_manager()
            try:
                commit_sha = await git.commit_all(
                    work_cwd, f"nini: task {task.title or task_id} attempt {attempt}"
                )
            except WorktreeError as exc:
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason=f"worktree_commit_failed: {exc}",
                    actor="system",
                    attempt=attempt,
                    payload={"error": str(exc), "attempt": attempt},
                )
                return
            await self._emit(
                task_id,
                "worktree.committed",
                {"path": work_cwd, "sha": commit_sha, "attempt": attempt},
                attempt=attempt,
            )

        await self.store.transition(
            task_id,
            "verifying",
            reason="phase_done",
            actor="system",
            attempt=attempt,
            audit_type="task.phase_changed",
            payload={
                "attempt": attempt,
                "run_id": run["id"],
                "tokens": result.tokens_in + result.tokens_out,
            },
        )

    async def _failure_streak(self, task_id: str, *, before_attempt: int) -> int:
        finals = await self.store.list_verifications(
            task_id, scope="task_verify", final_only=True
        )
        previous = [
            item for item in finals if int(item.get("attempt") or 0) < int(before_attempt)
        ]
        return _trailing_failures(previous)

    # -- phase: verifying ----------------------------------------------------

    async def _verify_phase(self, task_id: str) -> None:
        task = await self._require_task(task_id)
        if task.status != "verifying":
            return
        attempt = await self._current_attempt(task_id)
        roles = self._roles_for(task)
        finals = await self.store.list_verifications(
            task_id, scope="task_verify", final_only=True
        )
        previous = [
            item for item in finals if int(item.get("attempt") or 0) < attempt
        ]
        streak_prev = _trailing_failures(previous)

        if not task.acceptance:
            await self.store.transition(
                task_id,
                "needs_human",
                reason="missing_contract",
                actor="system",
                attempt=attempt,
                payload={"attempt": attempt},
            )
            return
        try:
            contract = AcceptanceContract.from_dict(task.acceptance)
        except (TypeError, ValueError, json.JSONDecodeError) as exc:
            await self.store.transition(
                task_id,
                "needs_human",
                reason=f"contract_invalid: {exc}",
                actor="system",
                attempt=attempt,
                payload={"attempt": attempt, "error": str(exc)},
            )
            return

        work_cwd = task.cwd
        if task.delivery_mode == "worktree":
            record = self.git.find_task_worktree(task_id) if self.git is not None else None
            if record is None:
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason="worktree_missing",
                    actor="system",
                    attempt=attempt,
                    payload={"attempt": attempt},
                )
                return
            work_cwd = str(record["path"])

        base_sha: str | None = None
        tree_sha: str | None = None
        patch_sha256: str | None = None
        snapshot: dict[str, Any] | None = None
        try:
            snapshot = await asyncio.to_thread(
                probes.snapshot_tree, str(work_cwd or ""), task.base_ref or "HEAD"
            )
            base_sha = snapshot.get("base_sha")
            tree_sha = snapshot.get("tree_sha")
            patch_sha256 = snapshot.get("patch_sha256")
        except probes.NotGitRepository:
            snapshot = None  # non-git workspace: state-machine verification only
        except probes.ProbeError as exc:
            await self.store.transition(
                task_id,
                "needs_human",
                reason=f"snapshot_failed: {exc}",
                actor="system",
                attempt=attempt,
                payload={"attempt": attempt, "error": str(exc)},
            )
            return

        model_ref, chosen_role, reason = self._choose_model(
            task, roles, "verify", attempt=attempt, consecutive_failures=streak_prev
        )
        await self._role_decision(
            task, roles, None, "verify", attempt, chosen_role, model_ref, reason
        )
        await self._emit(
            task_id,
            "verification.started",
            {
                "attempt": attempt,
                "tree_sha": tree_sha,
                "patch_sha256": patch_sha256,
                "base_sha": base_sha,
                "contract_hash": contract_hash(contract),
                "model_ref": model_ref,
            },
            attempt=attempt,
        )
        executor_run_id = await self._executor_run_id(task_id, attempt)
        verification = await self.verification.run_task_verification(
            task,
            contract,
            cwd=work_cwd,
            base_sha=base_sha,
            tree_sha=tree_sha,
            patch_sha256=patch_sha256,
            attempt=attempt,
            executor_run_id=executor_run_id,
            model_ref=model_ref,
            verifier=self.verifier,
        )
        await self._emit(
            task_id,
            "verification.completed",
            {
                "attempt": attempt,
                "verification_id": verification.id,
                "verdict": verification.verdict,
                "failure_class": verification.failure_class,
                "tree_sha": tree_sha,
                "patch_sha256": patch_sha256,
                "summary": (verification.summary or "")[:500],
            },
            attempt=attempt,
        )

        verdict = verification.verdict
        if verdict == "pass":
            if task.delivery_mode == "worktree":
                await self.store.transition(
                    task_id,
                    "awaiting_merge",
                    reason="verified_tree_ready",
                    actor="system",
                    attempt=attempt,
                    payload={
                        "verification_id": verification.id,
                        "tree_sha": tree_sha,
                        "patch_sha256": patch_sha256,
                        "attempt": attempt,
                    },
                )
                return
            if tree_sha is not None:
                try:
                    recheck = await asyncio.to_thread(
                        probes.snapshot_tree, str(work_cwd or ""), task.base_ref or "HEAD"
                    )
                except probes.ProbeError as exc:
                    await self.store.transition(
                        task_id,
                        "needs_human",
                        reason=f"tree_recheck_failed: {exc}",
                        actor="system",
                        attempt=attempt,
                        payload={"attempt": attempt, "error": str(exc)},
                    )
                    return
                if recheck.get("tree_sha") != tree_sha:
                    await self.store.transition(
                        task_id,
                        "needs_human",
                        reason="tree_mismatch",
                        actor="system",
                        attempt=attempt,
                        payload={
                            "attempt": attempt,
                            "expected_tree_sha": tree_sha,
                            "actual_tree_sha": recheck.get("tree_sha"),
                        },
                    )
                    return
            await self.store.transition(
                task_id,
                "passed",
                reason="verified",
                actor="system",
                attempt=attempt,
                payload={
                    "verification_id": verification.id,
                    "tree_sha": tree_sha,
                    "patch_sha256": patch_sha256,
                    "attempt": attempt,
                },
            )
            return

        failure_class = verification.failure_class
        if verdict == "error":
            await self.store.transition(
                task_id,
                "needs_human",
                reason="verifier_error",
                actor="system",
                attempt=attempt,
                payload={
                    "verification_id": verification.id,
                    "failure_class": failure_class or "verifier_error",
                    "summary": verification.summary,
                    "attempt": attempt,
                },
            )
            return

        # verdict == "fail"
        patch_prev = (
            previous[-1].get("verified_patch_sha256") if previous else None
        )
        failure_streak = streak_prev + 1
        decision = retry_decision(
            attempt,
            self.config.max_verification_attempts,
            failure_class,
            patch_prev,
            patch_sha256,
            failure_streak,
            escalate_after=self.config.escalate_after_failures,
        )
        if decision.action in {"retry", "escalate"}:
            if not budget_allows_phase(task.budget, task.budget_used, "execute"):
                await self._emit(
                    task_id,
                    "task.budget_exhausted",
                    {
                        "phase": "execute",
                        "attempt": decision.next_attempt,
                        "budget": task.budget,
                        "used": task.budget_used,
                    },
                    attempt=attempt,
                )
                await self.store.transition(
                    task_id,
                    "needs_human",
                    reason="budget_exhausted",
                    actor="system",
                    attempt=attempt,
                    payload={"attempt": attempt, "failure_class": failure_class},
                )
                return
            await self.store.transition(
                task_id,
                "executing",
                reason=f"retry:{decision.reason}",
                actor="system",
                attempt=attempt,
                audit_type="task.phase_changed",
                payload={
                    "next_attempt": decision.next_attempt,
                    "failure_class": failure_class,
                    "use_escalate": decision.use_escalate,
                    "decision": decision.action,
                    "verification_id": verification.id,
                    "attempt": attempt,
                },
            )
            return

        reason_text = decision.reason or "attempts_exhausted"
        if failure_class == "budget":
            await self._emit(
                task_id,
                "task.budget_exhausted",
                {
                    "phase": "execute",
                    "attempt": attempt,
                    "budget": task.budget,
                    "used": task.budget_used,
                },
                attempt=attempt,
            )
        await self.store.transition(
            task_id,
            "needs_human",
            reason=reason_text,
            actor="system",
            attempt=attempt,
            payload={
                "verification_id": verification.id,
                "failure_class": failure_class,
                "decision": decision.to_dict(),
                "attempt": attempt,
            },
        )

    # -- human decisions -----------------------------------------------------

    async def approve_task(
        self,
        task_id: str,
        action: str = "approve",
        reason: str | None = None,
        actor: str = "host",
    ) -> Task:
        task = await self._require_task(task_id)
        actions = _parse_action_names(action, extra=_PLAN_ACTIONS)
        status = task.status
        if status not in APPROVABLE_STATUSES:
            raise ValueError(
                f"approve_task requires one of {sorted(APPROVABLE_STATUSES)}, got {status!r}"
            )

        if status == "awaiting_plan_approval":
            if "approve" in actions and "extend_budget" not in actions:
                updated = await self.store.transition(
                    task_id,
                    "executing",
                    reason=reason or f"plan_approved by {actor}",
                    actor=actor,
                    contract_approved_by=actor,
                    audit_type="task.plan_approved",
                    payload={"action": action, "approved_by": actor},
                )
                await self._flush()
                self._schedule(task_id)
                return _task_from_dict(updated["task"]) or await self._require_task(task_id)
            if "revise_contract" in actions or "revise" in actions:
                updated = await self.store.transition(
                    task_id,
                    "planning",
                    reason=reason or f"plan_revise by {actor}",
                    actor=actor,
                    audit_type="task.plan_revise_requested",
                    payload={"action": action, "actor": actor},
                )
                await self._flush()
                return _task_from_dict(updated["task"]) or await self._require_task(task_id)
            if "reject" in actions or "cancel" in actions:
                updated = await self.store.transition(
                    task_id,
                    "cancelled",
                    reason=reason or f"plan rejected by {actor}",
                    actor=actor,
                    audit_type="task.cancelled",
                    payload={"action": action, "actor": actor},
                )
                await self._flush()
                return _task_from_dict(updated["task"]) or await self._require_task(task_id)
            raise ValueError(f"unsupported action {action!r} for awaiting_plan_approval")

        if status == "awaiting_merge":
            if "approve" in actions or "resume_merge" in actions:
                if "extend_budget" in actions:
                    await self._extend_budget_fields(task_id, None, None, actor=actor)
                return await self.approve_merge(task_id, reason=reason, actor=actor)
            if "reject" in actions:
                updated = await self.store.transition(
                    task_id,
                    "needs_human",
                    reason=reason or f"merge rejected by {actor}",
                    actor=actor,
                    blocked_from="awaiting_merge",
                    audit_type="task.needs_human",
                    payload={"action": action, "actor": actor},
                )
                await self._flush()
                return _task_from_dict(updated["task"]) or await self._require_task(task_id)
            if "cancel" in actions:
                updated = await self.store.transition(
                    task_id,
                    "cancelled",
                    reason=reason or f"cancelled by {actor}",
                    actor=actor,
                    audit_type="task.cancelled",
                    payload={"action": action, "actor": actor},
                )
                await self._flush()
                return _task_from_dict(updated["task"]) or await self._require_task(task_id)
            raise ValueError(f"unsupported action {action!r} for awaiting_merge")

        # needs_human
        blocked_from = task.blocked_from or "planning"
        target = resolve_needs_human_action(blocked_from, actions)
        if "extend_budget" in actions:
            await self._extend_budget_fields(task_id, None, None, actor=actor)
            task = await self._require_task(task_id)
        fields: dict[str, Any] = {}
        audit_type = "task.approved"
        if target == "planning":
            audit_type = "task.contract_revise_requested"
            fields["acceptance"] = None
            fields["contract_hash"] = None
            fields["contract_version"] = int(task.contract_version or 0) + 1
        elif target == "awaiting_merge":
            audit_type = "task.merge_resume_requested"
        elif target == "failed":
            audit_type = "task.failed"
        elif target == "cancelled":
            audit_type = "task.cancelled"
        payload: dict[str, Any] = {
            "action": action,
            "actions": actions,
            "blocked_from": blocked_from,
            "target": target,
            "actor": actor,
            "reason": reason,
        }
        if fields:
            payload["contract_version"] = fields["contract_version"]
        updated = await self.store.transition(
            task_id,
            target,
            reason=reason or f"human action {action} by {actor}",
            actor=actor,
            audit_type=audit_type,
            payload=payload,
            **fields,
        )
        await self._emit(
            task_id,
            "task.approval",
            {
                "action": action,
                "actions": actions,
                "blocked_from": blocked_from,
                "target": target,
                "actor": actor,
                "reason": reason,
            },
            actor=actor,
        )
        await self._flush()
        if target == "executing":
            self._schedule(task_id)
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    async def reject_task(
        self, task_id: str, reason: str | None = None, actor: str = "host"
    ) -> Task:
        task = await self._require_task(task_id)
        status = task.status
        if status == "needs_human":
            target = "failed"
            audit_type = "task.failed"
            extra: dict[str, Any] = {}
        elif status == "awaiting_plan_approval":
            target = "cancelled"
            audit_type = "task.cancelled"
            extra = {}
        elif status == "awaiting_merge":
            target = "needs_human"
            audit_type = "task.needs_human"
            extra = {"blocked_from": "awaiting_merge"}
        else:
            raise ValueError(f"reject_task not allowed from status {status!r}")
        updated = await self.store.transition(
            task_id,
            target,
            reason=reason or f"rejected by {actor}",
            actor=actor,
            audit_type=audit_type,
            payload={"action": "reject", "actor": actor, "reason": reason},
            **extra,
        )
        await self._flush()
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    async def cancel_task(
        self, task_id: str, reason: str | None = None, actor: str = "host"
    ) -> Task:
        task = await self._require_task(task_id)
        if not can_transition(task.status, "cancelled"):
            raise ValueError(f"task in status {task.status!r} cannot be cancelled")
        updated = await self.store.transition(
            task_id,
            "cancelled",
            reason=reason or f"cancelled by {actor}",
            actor=actor,
            audit_type="task.cancelled",
            payload={"action": "cancel", "actor": actor, "reason": reason},
        )
        await self._flush()
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    async def retry_task(
        self, task_id: str, reason: str | None = None, actor: str = "host"
    ) -> Task:
        task = await self._require_task(task_id)
        status = task.status
        audit_type = "task.retried"
        if status == "needs_human":
            blocked_from = task.blocked_from or ""
            if blocked_from not in {"verifying", "executing"}:
                raise ValueError(
                    f"retry_task requires needs_human(blocked_from in verifying/executing), "
                    f"got blocked_from={blocked_from!r}"
                )
            target = resolve_needs_human_action(blocked_from, "retry_new_attempt")
        elif status in {"passed", "reverted"}:
            target = "executing"
            audit_type = "task.reopened"
        else:
            raise ValueError(f"retry_task not allowed from status {status!r}")
        updated = await self.store.transition(
            task_id,
            target,
            reason=reason or f"retry requested by {actor}",
            actor=actor,
            audit_type=audit_type,
            payload={"action": "retry_new_attempt", "actor": actor, "reason": reason},
        )
        await self._flush()
        await self._emit(
            task_id,
            "task.retry_scheduled",
            {"actor": actor, "reason": reason, "target": target},
            actor=actor,
        )
        await self._flush()
        self._schedule(task_id)
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    async def extend_budget(
        self,
        task_id: str,
        tokens: int | None = None,
        seconds: float | None = None,
        actor: str = "host",
    ) -> Task:
        """Raise the task budget ceiling and audit it (status unchanged).

        When the task is ``needs_human(blocked_from=verifying)`` a bare budget
        extension is not a legal transition — the caller must combine it with a
        retry via ``approve_task(task_id, action="extend_budget+retry_new_attempt")``.
        """
        task = await self._require_task(task_id)
        if task.status == "needs_human" and task.blocked_from == "verifying":
            raise ValueError(
                "extend_budget on needs_human(blocked_from=verifying) must be combined with "
                "retry_new_attempt: call approve_task(task_id, "
                'action="extend_budget+retry_new_attempt")'
            )
        updated = await self._extend_budget_fields(task_id, tokens, seconds, actor=actor)
        await self._flush()
        return _task_from_dict(updated) or await self._require_task(task_id)

    async def _extend_budget_fields(
        self,
        task_id: str,
        tokens: int | None,
        seconds: float | None,
        *,
        actor: str = "host",
        steps: int | None = None,
    ) -> dict[str, Any]:
        task = await self._require_task(task_id)
        budget = dict(task.budget or {})
        add_tokens = int(tokens) if tokens is not None else int(self.config.per_attempt_tokens)
        add_seconds = (
            float(seconds) if seconds is not None else float(self.config.per_attempt_seconds)
        )
        add_steps = int(steps) if steps is not None else int(self.config.per_attempt_steps)
        ratio = float(budget.get("reserve_ratio", self.config.verifier_reserve_ratio))
        total_tokens = int(budget.get("task_total_tokens") or 0) + add_tokens
        total_seconds = float(budget.get("task_total_seconds") or 0) + add_seconds
        total_steps = int(budget.get("task_total_steps") or 0) + add_steps
        reserve_tokens = int(round(total_tokens * ratio))
        reserve_seconds = int(round(total_seconds * ratio))
        reserve_steps = int(round(total_steps * ratio))
        budget.update(
            {
                "task_total_tokens": total_tokens,
                "task_total_seconds": total_seconds,
                "task_total_steps": total_steps,
                "verify_reserve_tokens": reserve_tokens,
                "verify_reserve_seconds": reserve_seconds,
                "verify_reserve_steps": reserve_steps,
                "execute_cap_tokens": total_tokens - reserve_tokens,
                "execute_cap_seconds": total_seconds - reserve_seconds,
                "execute_cap_steps": total_steps - reserve_steps,
                "extensions": int(budget.get("extensions") or 0) + 1,
            }
        )
        updated = await self.store.update_task(task_id, budget=budget)
        await self._emit(
            task_id,
            "task.budget_extended",
            {
                "tokens": add_tokens,
                "seconds": add_seconds,
                "steps": add_steps,
                "task_total_tokens": total_tokens,
                "task_total_seconds": total_seconds,
                "actor": actor,
            },
            actor=actor,
        )
        return updated or {}

    async def approve_merge(
        self, task_id: str, reason: str | None = None, actor: str = "host"
    ) -> Task:
        task = await self._require_task(task_id)
        if task.status != "awaiting_merge":
            raise ValueError(
                f"approve_merge requires status awaiting_merge, got {task.status!r}"
            )
        final = await self.store.get_final_verification(task_id, scope="task_verify")
        if final is not None and final.get("verdict") != "pass":
            return await self._merge_blocked(
                task_id,
                "no_passing_verification",
                actor=actor,
                extra={"verdict": final.get("verdict"), "attempt": final.get("attempt")},
            )
        verified_tree = (final or {}).get("verified_tree_sha")
        verified_patch = (final or {}).get("verified_patch_sha256")
        git_available = self.git is not None
        use_git_delivery = bool(
            task.delivery_mode == "worktree"
            and git_available
            and task.cwd
            and probes.is_git_worktree(task.cwd)
        )

        if use_git_delivery:
            assert self.git is not None
            record = self.git.find_task_worktree(task_id)
            if record is None:
                return await self._merge_blocked(
                    task_id, "worktree_missing", actor=actor, extra={"attempt": None}
                )
            try:
                result = await self.git.apply_task_to_workspace(
                    record["path"],
                    task.cwd or "",
                    verified_tree_sha=verified_tree,
                    verified_patch_sha256=verified_patch,
                )
            except TreeMismatch as exc:
                return await self._merge_blocked(
                    task_id,
                    f"tree_mismatch: {exc}",
                    actor=actor,
                    extra={"expected": exc.expected, "actual": exc.actual},
                )
            except WorkspaceDirty as exc:
                return await self._merge_blocked(
                    task_id,
                    f"workspace_dirty: {exc}",
                    actor=actor,
                    extra={"paths": exc.paths},
                )
            except MergeConflict as exc:
                return await self._merge_blocked(
                    task_id,
                    f"merge_conflict: {exc}",
                    actor=actor,
                    extra={"evidence_path": exc.evidence_path, "conflicts": exc.conflicts},
                )
            except WorktreeError as exc:
                return await self._merge_blocked(
                    task_id, f"merge_failed: {exc}", actor=actor, extra={}
                )
            with contextlib.suppress(Exception):
                self.git.mark_merged(record["path"], head_sha=result.get("applied_sha"))
            with contextlib.suppress(Exception):
                await self.git.reconcile_projection(self.store, task_id)
            await self._emit(
                task_id,
                "worktree.merged",
                {
                    "path": record["path"],
                    "applied_sha": result.get("applied_sha"),
                    "target_tree": result.get("target_tree"),
                    "files": result.get("files"),
                    "verified_tree_sha": verified_tree,
                },
                actor=actor,
            )
            updated = await self.store.transition(
                task_id,
                "passed",
                reason=reason or f"merged by {actor}",
                actor=actor,
                audit_type="task.passed",
                payload={
                    "action": "approve_merge",
                    "applied_sha": result.get("applied_sha"),
                    "files": result.get("files"),
                    "verified_tree_sha": verified_tree,
                },
            )
            await self._flush()
            return _task_from_dict(updated["task"]) or await self._require_task(task_id)

        # state-machine approval path (workspace mode / git unavailable / non-git)
        if verified_tree is not None and task.cwd:
            snapshot: dict[str, Any] | None = None
            try:
                snapshot = await asyncio.to_thread(
                    probes.snapshot_tree, task.cwd, task.base_ref or "HEAD"
                )
            except probes.NotGitRepository:
                snapshot = None
            except probes.ProbeError as exc:
                return await self._merge_blocked(
                    task_id, f"tree_recheck_failed: {exc}", actor=actor, extra={}
                )
            if snapshot is not None and snapshot.get("tree_sha") != verified_tree:
                return await self._merge_blocked(
                    task_id,
                    "tree_mismatch",
                    actor=actor,
                    extra={
                        "expected_tree_sha": verified_tree,
                        "actual_tree_sha": snapshot.get("tree_sha"),
                    },
                )
        updated = await self.store.transition(
            task_id,
            "passed",
            reason=reason or f"approved by {actor}",
            actor=actor,
            audit_type="task.passed",
            payload={
                "action": "approve_merge",
                "delivery_mode": task.delivery_mode,
                "verified_tree_sha": verified_tree,
            },
        )
        await self._flush()
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    async def _merge_blocked(
        self,
        task_id: str,
        reason_text: str,
        *,
        actor: str = "host",
        extra: Mapping[str, Any] | None = None,
    ) -> Task:
        payload = {"action": "approve_merge", **dict(extra or {})}
        await self._emit(
            task_id,
            "worktree.merge_failed",
            {"reason": reason_text, **dict(extra or {})},
            actor=actor,
        )
        updated = await self.store.transition(
            task_id,
            "needs_human",
            reason=reason_text,
            actor=actor,
            blocked_from="awaiting_merge",
            audit_type="task.needs_human",
            payload=payload,
        )
        await self._flush()
        return _task_from_dict(updated["task"]) or await self._require_task(task_id)

    # -- worktree housekeeping -----------------------------------------------

    async def cleanup_worktrees(
        self,
        task_id: str | None = None,
        *,
        active_sessions: Iterable[str] = (),
        active_paths: Iterable[str] = (),
        now: Any = None,
        keep_hours: float | None = None,
        max_bytes: int | None = None,
    ) -> dict[str, Any]:
        if self.git is None:
            return {
                "removed": [],
                "skipped": [],
                "bytes_freed": 0,
                "orphan_dirs": [],
                "kept": 0,
                "remaining_bytes": 0,
            }
        result = await self.git.cleanup(
            task_id,
            active_sessions=active_sessions,
            active_paths=active_paths,
            now=now,
            keep_hours=self.config.cleanup_keep_hours if keep_hours is None else keep_hours,
            max_bytes=self.config.worktree_max_bytes if max_bytes is None else max_bytes,
        )
        with contextlib.suppress(Exception):
            await self.git.reconcile_projection(self.store, task_id)
        return result


__all__ = [
    "APPROVABLE_STATUSES",
    "WorkstationConfig",
    "TaskOrchestrator",
]
