"""HTTP surface for the Nini Agent Workstation (`/api/tasks`, `/api/roles/config`).

Host-only by construction: no `ROUTE_RULES` entry exists for `/api/tasks` or
`/api/roles/...`, and an unmatched path is a deny for a guest (§43) — only the
machine owner (or a host-equivalent actor) passes the allow-list carve-out.
That is deliberate: a task spends the owner's model quota and can edit the
owner's repositories and worktrees.

Route order matters: `GET /api/tasks/snapshot` and `POST /api/tasks/cleanup`
are registered before `GET /api/tasks/{task_id}` so the literal paths win.

The orchestrator (`app.state.task_orchestrator`) is the only writer of task
state; this module validates the HTTP body, enforces the workspace trust root
for `cwd`, maps domain errors to the uniform `{code, message}` surface, and
forwards outbox events onto the daemon's event stream.
"""

from __future__ import annotations

import asyncio
import functools
import logging
import sqlite3
from collections.abc import Awaitable, Callable, Mapping
from typing import Any, Literal

from fastapi import APIRouter, Query, Request
from nini_core.errors import NiniError
from nini_core.workstation import (
    ActiveRunConflict,
    FinalVerificationConflict,
    InvalidTransition,
    RunNotFound,
    Task,
    TaskNotFound,
    TaskOrchestrator,
    WorktreeError,
)
from pydantic import BaseModel

from nini_service.errors import ApiError, conflict, not_found, unprocessable

log = logging.getLogger(__name__)

router = APIRouter(prefix="/api")

#: Largest page `GET /api/tasks` will return in one call.
MAX_PAGE = 500
#: Upper bound used to compute `total` (the task board is a small table; one
#: cheap read keeps `{items, total}` consistent with the page query).
COUNT_LIMIT = 100_000


# ------------------------------------------------------------------ payloads
class TaskCreateIn(BaseModel):
    goal: str
    title: str | None = None
    cwd: str | None = None
    project_id: str | None = None
    #: `dict` (what the CLI sends) or a JSON string carrying the object.
    acceptance: dict[str, Any] | str | None = None
    delivery_mode: Literal["workspace", "worktree"] = "workspace"
    isolation: Literal["shared", "worktree"] = "shared"
    base_ref: str = "HEAD"
    roles: dict[str, Any] | None = None
    budget: dict[str, Any] | None = None
    auto_start: bool = True


class ReasonIn(BaseModel):
    reason: str | None = None


class ApproveIn(BaseModel):
    action: str = "approve"
    reason: str | None = None


class ExtendBudgetIn(BaseModel):
    tokens: int | None = None
    seconds: float | None = None
    action: str | None = None
    reason: str | None = None


class CleanupIn(BaseModel):
    task_id: str | None = None


# ------------------------------------------------------------- error mapping
def api_error(exc: BaseException) -> ApiError | None:
    """Map a workstation domain error onto the uniform HTTP error surface.

    ``None`` means "not ours" and the caller re-raises (a genuine 500).
    ``InvalidTransition`` is a ``ValueError`` and ``WorktreeError`` is a
    ``RuntimeError``, so the specific classes are checked first.
    """
    if isinstance(exc, ApiError):
        return exc
    if isinstance(exc, (TaskNotFound, RunNotFound)):
        return not_found(str(exc) or "task not found")
    if isinstance(exc, (InvalidTransition, ActiveRunConflict, FinalVerificationConflict)):
        return conflict(str(exc), details={"error": type(exc).__name__})
    if isinstance(exc, WorktreeError):
        details: dict[str, Any] = {"error": type(exc).__name__}
        for key in ("paths", "conflicts", "evidence_path", "expected", "actual"):
            value = getattr(exc, key, None)
            if value:
                details[key] = value
        return conflict(str(exc), details=details)
    if isinstance(exc, (ValueError, TypeError)):
        return unprocessable(str(exc) or type(exc).__name__)
    if isinstance(exc, (sqlite3.Error, RuntimeError)):
        # Store not open / workstation disabled / sqlite failure: the same
        # "unavailable, try later" answer the rest of the daemon uses.
        return ApiError(503, "workstation_unavailable", str(exc) or type(exc).__name__)
    return None


def _errors(func: Callable[..., Awaitable[Any]]) -> Callable[..., Awaitable[Any]]:
    """Translate workstation domain errors into `ApiError` (keeps routes tidy)."""

    @functools.wraps(func)
    async def wrapper(*args: Any, **kwargs: Any) -> Any:
        try:
            return await func(*args, **kwargs)
        except ApiError:
            raise
        except NiniError:
            # `RootNotAllowed` carries `code`/`http_status`/`path`/`hint` for the
            # daemon's core error handler (403 root_not_allowed).
            raise
        except Exception as exc:  # noqa: BLE001 - re-raised below unless mapped
            mapped = api_error(exc)
            if mapped is None:
                raise
            raise mapped from exc

    return wrapper


