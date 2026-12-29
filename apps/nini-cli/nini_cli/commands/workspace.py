"""``nini workspace`` and ``nini identity`` — multi-workspace profiles.

The filesystem layout is the one the desktop shell owns
(``apps/desktop/README.md``); this module only provides the CLI path to it, so
both entry points read and write exactly the same files. No service call is
needed: switching a workspace rewrites ``<root>/active`` and the daemon is
restarted with ``NINI_HOME=<root>/workspaces/<name>``.
"""

from __future__ import annotations

import asyncio
import os
import shlex
import signal
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Annotated, Any
from urllib.parse import urlsplit

import httpx
import typer
from nini_client import NiniClientError, NiniConnectionError, NiniHTTPError
from nini_core.identity_memory import compact_memory, report_memory
from nini_protocol import trust_env_for_url

from nini_cli import ui
from nini_cli.cli_util import client_for
from nini_cli.cli_util import config as load_cli_config
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.projects import realpath
from nini_cli.service_boot import ensure_service_or_exit
from nini_cli.workspace import (
    IDENTITY_FILES,
    WorkspaceError,
    WorkspaceStore,
    validate_identity_file,
    validate_name,
)

workspace_app = typer.Typer(
    help=(
        "Manage workspaces under $NINI_HOME/workspaces (ls/new/use/rm), and the"
        " daemon's writable project roots (list/add/remove)."
    ),
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)
identity_app = typer.Typer(
    help="Show or edit the identity documents of the active workspace.",
    no_args_is_help=True,
    add_completion=False,
    rich_markup_mode=None,
)

STOP_TIMEOUT_S = 5.0


def _store() -> WorkspaceStore:
    return WorkspaceStore()


def _fail(exc: Exception) -> typer.Exit:
    code = exc.exit_code if isinstance(exc, WorkspaceError) else 1
    ui.error(str(exc))
    return typer.Exit(code)


# ------------------------------------------------------- project roots (R4.1)
# `nini workspace new|use|rm` manage *profiles* under $NINI_HOME; the three
# commands below manage the daemon's writable **project roots**
# (`workspace ∪ projects.path`, see docs/API.md §15). A session may only start a
# terminal / read files in one of those roots, so `cd ~/repo && nini` needs the
# root registered — which is exactly what `add` does.

ROOTS_UNSUPPORTED = 404


def _roots_fail(exc: Exception) -> typer.Exit:
    """Turn a client error into the documented exit + one readable line."""
    if isinstance(exc, NiniHTTPError) and exc.status_code == ROOTS_UNSUPPORTED:
        ui.error(t("cli.roots.unsupported"))
        return typer.Exit(1)
    if isinstance(exc, NiniConnectionError):
        ui.error(f"{t('error.connect.title')}: {exc}")
        return typer.Exit(1)
    ui.error(str(exc))
    return typer.Exit(1)


async def _fetch_roots(cfg: Config) -> dict[str, Any]:
    async with client_for(cfg, timeout=10.0) as client:
        return await client.list_workspaces()


