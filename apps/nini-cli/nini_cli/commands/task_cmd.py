"""``nini task`` — the workstation task surface, from the terminal.

A task is the unit the workstation orchestrates: one goal, an acceptance
contract, a bounded run ledger, verification records and (optionally) an
isolated worktree that is merged only after an explicit approval. Like
``nini routine`` / ``nini search``, this command talks to the routes directly
with the same bearer token — the Python SDK predates ``/api/tasks``.

Commands:

* ``nini task ls`` — every task, optionally filtered by ``--status`` / ``--project``;
* ``nini task new GOAL`` — create one (``--acceptance`` takes JSON or ``@file``);
* ``nini task show ID`` — task + recent runs / verifications / artifacts;
* ``nini task cancel ID`` / ``retry ID`` / ``reject ID`` — operator overrides;
* ``nini task approve ID`` — answer a ``needs_human`` gate (``--action``;
  ``extend_budget+retry_new_attempt`` is one compound action, not two);
* ``nini task extend-budget ID`` — add tokens/seconds to the running budget;
* ``nini task merge ID`` — approve the pending worktree merge (``approve-merge``);
* ``nini task cleanup [ID]`` — reclaim worktrees and artifact scratch;
* ``nini task snapshot`` — incremental task/event replay from ``--since-task-seq``;
* ``nini task roles`` — the (redacted) role → model routing config.

Exit codes: ``0`` ok, ``1`` no daemon / HTTP error, ``2`` usage error (empty
goal, illegal ``--acceptance`` JSON, unknown ``--action`` / ``--isolation``).
``--json`` prints the route's payload verbatim.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Annotated, Any

import httpx
import typer
from rich.markup import escape

from nini_cli import relay_api, ui
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.service_boot import start_hint

app = typer.Typer(
    help="Workstation tasks: ls / new / show / cancel / retry / approve / reject / "
    "extend-budget / merge / cleanup / snapshot / roles.",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

#: ``--action`` values ``approve`` accepts. ``extend_budget+retry_new_attempt``
#: is a single compound action (the state machine rejects two separate calls).
ALLOWED_ACTIONS: tuple[str, ...] = (
    "approve",
    "retry_new_attempt",
    "revise_contract",
    "resume_merge",
    "extend_budget+retry_new_attempt",
)
#: ``--isolation`` values (shared workspace vs a per-task worktree).
ISOLATIONS: tuple[str, ...] = ("shared", "worktree")
#: ``--delivery-mode`` values.
DELIVERY_MODES: tuple[str, ...] = ("workspace", "worktree")
#: How many rows ``show`` keeps per section — the newest ones are the point.
SHOW_ROWS = 5


# ------------------------------------------------------------------ transport
async def _call(
    cfg: Config,
    method: str,
    path: str,
    *,
    body: dict[str, Any] | None = None,
    params: dict[str, Any] | None = None,
) -> tuple[dict[str, Any] | None, int | None, str | None]:
    """One request → ``(payload, status, error)``.

    ``status`` is ``None`` when nothing answered at all (``error`` then carries
    the transport message); a non-200 answer keeps its status and error text.
    """
    try:
        async with relay_api.client(cfg) as http:
            response = await http.request(method, path, json=body, params=params)
    except httpx.TimeoutException as exc:
        return None, None, str(exc)
    except httpx.HTTPError as exc:
        return None, None, str(exc)
    if response.status_code != 200:
        return None, response.status_code, relay_api.error_message(response)
    return relay_api.json_body(response), 200, None


def _failed(cfg: Config, status: int | None, error: str | None) -> int:
    """Report a failed request the way ``nini routine`` does; always ``1``."""
    if status is None:
        ui.unreachable(cfg.service_url, error)
        ui.hint(start_hint())
        return 1
    if status == 401:
        ui.error(t("cli.task.unauthorized"))
        ui.hint(t("cli.hint.token"))
        return 1
    ui.error(t("cli.task.failed", status=status, detail=error or ""))
    return 1


def _bad_body() -> int:
    ui.error(t("cli.task.badBody"))
    return 1


def _emit_json(payload: dict[str, Any]) -> None:
    ui.line(json.dumps(payload, ensure_ascii=False))


# ------------------------------------------------------------------- helpers
def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _pick(item: dict[str, Any], name: str) -> Any:
    """Read ``name`` as snake_case, falling back to its camelCase spelling.

    The workstation tables are snake_case; a thin projection layer may re-case
    to camelCase for other clients, and the CLI must render either.
    """
    if name in item:
        return item[name]
    return item.get(_camel(name))


def _text(value: Any) -> str:
    """One table cell: ``None`` renders as an em dash, never ``"None"``."""
    if value is None:
        return "—"
    text = str(value).strip()
    return text or "—"


def _rows(payload: dict[str, Any], key: str) -> list[dict[str, Any]]:
    value = payload.get(key)
    return [item for item in value if isinstance(item, dict)] if isinstance(value, list) else []


def _yes_no(value: Any) -> str:
    return "yes" if value else "no"


def _count(value: Any) -> str:
    if isinstance(value, (list, tuple)):
        return str(len(value))
    return _text(value)


def _fmt_bytes(value: Any) -> str:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return _text(value)
    size = float(value)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024 or unit == "GB":
            return f"{size:.0f} {unit}" if unit == "B" else f"{size:.1f} {unit}"
        size /= 1024
    return _text(value)  # pragma: no cover - the loop always returns


def _model_text(value: Any) -> str:
    """One role's configured model: plain string, ``{"model": …}`` or ``None``."""
    if isinstance(value, dict):
        for key in ("model", "model_ref", "modelRef"):
            candidate = value.get(key)
            if isinstance(candidate, str) and candidate.strip():
                return escape(candidate.strip())
        return escape(json.dumps(value, ensure_ascii=False))
    return escape(_text(value))