# ------------------------------------------------------------------ helpers
async def _orchestrator(request: Request) -> TaskOrchestrator:
    """The app's orchestrator, opening its store on first use (idempotent)."""
    orch = getattr(request.app.state, "task_orchestrator", None)
    if orch is None:
        raise ApiError(
            503,
            "workstation_unavailable",
            "the task workstation is disabled ([runtime] workstation_enabled = false)",
        )
    lock = getattr(request.app.state, "workstation_lock", None)
    if lock is None:
        lock = asyncio.Lock()
        request.app.state.workstation_lock = lock
    async with lock:
        await orch.start()  # no-op once the store is open (the lifespan opens it)
    return orch


async def _require_task(orch: TaskOrchestrator, task_id: str) -> Task:
    task = await orch.get_task(task_id)
    if task is None:
        raise not_found(f"unknown task {task_id}")
    return task


async def _detail_or_404(orch: TaskOrchestrator, task_id: str) -> dict[str, Any]:
    detail = await orch.task_detail(task_id)
    if detail is None:
        raise not_found(f"unknown task {task_id}")
    return detail


def _task_payload(task: Task) -> dict[str, Any]:
    return {"task": task.to_dict()}


# --------------------------------------------------------------- publisher
def workstation_publisher(
    stream: Any,
) -> Callable[[list[dict[str, Any]]], Awaitable[None]]:
    """`TaskOrchestrator(publish=...)`: outbox event batch -> event stream.

    Each event keeps its payload and gains `task_id` + `task_seq` (the outbox
    sequence, so a client can resume with `GET /api/tasks/snapshot?since_task_seq=`).
    A publish failure is logged, never propagated: it must not fail the task
    transition that produced the event.
    """

    async def publish(events: list[dict[str, Any]]) -> None:
        if stream is None or not hasattr(stream, "publish"):
            return
        for event in events or []:
            if not isinstance(event, Mapping):
                continue
            payload = dict(event.get("payload") or {})
            task_id = event.get("task_id") or payload.get("task_id")
            if task_id:
                payload["task_id"] = task_id
            payload["task_seq"] = event.get("seq")
            event_type = str(event.get("type") or "task.event")
            try:
                await stream.publish(event_type, None, payload)
            except Exception:  # noqa: BLE001 - an event must never fail a write
                log.warning("could not publish workstation event %s", event_type, exc_info=True)

    return publish


