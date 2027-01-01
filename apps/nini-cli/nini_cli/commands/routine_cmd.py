"""``nini routine`` — the daemon's standing instructions, from the terminal.

A routine is ``{name, schedule (5-field cron, machine-local wall clock), prompt}``
kept by the daemon; the daemon's own tick loop opens a fresh session and runs
the prompt on every due slot (``docs/ROUTINES.md``). Like ``nini search``, this
command talks to the routes directly with the same bearer token — the Python
SDK predates ``/api/routines``.

Commands:

* ``nini routine ls`` — every routine with its schedule, next slot and last error;
* ``nini routine add NAME SCHEDULE PROMPT`` — create one; **requires ``--yes``**
  because a routine runs unsupervised and every tool call it makes is approved
  on the owner's behalf (the route answers ``422 routine_acknowledgement_required``
  without the acknowledgement);
* ``nini routine rm ID`` — delete one (an absent id is ``removed: false``, not
  an error);
* ``nini routine run ID`` — fire it now, through the same path the tick uses;
* ``nini routine runs ID`` — the run ledger, newest first (the notice outlet);
* ``nini routine enable ID`` / ``disable ID`` — flip the ``enabled`` flag.

Exit codes: ``0`` ok, ``1`` no daemon / HTTP error / the run did not start,
``2`` usage error (missing ``--yes``, empty name). ``--json`` prints the route's
payload verbatim.
"""

from __future__ import annotations

import asyncio
import json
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
    help="Routines: ls / add / rm / run / runs / enable / disable "
    "(the daemon fires them on schedule).",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

#: Mirrors ``nini_service.routines_api.RUNS_KEEP``: the ledger keeps this many
#: receipts per routine. The CLI never asks for more than the store keeps.
RUNS_MAX_LIMIT = 200
#: Mirrors ``RUNS_PAGE`` — the route's own default page.
RUNS_DEFAULT_LIMIT = 50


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
    """Report a failed request the way ``nini search`` does; always ``1``."""
    if status is None:
        ui.unreachable(cfg.service_url, error)
        ui.hint(start_hint())
        return 1
    if status == 401:
        ui.error(t("cli.routine.unauthorized"))
        ui.hint(t("cli.hint.token"))
        return 1
    ui.error(t("cli.routine.failed", status=status, detail=error or ""))
    return 1


def _bad_body() -> int:
    ui.error(t("cli.routine.badBody"))
    return 1


def _emit_json(payload: dict[str, Any]) -> None:
    ui.line(json.dumps(payload, ensure_ascii=False))


