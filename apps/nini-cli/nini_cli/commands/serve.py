"""``nini serve`` — start the daemon, in the foreground or detached.

Two modes, same command:

* **single host** (default, ``docs/IDENTITY.md``): one ``nini-service`` for the
  machine + data directory. ``NINI_HOME`` is the host home
  (``~/.nini/workspaces/<active>`` on a workspace layout, else ``~/.nini``) and
  the port defaults to 4096. ``--workspace`` still names the global file/PTY
  root, but it never splits the service per directory.
* **project mode** (``NINI_PROJECTS=1`` only, retired N96 behaviour, see
  ``docs/PROJECTS.md``): the working tree is the project, with its own state dir
  and port. Kept for rollback and tests.
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated

import httpx
import typer

from nini_cli import __version__, ui
from nini_cli.config import read_service_record
from nini_cli.i18n import t

#: Explicit "I know, start on the empty database anyway" switch (env form).
ALLOW_NESTED_ENV = "NINI_ALLOW_NESTED_HOME"
_TRUE_VALUES = frozenset({"1", "true", "yes", "on"})


def _db_sessions(path: Path) -> int | None:
    """Session count of a database, or None when it is missing/unreadable."""
    from nini_cli import projects as project_model

    return project_model.db_sessions(path)


def _nearby_databases(home: Path) -> list[tuple[Path, int]]:
    """Other databases with sessions that live next to this home (§ incident)."""
    candidates = {home / "nini.db", home.parent / "nini.db"}
    candidates.update(home.glob("workspaces/*/nini.db"))
    found: list[tuple[Path, int]] = []
    for candidate in sorted(candidates):
        count = _db_sessions(candidate)
        if count:
            found.append((candidate, count))
    return found


def nested_home_allowed(flag: bool = False) -> bool:
    """``--allow-nested-home`` or ``NINI_ALLOW_NESTED_HOME=1`` releases the guard."""
    if flag:
        return True
    return os.environ.get(ALLOW_NESTED_ENV, "").strip().lower() in _TRUE_VALUES


def refuse_nested_home(home: Path, *, allow: bool = False) -> bool:
    """Report the nested-legacy-home situation and return ``True`` when refused.

    Kept side-effect-free except for the message so both the start path and
    :mod:`nini_cli.commands.status` render the same facts from the same helper.
    """
    if allow:
        return False
    from nini_cli import projects as project_model

    conflict = project_model.nested_home_conflict(home)
    if conflict is None:
        return False
    nested = ", ".join(
        t("cli.serve.nestedHome.nested", path=path, count=count) for path, count in conflict.nested
    )
    current = (
        t("cli.serve.nestedHome.missing")
        if conflict.sessions is None
        else t("cli.serve.nestedHome.count", count=conflict.sessions)
    )
    ui.error(
        t(
            "cli.serve.nestedHome.body",
            home=conflict.home,
            db=conflict.db,
            sessions=current,
            nested=nested,
        )
    )
    ui.hint(t("cli.serve.nestedHome.hint", start_home=conflict.start_home, home=conflict.home))
    return True


def _report_database(home: Path) -> None:
    """Print the resolved database, and shout if it looks like a fresh empty one."""
    path = home / "nini.db"
    count = _db_sessions(path)
    if count is None:
        ui.line(t("cli.serve.dbNew", path=path), style="dim")
        return
    ui.line(t("cli.serve.dbLine", path=path, count=count), style="dim")
    if count:
        return
    others = [(p, n) for p, n in _nearby_databases(home) if p != path]
    if others:
        hint = ", ".join(f"{p} ({n})" for p, n in others)
        ui.warn(t("cli.serve.dbEmpty", path=path, others=hint))


START_TIMEOUT_S = 15.0
#: The single host's port (``docs/IDENTITY.md``).
DEFAULT_PORT = 4096


def serve(
    host: Annotated[
        str, typer.Option("--host", help="Bind address (default: loopback).")
    ] = "127.0.0.1",
    port: Annotated[
        int | None,
        typer.Option(
            "--port",
            help="TCP port (default: 4096; project mode: the project's recorded port).",
        ),
    ] = None,
    workspace: Annotated[str, typer.Option("--workspace", help="Root for files and PTYs.")] = ".",
    detach: Annotated[
        bool, typer.Option("--detach", help="Background the daemon and write a pid file.")
    ] = False,
    allow_nested_home: Annotated[
        bool,
        typer.Option(
            "--allow-nested-home",
            help="Start even when a nested legacy home holds the real database.",
        ),
    ] = False,
) -> None:
    """Start nini-service (foreground, or --detach with pid + log files)."""
    from nini_cli import projects as project_model

    home = project_model.host_home()
    probe_host = _probe_host(host)
    workspace_path = Path(workspace).expanduser()
    requested_port = port

    project = _project_for(workspace_path)
    if project is not None:
        home = _project_home(project)
        workspace_path = Path(project.path)
        if requested_port is not None and requested_port != project.port:
            project = project_model.update_port(project, requested_port)
        port = requested_port if requested_port is not None else project.port
    elif port is None:
        # `[service] port` pins the machine's address; an explicit `--port`
        # still wins, and project mode keeps its own per-project port.
        from nini_cli.config import load_config

        cfg = load_config()
        port = cfg.service_port
        if host == "127.0.0.1":  # the flag's default, not a user choice
            host = cfg.service_host
        probe_host = _probe_host(host)

    workspace_path = Path(workspace_path).expanduser().resolve()
    assert port is not None

    # Refuse before the liveness check and before any spawn: a nested legacy home
    # would otherwise get a brand-new empty database (incident 2026-12-29).
    if refuse_nested_home(home, allow=nested_home_allowed(allow_nested_home)):
        raise typer.Exit(1)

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
        _report_database(home)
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
    # `nini restart` replays these exact parameters; `service.pid` alone says
    # "something runs" but never *what* to start again.
    write_service_state(
        home,
        {
            "pid": process.pid,
            "host": host,
            "port": port,
            "workspace": str(workspace_path),
            "argv": argv[1:],
            "started_at": datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z"),
            "version": __version__,
        },
    )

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
        write_service_state(home, None)
        raise typer.Exit(1)

    _report_database(home)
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


def service_state_path(home: Path) -> Path:
    """``service.json`` — the parameters `nini restart` replays."""
    return home / "service.json"


def write_service_state(home: Path, payload: dict[str, object] | None) -> None:
    """Atomically write (or remove) ``service.json`` with mode 0600.

    ``payload=None`` deletes the file: a start that never became healthy must
    not leave a record that a later restart would replay.
    """
    path = service_state_path(home)
    if payload is None:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
        return
    body = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        descriptor, temp = tempfile.mkstemp(dir=path.parent, prefix=".service.", suffix=".tmp")
        temp_path = Path(temp)
        try:
            os.fchmod(descriptor, 0o600)
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(body)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_path, path)
            os.chmod(path, 0o600)
        finally:
            temp_path.unlink(missing_ok=True)
    except OSError:
        pass


def read_service_state(home: Path) -> dict[str, object]:
    """The recorded start parameters, or ``{}`` on a pre-restart install.

    One reader for the whole CLI (``nini config``'s address resolution and
    ``nini restart``'s replay both go through :func:`config.read_service_record`).
    """
    return read_service_record(home)


def live_pid(home: Path) -> int | None:
    """The pid from ``service.pid`` when it is alive; a stale file is removed."""
    return _live_pid(home)


def clear_pid(home: Path) -> None:
    _write_pid(_pid_path(home), None)


def probe_host(host: str) -> str:
    """The address a client dials for a bind address (``0.0.0.0`` becomes loopback)."""
    return _probe_host(host)


def port_in_use(host: str, port: int) -> bool:
    return _port_in_use(_probe_host(host), port)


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
        # A just-started local daemon: never route the probe through a proxy.
        response = httpx.get(f"http://{host}:{port}/health", timeout=0.5, trust_env=False)
    except httpx.HTTPError:
        return False
    return response.status_code == 200


def _log_tail(path: Path, lines: int = 12) -> list[str]:
    try:
        content = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    return content[-lines:]


__all__ = [
    "ALLOW_NESTED_ENV",
    "DEFAULT_PORT",
    "START_TIMEOUT_S",
    "clear_pid",
    "live_pid",
    "nested_home_allowed",
    "port_in_use",
    "probe_host",
    "read_service_state",
    "refuse_nested_home",
    "serve",
    "service_state_path",
    "write_service_state",
]