@workspace_app.command("list")
def roots_list(
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """List the daemon's writable project roots (not $NINI_HOME workspaces)."""
    cfg = load_cli_config()
    ensure_service_or_exit("nini workspace list", no_auto_start=no_auto_start, config=cfg)
    try:
        body = asyncio.run(_fetch_roots(cfg))
    except (NiniHTTPError, NiniConnectionError, NiniClientError) as exc:
        raise _roots_fail(exc) from exc

    workspace = str(body.get("workspace") or "")
    roots = [row for row in body.get("roots") or [] if isinstance(row, dict)]
    cwd = str(realpath(os.getcwd()))
    if not roots:
        ui.line(t("cli.roots.empty"))
        ui.line(f"  workspace: {workspace}", style="dim")
        return
    rows = []
    for row in roots:
        path = str(row.get("path") or "")
        badge = "*" if path == workspace else ("›" if _under(cwd, path) else "")
        rows.append([badge, path, ui.fmt_ts(row.get("last_used")), ui.short_id(row.get("id"))])
    ui.table(["", "ROOT", "LAST USED", "ID"], rows)
    ui.line(t("cli.roots.listHint"), style="dim")
    ui.line(f"workspace: {workspace}", style="dim")


@workspace_app.command("add")
def roots_add(
    path: Annotated[
        str, typer.Argument(help="Directory to make writable (default: the current one).")
    ] = ".",
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """Register a project root on the daemon (idempotent)."""
    cfg = load_cli_config()
    ensure_service_or_exit("nini workspace add", no_auto_start=no_auto_start, config=cfg)
    target = str(realpath(path))
    if not os.path.isdir(target):
        ui.error(f"{target} is not a directory")
        raise typer.Exit(2)

    async def run() -> dict[str, Any]:
        async with client_for(cfg, timeout=10.0) as client:
            return await client.register_workspace(str(target))

    try:
        body = asyncio.run(run())
    except (NiniHTTPError, NiniConnectionError, NiniClientError) as exc:
        raise _roots_fail(exc) from exc
    root = body.get("root") if isinstance(body, dict) else None
    ui.ok(t("cli.roots.added", path=target))
    if isinstance(root, dict):
        ui.line(f"  id: {root.get('id')}  name: {root.get('name')}", style="dim")
        ui.line(f"  last used: {ui.fmt_ts(root.get('last_used'))}", style="dim")


@workspace_app.command("remove")
def roots_remove(
    path: Annotated[str, typer.Argument(help="Registered directory to forget.")],
    force: Annotated[
        bool,
        typer.Option(
            "--force",
            help="Remove even when sessions still use it (sessions are kept as they are).",
        ),
    ] = False,
    no_auto_start: Annotated[
        bool,
        typer.Option("--no-auto-start", help="Do not start nini-service automatically."),
    ] = False,
) -> None:
    """Remove a project root from the daemon's writable set.

    Refused while a session's cwd is still under it (the first five are listed);
    ``--force`` removes the root only — no session is deleted and no cwd changes.
    The daemon's own workspace can never be removed.
    """
    cfg = load_cli_config()
    ensure_service_or_exit("nini workspace remove", no_auto_start=no_auto_start, config=cfg)
    target = str(realpath(path))

    async def run(force_it: bool) -> dict[str, Any]:
        async with client_for(cfg, timeout=10.0) as client:
            return await client.delete_workspace(str(target), force=force_it)

    try:
        body = asyncio.run(run(force))
    except NiniHTTPError as exc:
        if exc.code == "root_in_use":
            details = exc.details
            ui.error(t("cli.roots.inUse", total=details.get("total", "?"), path=target))
            for row in details.get("sessions") or []:
                if isinstance(row, dict):
                    ui.line(
                        f"  {ui.short_id(row.get('id'), 20)}  {row.get('cwd')}  "
                        f"{str(row.get('title') or '')[:40]}"
                    )
            ui.hint(t("cli.roots.inUseHint"))
            raise typer.Exit(1) from exc
        if exc.code == "workspace_not_removable":
            ui.error(t("cli.roots.workspacePinned", path=target))
            raise typer.Exit(1) from exc
        raise _roots_fail(exc) from exc
    except (NiniConnectionError, NiniClientError) as exc:
        raise _roots_fail(exc) from exc

    if not body.get("removed"):
        ui.line(t("cli.roots.alreadyAbsent", path=target), style="dim")
        return
    ui.ok(t("cli.roots.removed", path=target))
    ui.line(t("cli.roots.keepSessions"), style="dim")


def _under(path: str, root: str) -> bool:
    """Whether ``path`` is ``root`` or below it (both already real paths)."""
    if not root:
        return False
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


# ----------------------------------------------------------------------- ls


@workspace_app.command("ls")
def ls() -> None:
    """List workspaces; the active one is marked with ``*``."""
    store = _store()
    try:
        store.prepare()
        entries = store.list()
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc

    if not entries:
        ui.line("no workspaces yet — create one with `nini workspace new default`")
        return

    rows = [
        [
            "*" if entry.active else "",
            entry.name,
            ui.fmt_ts(entry.created_at),
            ui.fmt_ts(entry.last_used),
            entry.model or "-",
        ]
        for entry in entries
    ]
    ui.table(["", "NAME", "CREATED", "LAST USED", "MODEL"], rows)
    ui.line(f"{len(entries)} workspace(s) under {store.workspaces_dir}", style="dim")


@workspace_app.command("current")
def current() -> None:
    """Print the active workspace name (script friendly)."""
    store = _store()
    name = store.active_name()
    if name is None:
        ui.error(
            "no active workspace — create one with `nini workspace new default` "
            "or pick one with `nini workspace use <name>`"
        )
        raise typer.Exit(1)
    ui.write(f"{name}\n")
    if not ui.is_plain():
        ui.line(f"  {store.home_for(name)}", style="dim")


# ---------------------------------------------------------------------- new


@workspace_app.command("new")
def new(
    name: Annotated[str, typer.Argument(help="Workspace name: [a-z0-9-]{1,32}.")],
) -> None:
    """Create a workspace (token, metadata, four templates); does not switch."""
    store = _store()
    try:
        validate_name(name)
        info = store.create(name)
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc
    ui.ok(f"workspace {info.name} created")
    ui.line(f"  home: {store.home_for(info.name)}", style="dim")
    ui.line(f"  next: nini workspace use {info.name}", style="dim")


# ---------------------------------------------------------------------- use


@workspace_app.command("use")
def use(
    name: Annotated[str, typer.Argument(help="Workspace to make active.")],
    restart: Annotated[
        bool,
        typer.Option("--restart", help="Stop the old daemon and start one in the new home."),
    ] = False,
) -> None:
    """Point ``<root>/active`` at ``name``; restart the daemon on request."""
    store = _store()
    cfg = load_cli_config()
    previous = store.active_name()
    try:
        store.activate(name)
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc

    ui.ok(f"active workspace: {name}")
    if previous and previous != name:
        ui.line(f"  was: {previous}", style="dim")

    running = _running_pids(store) or _service_answers(cfg)
    if not running:
        return
    if not restart:
        ui.warn(
            "a nini-service is running against the old home — it keeps using it until "
            "restarted; re-run with `--restart` (or `nini serve --detach`)"
        )
        return
    _restart_service(store, cfg, name)


# ----------------------------------------------------------------------- rm


@workspace_app.command("rm")
def rm(
    name: Annotated[str, typer.Argument(help="Workspace to delete.")],
    yes: Annotated[bool, typer.Option("--yes", "-y", help="Skip the confirmation.")] = False,
) -> None:
    """Delete a workspace; refuses the active one and the last remaining one."""
    store = _store()
    try:
        validate_name(name)
        if not store.exists(name):
            raise WorkspaceError(f"workspace {name} does not exist")
        if len(store.list()) <= 1:
            raise WorkspaceError("cannot delete the last workspace")
        if store.active_name() == name:
            raise WorkspaceError(f"{name} is the active workspace — switch first")
        if not yes:
            if not (sys.stdin.isatty() and sys.stdout.isatty()):
                ui.error("refusing to delete without `--yes` (no interactive terminal)")
                raise typer.Exit(1)
            if not _confirm(name):
                ui.line("aborted", style="dim")
                raise typer.Exit(1)
        store.remove(name)
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc
    ui.ok(f"workspace {name} deleted")


def _confirm(name: str) -> bool:
    answer = typer.prompt(f"delete workspace {name} and every file in it? [y/N]", default="n")
    return answer.strip().lower() in {"y", "yes"}


# ------------------------------------------------------------------ identity


@identity_app.command("show")
def identity_show(
    file: Annotated[
        str | None,
        typer.Argument(help="IDENTITY|SOUL|USER|MEMORY (default: all four)."),
    ] = None,
    workspace: Annotated[
        str | None, typer.Option("--workspace", "-w", help="Workspace (default: active).")
    ] = None,
) -> None:
    """Print one or all identity documents of the active workspace."""
    store = _store()
    try:
        names = [validate_identity_file(file)] if file else list(IDENTITY_FILES)
        bodies = [(name, store.read_identity(workspace, name)) for name in names]
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc

    for name, body in bodies:
        if len(bodies) > 1:
            ui.line(f"## {name}", style="bold")
        if body:
            ui.write(body if body.endswith("\n") else body + "\n")
        else:
            ui.line(f"({name} is empty)", style="dim")


@identity_app.command("edit")
def identity_edit(
    file: Annotated[
        str | None,
        typer.Argument(help="IDENTITY|SOUL|USER|MEMORY (default: all four)."),
    ] = None,
    workspace: Annotated[
        str | None, typer.Option("--workspace", "-w", help="Workspace (default: active).")
    ] = None,
) -> None:
    """Open identity documents in ``$EDITOR`` (``$VISUAL`` wins)."""
    store = _store()
    try:
        names = [validate_identity_file(file)] if file else list(IDENTITY_FILES)
        # Read first so a missing active workspace fails before spawning an editor.
        paths = [store.identity_path(store.require_active(workspace), name) for name in names]
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc

    editor = os.environ.get("VISUAL") or os.environ.get("EDITOR") or "vi"
    argv = [*shlex.split(editor), *(str(path) for path in paths)]
    try:
        completed = subprocess.run(argv, check=False)
    except FileNotFoundError as exc:
        ui.error(f"cannot run editor {editor!r}: {exc}")
        raise typer.Exit(1) from exc
    except KeyboardInterrupt:
        raise typer.Exit(130) from None
    if completed.returncode != 0:
        ui.error(f"editor exited {completed.returncode}; files left as they were")
        raise typer.Exit(1)

    for path in paths:
        try:
            os.chmod(path, 0o600)
        except OSError:
            continue
        ui.ok(f"saved {path} (mode 600)")


@identity_app.command("compact")
def identity_compact(
    apply: Annotated[
        bool,
        typer.Option("--write", help="Write the compacted file (default: report only)."),
    ] = False,
    workspace: Annotated[
        str | None, typer.Option("--workspace", "-w", help="Workspace (default: active).")
    ] = None,
) -> None:
    """Report MEMORY.md size and drop exact duplicate entries (--write)."""
    store = _store()
    try:
        body = store.read_identity(workspace, "MEMORY.md")
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc
    report = report_memory(body)
    if report.bytes == 0:
        ui.line("(MEMORY.md is empty)", style="dim")
        return
    duplicates = len(report.duplicate_groups)
    ui.line(
        f"MEMORY.md: {report.bytes} / {report.limit} bytes, "
        f"{len(report.entries)} entries, {duplicates} duplicate group(s)"
    )
    if report.over_limit:
        ui.warn(
            f"over the {report.limit}-byte prompt cap by {report.bytes - report.limit} bytes; "
            "the tail is truncated in the system prompt"
        )
    if duplicates == 0:
        ui.ok("no exact duplicates to remove")
        return
    compacted, removed = compact_memory(body)
    after = report_memory(compacted)
    if not apply:
        ui.line(
            f"would remove {removed} duplicate item(s): "
            f"{report.bytes} -> {after.bytes} bytes (re-run with --write)"
        )
        return
    try:
        store.write_identity(workspace, "MEMORY.md", compacted)
    except (WorkspaceError, OSError) as exc:
        raise _fail(exc) from exc
    ui.ok(f"removed {removed} duplicate item(s): {report.bytes} -> {after.bytes} bytes")


# ----------------------------------------------------------------- restarting


def _pid_files(store: WorkspaceStore) -> list[Path]:
    candidates = [store.root / "service.pid"]
    if store.workspaces_dir.is_dir():
        candidates.extend(
            entry / "service.pid" for entry in store.workspaces_dir.iterdir() if entry.is_dir()
        )
    return candidates


def _running_pids(store: WorkspaceStore) -> list[int]:
    found: list[int] = []
    for path in _pid_files(store):
        try:
            pid = int(path.read_text(encoding="utf-8").strip())
        except (OSError, ValueError):
            continue
        try:
            os.kill(pid, 0)
        except OSError:
            path.unlink(missing_ok=True)
            continue
        found.append(pid)
    return found


def _service_answers(cfg: Config) -> bool:
    try:
        response = httpx.get(
            f"{cfg.service_url}/health",
            timeout=0.4,
            trust_env=trust_env_for_url(cfg.service_url),
        )
    except (httpx.HTTPError, OSError, ValueError):
        return False
    return response.status_code == 200


def _restart_service(store: WorkspaceStore, cfg: Config, name: str) -> None:
    """Stop the daemon(s) holding an old home, then start one in ``name``."""
    pids = _running_pids(store)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGTERM)
        except OSError:
            continue
    deadline = time.monotonic() + STOP_TIMEOUT_S
    while pids and time.monotonic() < deadline:
        pids = [pid for pid in pids if _alive(pid)]
        if not pids:
            break
        time.sleep(0.1)
    for pid in pids:
        try:
            os.kill(pid, signal.SIGKILL)
        except OSError:
            pass
    for path in _pid_files(store):
        try:
            path.unlink()
        except OSError:
            pass

    parts = urlsplit(cfg.service_url)
    host = parts.hostname or "127.0.0.1"
    port = parts.port or 4096
    if _port_in_use(host, port):
        ui.error(f"port {port} is still in use — stop the old service manually and retry")
        raise typer.Exit(1)

    home = store.home_for(name)
    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    argv = [
        sys.executable,
        "-m",
        "nini_cli",
        "serve",
        "--detach",
        "--host",
        host,
        "--port",
        str(port),
    ]
    ui.line(f"restarting nini-service with NINI_HOME={home}", style="dim")
    completed = subprocess.run(argv, check=False, env=env)
    if completed.returncode != 0:
        ui.error("failed to start the new service; the active pointer was still switched")
        raise typer.Exit(1)


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def _port_in_use(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


__all__ = ["identity_app", "workspace_app"]