# --------------------------------------------------------------------- ls
@app.command("ls")
def ls(
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the /api/routines payload verbatim."),
    ] = False,
) -> None:
    """List every routine the daemon keeps."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_ls(cfg, as_json)))


async def _ls(cfg: Config, as_json: bool) -> int:
    payload, status, error = await _call(cfg, "GET", "/api/routines")
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    items = payload.get("items")
    rows_in = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
    if not rows_in:
        ui.line(t("cli.routine.empty"))
        return 0
    rows = [
        [
            escape(_text(item.get("id"))),
            escape(_text(item.get("name"))),
            escape(_text(item.get("schedule"))),
            "yes" if item.get("enabled") else "no",
            escape(_text(item.get("nextFireAt"))),
            escape(_text(item.get("lastFiredAt"))),
        ]
        for item in rows_in
    ]
    ui.table(["ID", "NAME", "SCHEDULE", "ON", "NEXT", "LAST"], rows)
    for item in rows_in:
        last_error = item.get("lastError")
        if isinstance(last_error, str) and last_error.strip():
            ui.note(t("cli.routine.lastError", id=_text(item.get("id")), error=last_error.strip()))
    return 0


# --------------------------------------------------------------------- add
@app.command("add")
def add(
    name: Annotated[str, typer.Argument(help="Short label shown in `nini routine ls`.")],
    schedule: Annotated[
        str,
        typer.Argument(help='5-field cron on the machine\'s local clock, e.g. "0 8 * * *".'),
    ],
    prompt: Annotated[str, typer.Argument(help="What to run on every slot.")],
    yes: Annotated[
        bool,
        typer.Option(
            "--yes",
            "-y",
            help="Acknowledge the routine runs unsupervised: every tool call is approved for you.",
        ),
    ] = False,
    cwd: Annotated[
        str | None,
        typer.Option("--cwd", help="Working directory for the run (default: the daemon's)."),
    ] = None,
    model: Annotated[
        str | None,
        typer.Option("--model", help="Model for the run (default: the daemon's)."),
    ] = None,
    disabled: Annotated[
        bool,
        typer.Option(
            "--disabled",
            help="Create it switched off; turn it on later with `nini routine enable ID`.",
        ),
    ] = False,
    task_mode: Annotated[
        bool,
        typer.Option(
            "--task-mode",
            help="Run each slot as an Agent Workstation Task (tracked delivery).",
        ),
    ] = False,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/routines payload verbatim."),
    ] = False,
) -> None:
    """Create a routine — gated on one explicit acknowledgement (`--yes`)."""
    title = (name or "").strip()
    if not title:
        ui.error(t("cli.routine.badName"))
        raise typer.Exit(2)
    if not yes:
        # The route refuses an un-acknowledged create with `422
        # routine_acknowledgement_required`; stop here so the message is a
        # usage error naming the flag, and no request is sent.
        ui.error(t("cli.routine.ackRequired"))
        raise typer.Exit(2)
    cfg = load_cli_config()
    raise typer.Exit(
        asyncio.run(_add(cfg, title, schedule, prompt, cwd, model, disabled, task_mode, as_json))
    )


async def _add(
    cfg: Config,
    name: str,
    schedule: str,
    prompt: str,
    cwd: str | None,
    model: str | None,
    disabled: bool,
    task_mode: bool,
    as_json: bool,
) -> int:
    body: dict[str, Any] = {
        "name": name,
        "schedule": schedule,
        "prompt": prompt,
        "enabled": not disabled,
        "acknowledged": True,
    }
    if cwd:
        body["cwd"] = cwd
    if model:
        body["model"] = model
    if task_mode:
        body["task_mode"] = True
    payload, status, error = await _call(cfg, "POST", "/api/routines", body=body)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    routine = payload.get("routine") if isinstance(payload.get("routine"), dict) else {}
    ui.line(
        t(
            "cli.routine.created",
            id=_text(routine.get("id")),
            name=_text(routine.get("name")),
            schedule=_text(routine.get("schedule")),
            next=_text(routine.get("nextFireAt")),
        )
    )
    return 0


# --------------------------------------------------------------------- rm
@app.command("rm")
def rm(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`) from `nini routine ls`.")],
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the DELETE /api/routines/{id} payload verbatim."),
    ] = False,
) -> None:
    """Delete a routine."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_rm(cfg, routine_id, as_json)))


async def _rm(cfg: Config, routine_id: str, as_json: bool) -> int:
    path = f"/api/routines/{routine_id}"
    payload, status, error = await _call(cfg, "DELETE", path)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    if payload.get("removed") is True:
        ui.line(t("cli.routine.removed", id=routine_id))
    else:
        ui.note(t("cli.routine.missing", id=routine_id))
    return 0