def parse_acceptance(raw: str) -> dict[str, Any]:
    """``--acceptance`` is a JSON object, or ``@path`` to a JSON file.

    Raises :class:`ValueError` with a human reason when either is unusable —
    the caller turns that into a usage error (exit ``2``) and sends nothing.
    """
    text = raw.strip()
    if text.startswith("@"):
        path = Path(text[1:]).expanduser()
        try:
            text = path.read_text(encoding="utf-8")
        except OSError as exc:
            raise ValueError(str(exc)) from exc
    try:
        value = json.loads(text)
    except ValueError as exc:
        raise ValueError(str(exc)) from exc
    if not isinstance(value, dict):
        raise ValueError("acceptance must be a JSON object")
    return value


def _task_id(value: str) -> str:
    return (value or "").strip()


# --------------------------------------------------------------------- ls
@app.command("ls")
def ls(
    status: Annotated[
        str | None,
        typer.Option("--status", help="Only tasks in this status (e.g. needs_human)."),
    ] = None,
    project: Annotated[
        str | None,
        typer.Option("--project", help="Only tasks of this project id."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the GET /api/tasks payload verbatim."),
    ] = False,
) -> None:
    """List the workstation's tasks."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_ls(cfg, status, project, as_json)))


async def _ls(cfg: Config, status: str | None, project: str | None, as_json: bool) -> int:
    params: dict[str, Any] = {}
    if status and status.strip():
        params["status"] = status.strip()
    if project and project.strip():
        params["project_id"] = project.strip()
    payload, code, error = await _call(cfg, "GET", "/api/tasks", params=params or None)
    if code != 200:
        return _failed(cfg, code, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    rows_in = _rows(payload, "items")
    if not rows_in:
        ui.line(t("cli.task.empty"))
        return 0
    rows = [
        [
            escape(_text(_pick(item, "id"))),
            escape(_text(_pick(item, "status"))),
            escape(_text(_pick(item, "phase"))),
            escape(_text(_pick(item, "title") or _pick(item, "goal"))),
            escape(_text(_pick(item, "created_at"))),
        ]
        for item in rows_in
    ]
    ui.table(["ID", "STATUS", "PHASE", "TITLE", "CREATED"], rows)
    return 0


# --------------------------------------------------------------------- new
@app.command("new")
def new(
    goal: Annotated[str, typer.Argument(help="What the task should achieve.")],
    title: Annotated[
        str | None,
        typer.Option("--title", help="Short label (default: the goal's first line)."),
    ] = None,
    cwd: Annotated[
        str | None,
        typer.Option("--cwd", help="Working directory for the task."),
    ] = None,
    isolation: Annotated[
        str | None,
        typer.Option("--isolation", help="shared | worktree (default: the service's)."),
    ] = None,
    delivery_mode: Annotated[
        str | None,
        typer.Option("--delivery-mode", help="workspace | worktree (default: the service's)."),
    ] = None,
    base_ref: Annotated[
        str | None,
        typer.Option("--base-ref", help="Git ref the task starts from."),
    ] = None,
    acceptance: Annotated[
        str | None,
        typer.Option(
            "--acceptance", help="Acceptance contract as a JSON object, or @file with one."
        ),
    ] = None,
    no_start: Annotated[
        bool,
        typer.Option("--no-start", help="Create the task but leave it pending."),
    ] = False,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/tasks payload verbatim."),
    ] = False,
) -> None:
    """Create a task — the goal is required, the rest is optional contract."""
    cleaned = (goal or "").strip()
    if not cleaned:
        ui.error(t("cli.task.badGoal"))
        raise typer.Exit(2)
    if isolation is not None and isolation.strip().lower() not in ISOLATIONS:
        ui.error(t("cli.task.badIsolation"))
        raise typer.Exit(2)
    if delivery_mode is not None and delivery_mode.strip().lower() not in DELIVERY_MODES:
        ui.error(t("cli.task.badDeliveryMode"))
        raise typer.Exit(2)
    parsed: dict[str, Any] | None = None
    if acceptance is not None:
        try:
            parsed = parse_acceptance(acceptance)
        except ValueError as exc:
            ui.error(t("cli.task.badAcceptance", detail=str(exc)))
            raise typer.Exit(2) from exc
    cfg = load_cli_config()
    raise typer.Exit(
        asyncio.run(
            _new(
                cfg,
                cleaned,
                title=title.strip() if title else None,
                cwd=cwd,
                isolation=isolation.strip().lower() if isolation else None,
                delivery_mode=delivery_mode.strip().lower() if delivery_mode else None,
                base_ref=base_ref,
                acceptance=parsed,
                auto_start=not no_start,
                as_json=as_json,
            )
        )
    )


async def _new(
    cfg: Config,
    goal: str,
    *,
    title: str | None,
    cwd: str | None,
    isolation: str | None,
    delivery_mode: str | None,
    base_ref: str | None,
    acceptance: dict[str, Any] | None,
    auto_start: bool,
    as_json: bool,
) -> int:
    body: dict[str, Any] = {"goal": goal, "auto_start": auto_start}
    for key, value in (
        ("title", title),
        ("cwd", cwd),
        ("isolation", isolation),
        ("delivery_mode", delivery_mode),
        ("base_ref", base_ref),
        ("acceptance", acceptance),
    ):
        if value:
            body[key] = value
    payload, status, error = await _call(cfg, "POST", "/api/tasks", body=body)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    task = payload.get("task") if isinstance(payload.get("task"), dict) else {}
    ui.line(
        t(
            "cli.task.created",
            id=_text(_pick(task, "id")),
            title=_text(_pick(task, "title") or _pick(task, "goal")),
            status=_text(_pick(task, "status")),
        )
    )
    return 0


# -------------------------------------------------------------------- show
@app.command("show")
def show(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the GET /api/tasks/{id} payload verbatim."),
    ] = False,
) -> None:
    """Show one task with its recent runs, verifications and artifacts."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_show(cfg, cleaned, as_json)))


async def _show(cfg: Config, task_id: str, as_json: bool) -> int:
    payload, status, error = await _call(cfg, "GET", f"/api/tasks/{task_id}")
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    task = payload.get("task") if isinstance(payload.get("task"), dict) else {}
    pairs: list[tuple[str, str]] = [
        ("ID", _text(_pick(task, "id"))),
        (t("cli.task.field.title"), _text(_pick(task, "title"))),
        (t("cli.task.field.status"), _text(_pick(task, "status"))),
        (t("cli.task.field.phase"), _text(_pick(task, "phase"))),
        (t("cli.task.field.goal"), _text(_pick(task, "goal"))),
        (t("cli.task.field.cwd"), _text(_pick(task, "cwd"))),
        (t("cli.task.field.isolation"), _text(_pick(task, "isolation"))),
        (t("cli.task.field.deliveryMode"), _text(_pick(task, "delivery_mode"))),
        (t("cli.task.field.baseRef"), _text(_pick(task, "base_ref"))),
        (t("cli.task.field.tokens"), _text(_pick(task, "total_tokens_used"))),
        (t("cli.task.field.created"), _text(_pick(task, "created_at"))),
        (t("cli.task.field.updated"), _text(_pick(task, "updated_at"))),
    ]
    blocked_from = _pick(task, "blocked_from")
    if blocked_from:
        pairs.append((t("cli.task.field.blockedFrom"), _text(blocked_from)))
    revert_reason = _pick(task, "revert_reason")
    if revert_reason:
        pairs.append((t("cli.task.field.revertReason"), _text(revert_reason)))
    ui.kv(pairs)

    runs = _rows(payload, "runs")
    if runs:
        ui.table(
            ["ATTEMPT", "ROLE", "STATUS", "SESSION", "TOKENS", "STARTED"],
            [
                [
                    escape(_text(_pick(run, "attempt"))),
                    escape(_text(_pick(run, "role"))),
                    escape(_text(_pick(run, "status"))),
                    escape(_text(_pick(run, "session_id"))),
                    escape(_text(_run_tokens(run))),
                    escape(_text(_pick(run, "started_at"))),
                ]
                for run in runs[-SHOW_ROWS:]
            ],
            title=t("cli.task.section.runs"),
        )

    verifications = _rows(payload, "verifications")
    if verifications:
        ui.table(
            ["ATTEMPT", "VERDICT", "SCOPE", "FINAL", "SUMMARY", "CREATED"],
            [
                [
                    escape(_text(_pick(row, "attempt"))),
                    escape(_text(_pick(row, "verdict"))),
                    escape(_text(_pick(row, "scope"))),
                    _yes_no(_pick(row, "final")),
                    escape(_text(_pick(row, "summary"))),
                    escape(_text(_pick(row, "created_at"))),
                ]
                for row in verifications[-SHOW_ROWS:]
            ],
            title=t("cli.task.section.verifications"),
        )

    artifacts = _rows(payload, "artifacts")
    if artifacts:
        ui.table(
            ["KIND", "PATH", "BYTES", "CREATED"],
            [
                [
                    escape(_text(_pick(row, "kind"))),
                    escape(_text(_pick(row, "path"))),
                    escape(_text(_pick(row, "bytes"))),
                    escape(_text(_pick(row, "created_at"))),
                ]
                for row in artifacts[-SHOW_ROWS:]
            ],
            title=t("cli.task.section.artifacts"),
        )

    worktrees = _rows(payload, "worktrees")
    if worktrees:
        ui.table(
            ["PATH", "BRANCH", "STATUS", "BASE"],
            [
                [
                    escape(_text(_pick(row, "path"))),
                    escape(_text(_pick(row, "branch"))),
                    escape(_text(_pick(row, "status"))),
                    escape(_text(_pick(row, "base_sha"))),
                ]
                for row in worktrees[-SHOW_ROWS:]
            ],
            title=t("cli.task.section.worktrees"),
        )
    return 0


def _run_tokens(run: dict[str, Any]) -> str:
    tokens_in = _pick(run, "tokens_in")
    tokens_out = _pick(run, "tokens_out")
    if isinstance(tokens_in, bool) or isinstance(tokens_out, bool):
        return "—"
    if not isinstance(tokens_in, int) and not isinstance(tokens_out, int):
        return "—"
    return f"{tokens_in or 0}/{tokens_out or 0}"


# ------------------------------------------------------------- action verbs
async def _act(
    cfg: Config,
    task_id: str,
    suffix: str,
    *,
    body: dict[str, Any] | None,
    as_json: bool,
    message: str,
    **params: Any,
) -> int:
    """POST one task command and report the (single) ``{task}`` answer."""
    path = f"/api/tasks/{task_id}/{suffix}"
    payload, status, error = await _call(cfg, "POST", path, body=body)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    task = payload.get("task") if isinstance(payload.get("task"), dict) else {}
    task_ref = _pick(task, "id") or task_id
    ui.line(
        t(
            message,
            id=_text(task_ref),
            status=_text(_pick(task, "status")),
            **params,
        )
    )
    return 0


@app.command("cancel")
def cancel(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    reason: Annotated[
        str | None,
        typer.Option("--reason", help="Why the task is being cancelled (audited)."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/tasks/{id}/cancel payload verbatim."),
    ] = False,
) -> None:
    """Cancel a task (the state machine's only way out of an active task)."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_cancel(cfg, cleaned, reason, as_json)))


async def _cancel(cfg: Config, task_id: str, reason: str | None, as_json: bool) -> int:
    body = {"reason": reason} if reason and reason.strip() else None
    return await _act(
        cfg, task_id, "cancel", body=body, as_json=as_json, message="cli.task.cancelled"
    )


@app.command("retry")
def retry(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    reason: Annotated[
        str | None,
        typer.Option("--reason", help="Why a new attempt is being spent (audited)."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/tasks/{id}/retry payload verbatim."),
    ] = False,
) -> None:
    """Spend a new attempt on a task."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_retry(cfg, cleaned, reason, as_json)))


async def _retry(cfg: Config, task_id: str, reason: str | None, as_json: bool) -> int:
    body = {"reason": reason} if reason and reason.strip() else None
    return await _act(cfg, task_id, "retry", body=body, as_json=as_json, message="cli.task.retried")


@app.command("approve")
def approve(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    action: Annotated[
        str | None,
        typer.Option(
            "--action",
            help="approve | retry_new_attempt | revise_contract | resume_merge | "
            "extend_budget+retry_new_attempt (default: approve).",
        ),
    ] = None,
    reason: Annotated[
        str | None,
        typer.Option("--reason", help="Why you approved (audited)."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/tasks/{id}/approve payload verbatim."),
    ] = False,
) -> None:
    """Answer a ``needs_human`` gate with an explicit action."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    chosen = (action or "approve").strip().lower()
    if chosen not in ALLOWED_ACTIONS:
        ui.error(
            t(
                "cli.task.badAction",
                detail=action or "",
                choices=" | ".join(ALLOWED_ACTIONS),
            )
        )
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_approve(cfg, cleaned, chosen, reason, as_json)))


async def _approve(
    cfg: Config, task_id: str, action: str, reason: str | None, as_json: bool
) -> int:
    body: dict[str, Any] = {"action": action}
    if reason and reason.strip():
        body["reason"] = reason
    return await _act(
        cfg,
        task_id,
        "approve",
        body=body,
        as_json=as_json,
        message="cli.task.approved",
        action=action,
    )


@app.command("reject")
def reject(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    reason: Annotated[
        str | None,
        typer.Option("--reason", help="Why you rejected it (audited)."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/tasks/{id}/reject payload verbatim."),
    ] = False,
) -> None:
    """Reject a task waiting for a human (it becomes ``failed``)."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_reject(cfg, cleaned, reason, as_json)))


async def _reject(cfg: Config, task_id: str, reason: str | None, as_json: bool) -> int:
    body = {"reason": reason} if reason and reason.strip() else None
    return await _act(
        cfg, task_id, "reject", body=body, as_json=as_json, message="cli.task.rejected"
    )


@app.command("extend-budget")
def extend_budget(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    tokens: Annotated[
        int | None,
        typer.Option("--tokens", help="Extra tokens to grant this task."),
    ] = None,
    seconds: Annotated[
        int | None,
        typer.Option("--seconds", help="Extra wall-clock seconds to grant this task."),
    ] = None,
    action: Annotated[
        str | None,
        typer.Option(
            "--action",
            help="Follow-up needs_human action (e.g. retry_new_attempt); default: none.",
        ),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option(
            "--json", help="Print the POST /api/tasks/{id}/extend-budget payload verbatim."
        ),
    ] = False,
) -> None:
    """Add tokens and/or seconds to a task's budget."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    if (tokens is not None and tokens <= 0) or (seconds is not None and seconds <= 0):
        ui.error(t("cli.task.badBudget"))
        raise typer.Exit(2)
    chosen: str | None = None
    if action is not None:
        chosen = action.strip().lower()
        if chosen not in ALLOWED_ACTIONS:
            ui.error(t("cli.task.badAction", detail=action, choices=" | ".join(ALLOWED_ACTIONS)))
            raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_extend_budget(cfg, cleaned, tokens, seconds, chosen, as_json)))


async def _extend_budget(
    cfg: Config,
    task_id: str,
    tokens: int | None,
    seconds: int | None,
    action: str | None,
    as_json: bool,
) -> int:
    body: dict[str, Any] = {}
    if tokens is not None:
        body["tokens"] = tokens
    if seconds is not None:
        body["seconds"] = seconds
    if action is not None:
        body["action"] = action
    return await _act(
        cfg,
        task_id,
        "extend-budget",
        body=body or None,
        as_json=as_json,
        message="cli.task.budgetExtended",
    )


@app.command("merge")
def merge(
    task_id: Annotated[str, typer.Argument(help="Task id from `nini task ls`.")],
    reason: Annotated[
        str | None,
        typer.Option("--reason", help="Why the merge is approved (audited)."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option(
            "--json", help="Print the POST /api/tasks/{id}/approve-merge payload verbatim."
        ),
    ] = False,
) -> None:
    """Approve the pending worktree merge (``POST …/approve-merge``)."""
    cleaned = _task_id(task_id)
    if not cleaned:
        ui.error(t("cli.task.badId"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_merge(cfg, cleaned, reason, as_json)))


async def _merge(cfg: Config, task_id: str, reason: str | None, as_json: bool) -> int:
    body = {"reason": reason} if reason and reason.strip() else None
    return await _act(
        cfg, task_id, "approve-merge", body=body, as_json=as_json, message="cli.task.merged"
    )


# ----------------------------------------------------------------- cleanup
@app.command("cleanup")
def cleanup(
    task_id: Annotated[
        str | None,
        typer.Argument(help="Task id; omit to sweep every task's leftovers."),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST …/cleanup payload verbatim."),
    ] = False,
) -> None:
    """Reclaim worktrees and scratch artifacts for one task (or all of them)."""
    cleaned = _task_id(task_id) if task_id is not None else ""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_cleanup(cfg, cleaned, as_json)))


async def _cleanup(cfg: Config, task_id: str, as_json: bool) -> int:
    path = f"/api/tasks/{task_id}/cleanup" if task_id else "/api/tasks/cleanup"
    payload, status, error = await _call(cfg, "POST", path)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    removed = payload.get("removed")
    skipped = payload.get("skipped")
    ui.line(
        t(
            "cli.task.cleaned",
            removed=_count(removed),
            skipped=_count(skipped),
            size=_fmt_bytes(payload.get("bytes_freed")),
        )
    )
    orphans = payload.get("orphan_dirs")
    if isinstance(orphans, list) and orphans:
        ui.note(t("cli.task.orphans", dirs=", ".join(str(item) for item in orphans)))
    return 0


# ---------------------------------------------------------------- snapshot
@app.command("snapshot")
def snapshot(
    since_task_seq: Annotated[
        int | None,
        typer.Option(
            "--since-task-seq",
            help="Only replay events after this task outbox seq (default: 0).",
        ),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the GET /api/tasks/snapshot payload verbatim."),
    ] = False,
) -> None:
    """Pull the initial snapshot / incremental replay of the task board."""
    if since_task_seq is not None and since_task_seq < 0:
        ui.error(t("cli.task.badSeq"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_snapshot(cfg, since_task_seq, as_json)))


async def _snapshot(cfg: Config, since_task_seq: int | None, as_json: bool) -> int:
    params = {"since_task_seq": since_task_seq} if since_task_seq is not None else None
    payload, status, error = await _call(cfg, "GET", "/api/tasks/snapshot", params=params)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    tasks = _rows(payload, "tasks")
    events = _rows(payload, "events")
    ui.line(
        t(
            "cli.task.snapshot",
            tasks=len(tasks),
            events=len(events),
            seq=_text(_pick(payload, "latest_task_seq")),
        )
    )
    if _pick(payload, "resync_required") is True:
        ui.note(t("cli.task.resyncRequired"))
    if tasks:
        ui.table(
            ["ID", "STATUS", "PHASE", "TITLE"],
            [
                [
                    escape(_text(_pick(task, "id"))),
                    escape(_text(_pick(task, "status"))),
                    escape(_text(_pick(task, "phase"))),
                    escape(_text(_pick(task, "title") or _pick(task, "goal"))),
                ]
                for task in tasks
            ],
            title=t("cli.task.section.tasks"),
        )
    return 0


# ------------------------------------------------------------------- roles
@app.command("roles")
def roles(
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the GET /api/roles/config payload verbatim."),
    ] = False,
) -> None:
    """Show the (redacted) role → model routing config."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_roles(cfg, as_json)))


async def _roles(cfg: Config, as_json: bool) -> int:
    payload, status, error = await _call(cfg, "GET", "/api/roles/config")
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    enabled = payload.get("enabled")
    if enabled is True:
        state = t("cli.task.rolesOn")
    elif enabled is False:
        state = t("cli.task.rolesOff")
    else:
        state = _text(enabled)
    ui.line(t("cli.task.rolesState", state=state))
    configured = payload.get("roles")
    if not isinstance(configured, dict) or not configured:
        ui.line(t("cli.task.noRoles"))
        return 0
    ui.table(
        ["ROLE", "MODEL"],
        [[escape(str(role)), _model_text(value)] for role, value in configured.items()],
    )
    return 0


__all__ = ["ALLOWED_ACTIONS", "app", "parse_acceptance"]
