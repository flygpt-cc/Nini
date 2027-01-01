"""Domain models for the Nini Agent Workstation (core.task.model).

Reference: ``docs/nini/architecture/20270102-nini-agent-workstation-evolution.md``
§5.1 / §5.7.

Every record is a plain dataclass with snake_case fields. ``to_dict()`` returns
the snake_case dict shape the SQLite store hands back (interface layers may
re-case to camelCase for the wire). Timestamps are ISO-8601 UTC strings.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field, fields
from datetime import UTC, datetime
from enum import Enum, StrEnum
from typing import Any


class TaskStatus(StrEnum):
    PENDING = "pending"
    PLANNING = "planning"
    AWAITING_PLAN_APPROVAL = "awaiting_plan_approval"
    EXECUTING = "executing"
    VERIFYING = "verifying"
    AWAITING_MERGE = "awaiting_merge"
    NEEDS_HUMAN = "needs_human"
    PASSED = "passed"
    REVERTED = "reverted"
    FAILED = "failed"
    CANCELLED = "cancelled"


#: Task phases (``tasks.phase``); statuses map onto them via
#: :func:`nini_core.workstation.state.phase_for_status`.
PHASES: tuple[str, ...] = ("plan", "execute", "verify", "deliver")

_PHASE_ALIASES: dict[str, str] = {
    "plan": "plan",
    "planning": "plan",
    "execute": "execute",
    "executing": "execute",
    "verify": "verify",
    "verifying": "verify",
    "deliver": "deliver",
    "delivering": "deliver",
    "awaiting_merge": "deliver",
}


def normalize_phase(phase: str | Enum) -> str:
    """Normalise a phase/status spelling to one of :data:`PHASES`."""
    raw = phase.value if isinstance(phase, Enum) else str(phase)
    key = raw.strip().lower()
    if key not in _PHASE_ALIASES:
        raise ValueError(f"unknown task phase: {phase!r}")
    return _PHASE_ALIASES[key]


# ---------------------------------------------------------------------------
# time + id helpers (ISO-8601 UTC strings everywhere in the domain)
# ---------------------------------------------------------------------------


def utc_now() -> datetime:
    return datetime.now(UTC)


def iso_now() -> str:
    return utc_now().isoformat()


def to_iso(value: Any) -> str | None:
    """Best-effort timestamp -> ISO string (``None`` stays ``None``)."""
    if value is None:
        return None
    if isinstance(value, datetime):
        stamp = value if value.tzinfo else value.replace(tzinfo=UTC)
        return stamp.astimezone(UTC).isoformat()
    return str(value)


def new_id(prefix: str) -> str:
    """Sortable-ish identifier: ``<prefix>_<hex time><random>``."""
    stamp = f"{int(utc_now().timestamp() * 1000):013x}"
    return f"{prefix}_{stamp}{uuid.uuid4().hex[:8]}"


# ---------------------------------------------------------------------------
# record base
# ---------------------------------------------------------------------------


def _serialize(value: Any) -> Any:
    if isinstance(value, Enum):
        return value.value
    if isinstance(value, datetime):
        return to_iso(value)
    if isinstance(value, dict):
        return {str(k): _serialize(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_serialize(v) for v in value]
    return value


class RecordBase:
    """Mixin adding a shallow, enum/datetime-safe ``to_dict()``."""

    def to_dict(self) -> dict[str, Any]:
        return {f.name: _serialize(getattr(self, f.name)) for f in fields(self)}  # type: ignore[arg-type]


# ---------------------------------------------------------------------------
# task / run / artifact / verification / routing / worktree / audit / outbox
# ---------------------------------------------------------------------------


@dataclass
class Task(RecordBase):
    id: str = ""
    title: str = ""
    goal: str = ""
    project_id: str | None = None
    cwd: str | None = None
    base_ref: str | None = None
    delivery_mode: str = "workspace"  # workspace | worktree
    workspace_strategy: str = "shared"
    acceptance: dict[str, Any] | None = None
    contract_version: int = 0
    contract_hash: str | None = None
    contract_approved_by: str | None = None
    status: str = TaskStatus.PENDING.value
    blocked_from: str | None = None
    phase: str = "plan"
    budget: dict[str, Any] = field(default_factory=dict)
    budget_used: dict[str, Any] = field(default_factory=dict)
    total_tokens_used: int = 0
    active_ms_used: int = 0
    tool_ms_used: int = 0
    roles: dict[str, Any] = field(default_factory=dict)
    isolation: str = "shared"
    owner: str | None = None
    resync_required: bool = False
    resync_required_at: str | None = None
    created_at: str = field(default_factory=iso_now)
    updated_at: str = field(default_factory=iso_now)
    finished_at: str | None = None
    reverted_at: str | None = None
    revert_reason: str | None = None


@dataclass
class TaskRun(RecordBase):
    id: str = ""
    task_id: str = ""
    attempt: int = 1
    parent_run_id: str | None = None
    session_id: str | None = None
    phase: str = "execute"
    role: str = "execute"
    model_ref: str | None = None
    status: str = "running"  # running | verifying | finished | failed | cancelled
    stop_reason: str | None = None
    summary: str | None = None
    error: str | None = None
    tokens_in: int = 0
    tokens_out: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    active_ms: int = 0
    tool_ms: int = 0
    started_at: str = field(default_factory=iso_now)
    finished_at: str | None = None


@dataclass
class TaskArtifact(RecordBase):
    id: str = ""
    task_id: str = ""
    run_id: str | None = None
    kind: str = "evidence"  # evidence | scratch | diff | log | summary ...
    retention: str = "evidence"  # evidence | scratch
    path: str | None = None
    sha256: str | None = None
    bytes: int = 0
    meta: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=iso_now)


@dataclass
class TaskVerification(RecordBase):
    id: str = ""
    task_id: str = ""
    attempt: int = 1
    contract_version: int = 0
    contract_hash: str | None = None
    verified_tree_sha: str | None = None
    verified_patch_sha256: str | None = None
    base_sha: str | None = None
    scope: str = "task_verify"  # task_verify | merge_gate
    executor_run_id: str | None = None
    verifier_session_id: str | None = None
    verifier_run_id: str | None = None
    verdict: str = "fail"  # pass | fail | error
    final: bool = False
    checks: list[dict[str, Any]] = field(default_factory=list)
    evidence: dict[str, Any] = field(default_factory=dict)
    failure_class: str | None = None
    summary: str | None = None
    created_at: str = field(default_factory=iso_now)


@dataclass
class RoleDecision(RecordBase):
    id: str = ""
    task_id: str = ""
    run_id: str | None = None
    attempt: int = 1
    phase: str = "execute"
    from_role: str | None = None
    chosen_role: str = "execute"
    model_ref: str | None = None
    reason: str | None = None
    budget: dict[str, Any] = field(default_factory=dict)
    created_at: str = field(default_factory=iso_now)


@dataclass
class WorktreeRecord(RecordBase):
    """Read-only projection of the coordinator's worktree ledger (``worktrees.json``)."""

    id: str = ""
    task_id: str = ""
    session_id: str | None = None
    role: str = "task"  # task | worker
    repo_root: str | None = None
    path: str | None = None
    branch: str | None = None
    base_sha: str | None = None
    head_sha: str | None = None
    status: str = "active"  # active | merged | abandoned | stale
    retained_until: str | None = None
    created_at: str = field(default_factory=iso_now)
    last_used_at: str | None = None