# ------------------------------------------------------------------- routes
@router.get("/tasks")
@_errors
async def list_tasks(
    request: Request,
    status: str | None = None,
    project_id: str | None = None,
    limit: int = Query(100, ge=1, le=MAX_PAGE),
    offset: int = Query(0, ge=0),
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    rows = await orch.store.list_tasks(status, project_id=project_id, limit=limit, offset=offset)
    everything = await orch.store.list_tasks(
        status, project_id=project_id, limit=COUNT_LIMIT, offset=0
    )
    return {"items": rows, "total": len(everything)}


@router.get("/tasks/snapshot")
@_errors
async def tasks_snapshot(
    request: Request,
    since_task_seq: int = Query(0, ge=0),
    task_id: str | None = None,
    project_id: str | None = None,
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    snapshot = await orch.snapshot(
        task_id=task_id, since_task_seq=since_task_seq, project_id=project_id
    )
    # `orchestrator.snapshot` already carries `resync_required`; keep the key
    # present for the CLI even if a projection grows a different shape.
    snapshot.setdefault("resync_required", False)
    return snapshot


@router.post("/tasks/cleanup")
@_errors
async def cleanup_tasks(request: Request, body: CleanupIn | None = None) -> dict[str, Any]:
    orch = await _orchestrator(request)
    task_id = (body.task_id if body is not None else None) or None
    return await orch.cleanup_worktrees(task_id)


@router.post("/tasks")
@_errors
async def create_task(request: Request, body: TaskCreateIn) -> dict[str, Any]:
    orch = await _orchestrator(request)
    settings = request.app.state.settings
    goal = (body.goal or "").strip()
    if not goal:
        raise unprocessable("goal: a task needs a non-empty goal")
    # Trusted roots = workspace ∪ registered projects (R1). An out-of-tree cwd
    # is refused with 403 `root_not_allowed` by the core error handler.
    cwd_text = (body.cwd or "").strip() or str(settings.workspace)
    root_set = await request.app.state.workspaces.root_set()
    resolved_cwd = root_set.resolve(cwd_text)
    # `auto_start=True` schedules `run_task` inside `create_task` (the
    # orchestrator tracks the handle: `wait()` / `close()` see it).
    task = await orch.create_task(
        goal=goal,
        cwd=resolved_cwd,
        title=(body.title or "").strip() or None,
        project_id=(body.project_id or "").strip() or None,
        acceptance=body.acceptance,
        delivery_mode=body.delivery_mode,
        isolation=body.isolation,
        base_ref=(body.base_ref or "HEAD").strip() or "HEAD",
        roles=body.roles,
        budget=body.budget,
        owner="host",
        auto_start=bool(body.auto_start),
    )
    return _task_payload(task)


@router.get("/tasks/{task_id}")
@_errors
async def get_task(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    return await _detail_or_404(orch, task_id)


@router.get("/tasks/{task_id}/runs")
@_errors
async def list_task_runs(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    detail = await _detail_or_404(orch, task_id)
    items = detail.get("runs") or []
    return {"items": items, "total": len(items)}


@router.get("/tasks/{task_id}/verifications")
@_errors
async def list_task_verifications(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    detail = await _detail_or_404(orch, task_id)
    items = detail.get("verifications") or []
    return {"items": items, "total": len(items)}


@router.get("/tasks/{task_id}/artifacts")
@_errors
async def list_task_artifacts(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    detail = await _detail_or_404(orch, task_id)
    items = detail.get("artifacts") or []
    return {"items": items, "total": len(items)}


@router.get("/tasks/{task_id}/worktrees")
@_errors
async def list_task_worktrees(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    detail = await _detail_or_404(orch, task_id)
    items = detail.get("worktrees") or []
    return {"items": items, "total": len(items)}


@router.post("/tasks/{task_id}/cancel")
@_errors
async def cancel_task(
    request: Request, task_id: str, body: ReasonIn | None = None
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    reason = (body.reason if body is not None else None) or None
    task = await orch.cancel_task(task_id, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/retry")
@_errors
async def retry_task(
    request: Request, task_id: str, body: ReasonIn | None = None
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    reason = (body.reason if body is not None else None) or None
    task = await orch.retry_task(task_id, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/approve")
@_errors
async def approve_task(
    request: Request, task_id: str, body: ApproveIn | None = None
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    action = ((body.action if body is not None else None) or "approve").strip().lower()
    reason = (body.reason if body is not None else None) or None
    task = await orch.approve_task(task_id, action=action, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/reject")
@_errors
async def reject_task(
    request: Request, task_id: str, body: ReasonIn | None = None
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    reason = (body.reason if body is not None else None) or None
    task = await orch.reject_task(task_id, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/extend-budget")
@_errors
async def extend_budget(
    request: Request, task_id: str, body: ExtendBudgetIn | None = None
) -> dict[str, Any]:
    """Raise the budget; with `action`, apply it and then answer the gate.

    A bare extension is illegal on ``needs_human(blocked_from=verifying)`` — the
    state machine requires ``extend_budget+retry_new_attempt`` — so the bare
    path answers 422 with that exact instruction. When an explicit
    ``tokens``/``seconds`` is sent together with a compound action, the explicit
    grant is applied first and the action is forwarded without its
    ``extend_budget`` part (so the default per-attempt allowance is not added
    twice); on a verifying block the explicit grant is refused with the same
    422 instead of silently dropping the numbers.
    """
    orch = await _orchestrator(request)
    tokens = body.tokens if body is not None else None
    seconds = body.seconds if body is not None else None
    action = ((body.action if body is not None else None) or "").strip().lower() or None
    reason = (body.reason if body is not None else None) or None
    if tokens is not None and tokens <= 0:
        raise unprocessable("tokens: must be a positive integer")
    if seconds is not None and seconds <= 0:
        raise unprocessable("seconds: must be positive")
    if action is None:
        task = await orch.extend_budget(task_id, tokens=tokens, seconds=seconds, actor="host")
        return _task_payload(task)
    parts = [part.strip() for part in action.replace(",", "+").split("+") if part.strip()]
    if tokens is not None or seconds is not None:
        task = await orch.extend_budget(task_id, tokens=tokens, seconds=seconds, actor="host")
        parts = [part for part in parts if part != "extend_budget"]
        action = "+".join(parts) or "approve"
    task = await orch.approve_task(task_id, action=action, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/approve-merge")
@_errors
async def approve_merge(
    request: Request, task_id: str, body: ReasonIn | None = None
) -> dict[str, Any]:
    orch = await _orchestrator(request)
    reason = (body.reason if body is not None else None) or None
    task = await orch.approve_merge(task_id, reason=reason, actor="host")
    return _task_payload(task)


@router.post("/tasks/{task_id}/cleanup")
@_errors
async def cleanup_task(request: Request, task_id: str) -> dict[str, Any]:
    orch = await _orchestrator(request)
    await _require_task(orch, task_id)
    return await orch.cleanup_worktrees(task_id)


@router.get("/roles/config")
@_errors
async def roles_config(request: Request) -> dict[str, Any]:
    orch = await _orchestrator(request)
    return orch.roles_config()


__all__ = ["api_error", "router", "workstation_publisher"]
