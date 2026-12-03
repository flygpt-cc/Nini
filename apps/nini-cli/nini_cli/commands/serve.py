"""``nini serve`` — start the daemon, in the foreground or detached.

Two modes, same command:

* **legacy / pinned home** (``NINI_HOME`` set, or an explicit ``service_url``):
  the daemon runs with that home and the port you pass (default 4096).
* **project mode** (no pinned home, no explicit URL, see ``docs/PROJECTS.md``):
  the working tree is the project. ``--workspace`` is resolved to its git
  worktree root, the project is registered (state dir + token), and the daemon
  runs with ``NINI_HOME=~/.nini/projects/<id>`` on the project's recorded port
  (or the next free one). This is what makes ``nini serve`` from ``src/`` and
  from the repository root the same daemon.
"""

from __future__ import annotations

import os
import socket
import subprocess
import sys
import time
from pathlib import Path
from typing import Annotated

import httpx
import typer

from nini_cli import ui
from nini_cli.config import nini_home
from nini_cli.i18n import t

START_TIMEOUT_S = 15.0


def serve(
    host: Annotated[
        str, typer.Option("--host", help="Bind address (default: loopback).")
    ] = "127.0.0.1",
    port: Annotated[
        int | None,
        typer.Option(
            "--port",
            help="TCP port (default: the project's recorded port, 4096 for the first).",
        ),
    ] = None,
    workspace: Annotated[str, typer.Option("--workspace", help="Root for files and PTYs.")] = ".",
    detach: Annotated[
        bool, typer.Option("--detach", help="Background the daemon and write a pid file.")
    ] = False,
) -> None:
    """Start nini-service (foreground, or --detach with pid + log files)."""
    home = nini_home()
    probe_host = _probe_host(host)
    workspace_path = Path(workspace).expanduser()
    requested_port = port

    project = _project_for(workspace_path)
    if project is not None:
        home = _project_home(project)
        workspace_path = Path(project.path)
        if requested_port is not None and requested_port != project.port:
            from nini_cli import projects as project_model

            project = project_model.update_port(project, requested_port)
        port = requested_port if requested_port is not None else project.port
    elif port is None:
        port = 4096

    workspace_path = Path(workspace_path).expanduser().resolve()
    assert port is not None

    running_pid = _live_pid(home)
    if running_pid is not None:
        # Kept in English on purpose: `service_boot._start_detached` greps this
        # line to tell "another caller had already started it" from "we started it".
        ui.warn(f"nini-service already running (pid {running_pid}); use `nini status`")
        raise typer.Exit(0)
    if _port_in_use(probe_host, port):
        ui.error(t("cli.serve.portInUse", port=port, host=probe_host))
        raise typer.Exit(1)

    argv = [
        sys.executable,
        "-m",
        "nini_service",
        "--host",
        host,
        "--port",
        str(port),
        "--workspace",
        str(workspace_path),
    ]

    if host not in {"127.0.0.1", "localhost", "::1", "[::1]"}:
        ui.warn(t("cli.serve.publicBind", host=host))

    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    env.pop("NINI_SERVICE_URL", None)

    if not detach:
        uri = f"http://{probe_host}:{port}"
        ui.line(
            t("cli.serve.starting", url=uri, workspace=str(workspace_path)),
            style="dim",
        )
        ui.line(t("cli.serve.token", path=home / "token"), style="dim")
        try:
            completed = subprocess.run(argv, check=False, env=env)
        except FileNotFoundError as exc:  # pragma: no cover - depends on the venv
            ui.error(t("cli.serve.spawnFailed", detail=exc))
            raise typer.Exit(1) from exc
        except KeyboardInterrupt:  # pragma: no cover - interactive only
            ui.line("stopped", style="dim")
            raise typer.Exit(130) from None
        raise typer.Exit(completed.returncode)

    # --detach -----------------------------------------------------------
    logs = home / "logs"
    logs.mkdir(parents=True, exist_ok=True, mode=0o700)
    log_path = logs / "service.log"
    pid_path = home / "service.pid"

    with log_path.open("ab") as log_handle:
        process = subprocess.Popen(
            argv,
            stdin=subprocess.DEVNULL,
            stdout=log_handle,
            stderr=subprocess.STDOUT,
            start_new_session=True,
            env=env,
        )
    _write_pid(pid_path, process.pid)

    if not _wait_healthy(probe_host, port):
        ui.error(
            t(
                "cli.serve.unhealthy",
                seconds=f"{START_TIMEOUT_S:g}",
                pid=process.pid,
            )
        )
        for line in _log_tail(log_path):
            ui.line(f"  {line}", style="dim")
        _write_pid(pid_path, None)
        raise typer.Exit(1)

    ui.ok(t("cli.serve.started", pid=process.pid, url=f"http://{probe_host}:{port}"))
    ui.line(t("cli.serve.logLine", path=log_path), style="dim")
    ui.line(t("cli.serve.pidLine", path=pid_path), style="dim")
    ui.line(t("cli.serve.token", path=home / "token"), style="dim")


def _project_for(workspace: Path):
    """The registered project for ``workspace`` when project mode applies."""
    from nini_cli import projects as project_model

    if not project_model.project_mode():
        return None
    root = project_model.resolve_root(workspace)
    try:
        return project_model.ensure_entry(root)
    except project_model.ProjectError as exc:
        ui.error(str(exc))
        raise typer.Exit(1) from exc


def _project_home(project) -> Path:
    from nini_cli import projects as project_model

    return project_model.state_dir_of(project)


def _probe_host(host: str) -> str:
    return "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host


def _port_in_use(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _pid_path(home: Path) -> Path:
    return home / "service.pid"


def _read_pid(home: Path) -> int | None:
    try:
        return int(_pid_path(home).read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _live_pid(home: Path) -> int | None:
    pid = _read_pid(home)
    if pid is None:
        return None
    try:
        os.kill(pid, 0)
    except OSError:
        _write_pid(_pid_path(home), None)
        return None
    return pid


def _write_pid(path: Path, pid: int | None) -> None:
    try:
        if pid is None:
            path.unlink(missing_ok=True)
            return
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        path.write_text(f"{pid}\n", encoding="utf-8")
    except OSError:
        pass


def _wait_healthy(host: str, port: int) -> bool:
    deadline = time.monotonic() + START_TIMEOUT_S
    while time.monotonic() < deadline:
        if _health(host, port):
            return True
        time.sleep(0.2)
    return False


def _health(host: str, port: int) -> bool:
    try:
        response = httpx.get(f"http://{host}:{port}/health", timeout=0.5)
    except httpx.HTTPError:
        return False
    return response.status_code == 200


def _log_tail(path: Path, lines: int = 12) -> list[str]:
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    return content[-lines:]


__all__ = ["serve"]