# --------------------------------------------------------------------- run
@app.command("run")
def run(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`) from `nini routine ls`.")],
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the POST /api/routines/{id}/run payload verbatim."),
    ] = False,
) -> None:
    """Fire a routine now — the explicit "do it now" button."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_run(cfg, routine_id, as_json)))


async def _run(cfg: Config, routine_id: str, as_json: bool) -> int:
    path = f"/api/routines/{routine_id}/run"
    payload, status, error = await _call(cfg, "POST", path)
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0 if not payload.get("error") else 1
    session_id = payload.get("sessionId")
    failure = payload.get("error")
    if isinstance(failure, str) and failure.strip():
        # The write happened (a ledger row exists), but the run did not start.
        ui.error(t("cli.routine.fireFailed", id=routine_id, error=failure.strip()))
        return 1
    ui.line(t("cli.routine.fired", id=routine_id, session=_text(session_id)))
    return 0


# --------------------------------------------------------------------- runs
@app.command("runs")
def runs(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`) from `nini routine ls`.")],
    limit: Annotated[
        int | None,
        typer.Option(
            "--limit",
            "-n",
            help=(
                f"Max receipts ({RUNS_DEFAULT_LIMIT} by default, {RUNS_MAX_LIMIT} max; "
                "clamped the same way the store clamps it)."
            ),
        ),
    ] = None,
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the /api/routines/{id}/runs payload verbatim."),
    ] = False,
) -> None:
    """Show the run ledger — did the 08:00 run happen, and where is its session."""
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_runs(cfg, routine_id, limit, as_json)))


# ---------------------------------------------------------- enable / disable
def _patch_enabled(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`).")],
    enabled: bool,
    as_json: bool,
) -> None:
    cfg = load_cli_config()
    raise typer.Exit(asyncio.run(_set_enabled(cfg, routine_id, enabled, as_json)))


@app.command("enable")
def enable(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`).")],
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the PATCH /api/routines/{id} payload verbatim."),
    ] = False,
) -> None:
    """Switch a routine on (the tick loop picks it up again)."""
    _patch_enabled(routine_id, True, as_json)


@app.command("disable")
def disable(
    routine_id: Annotated[str, typer.Argument(help="Routine id (`rtn_…`).")],
    as_json: Annotated[
        bool,
        typer.Option("--json", help="Print the PATCH /api/routines/{id} payload verbatim."),
    ] = False,
) -> None:
    """Switch a routine off without deleting it or its run ledger."""
    _patch_enabled(routine_id, False, as_json)


async def _set_enabled(cfg: Config, routine_id: str, enabled: bool, as_json: bool) -> int:
    payload, status, error = await _call(
        cfg, "PATCH", f"/api/routines/{routine_id}", body={"enabled": enabled}
    )
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    routine = payload.get("routine")
    item = routine if isinstance(routine, dict) else {}
    ui.line(t("cli.routine.enabled", id=_text(item.get("id")), state=_state(item.get("enabled"))))
    return 0


def _state(enabled: Any) -> str:
    """``on`` / ``off`` for one routine's switch (never a bare ``None``)."""
    return t("cli.routine.on") if enabled is True else t("cli.routine.off")


def clamp_limit(value: int | None) -> int:
    """``limit`` in ``1..RUNS_MAX_LIMIT``; missing → the route's default page."""
    if value is None:
        return RUNS_DEFAULT_LIMIT
    return max(1, min(int(value), RUNS_MAX_LIMIT))


async def _runs(cfg: Config, routine_id: str, limit: int | None, as_json: bool) -> int:
    path = f"/api/routines/{routine_id}/runs"
    payload, status, error = await _call(cfg, "GET", path, params={"limit": clamp_limit(limit)})
    if status != 200:
        return _failed(cfg, status, error)
    if payload is None:
        return _bad_body()
    if as_json:
        _emit_json(payload)
        return 0
    items = payload.get("items")
    rows_in = [item for item in items if isinstance(item, dict)] if isinstance(items, list) else []
    if not rows_in:
        ui.line(t("cli.routine.noRuns", id=routine_id))
        return 0
    rows = [
        [
            escape(_text(row.get("firedAt"))),
            escape(_text(row.get("status"))),
            escape(_text(row.get("mode"))),
            escape(_text(row.get("sessionId"))),
            escape(_text(row.get("detail"))),
        ]
        for row in rows_in
    ]
    ui.table(["AT", "STATUS", "MODE", "SESSION", "DETAIL"], rows)
    return 0


def _text(value: Any) -> str:
    """One table cell: ``None`` renders as an em dash, never ``"None"``."""
    if value is None:
        return "—"
    text = str(value).strip()
    return text or "—"


__all__ = ["app", "clamp_limit"]