@dataclass
class AuditRecord(RecordBase):
    id: int | None = None
    task_id: str = ""
    attempt: int | None = None
    type: str = ""
    payload: dict[str, Any] = field(default_factory=dict)
    actor: str = "system"
    ts: str = field(default_factory=iso_now)


@dataclass
class OutboxEvent(RecordBase):
    seq: int | None = None
    task_id: str = ""
    type: str = ""
    payload: dict[str, Any] = field(default_factory=dict)
    ts: str = field(default_factory=iso_now)
    published_at: str | None = None


@dataclass
class ExecResult(RecordBase):
    """Structured result a run/subagent hands back to the orchestrator."""

    summary: str = ""
    tokens_in: int = 0
    tokens_out: int = 0
    cached_tokens: int = 0
    reasoning_tokens: int = 0
    tool_ms: int = 0
    ok: bool = True
    error: str | None = None
    artifacts: list[dict[str, Any]] | None = None
    changed_files: list[str] | None = None
    commits: list[str] | None = None


__all__ = [
    "PHASES",
    "AuditRecord",
    "ExecResult",
    "OutboxEvent",
    "RecordBase",
    "RoleDecision",
    "Task",
    "TaskArtifact",
    "TaskRun",
    "TaskStatus",
    "TaskVerification",
    "WorktreeRecord",
    "iso_now",
    "new_id",
    "normalize_phase",
    "to_iso",
    "utc_now",
]
