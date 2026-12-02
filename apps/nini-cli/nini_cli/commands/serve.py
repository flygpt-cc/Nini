"""``nini serve`` — start the daemon, in the foreground or detached."""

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

START_TIMEOUT_S = 15.0


def serve(
    host: Annotated[
        str, typer.Option("--host", help="Bind address (default: loopback).")
    ] = "127.0.0.1",
    port: Annotated[int, typer.Option("--port", help="TCP port (default: 4096).")] = 4096,
    workspace: Annotated[str, typer.Option("--workspace", help="Root for files and PTYs.")] = ".",
    detach: Annotated[
        bool, typer.Option("--detach", help="Background the daemon and write a pid file.")
    ] = False,
) -> None:
    """Start nini-service (foreground, or --detach with pid + log files)."""
    home = nini_home()
    probe_host = _probe_host(host)
    workspace_path = str(Path(workspace).expanduser().resolve())

    running_pid = _live_pid()
    if running_pid is not None:
        ui.warn(f"nini-service already running (pid {running_pid}); use `nini status`")
        raise typer.Exit(0)
    if _port_in_use(probe_host, port):
        ui.error(
            f"port {port} on {probe_host} is already in use — another service is listening. "
            "Check `nini status`, pick another `--port`, or stop the other process."
        )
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
        workspace_path,
    ]

    if host not in {"127.0.0.1", "localhost", "::1", "[::1]"}:
        ui.warn(
            f"binding to {host}: anyone who can reach it and has the token can run commands "
            "as you; prefer loopback plus `nini pair`"
        )

    if not detach:
        uri = f"http://{probe_host}:{port}"
        ui.line(f"starting nini-service on {uri} (workspace {workspace_path})", style="dim")
        ui.line(f"token: {home / 'token'}", style="dim")
        try:
            completed = subprocess.run(argv, check=False)
        except FileNotFoundError as exc:  # pragma: no cover - depends on the venv
            ui.error(f"cannot start nini_service: {exc}")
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
            env=os.environ.copy(),
        )
    _write_pid(pid_path, process.pid)

    if not _wait_healthy(probe_host, port):
        ui.error(
            f"nini-service did not become healthy within {START_TIMEOUT_S:g}s (pid {process.pid})"
        )
        for line in _log_tail(log_path):
            ui.line(f"  {line}", style="dim")
        _write_pid(pid_path, None)
        raise typer.Exit(1)

    ui.ok(f"nini-service started — pid {process.pid}, http://{probe_host}:{port}")
    ui.line(f"  log:   {log_path}", style="dim")
    ui.line(f"  pid:   {pid_path}", style="dim")
    ui.line(f"  token: {home / 'token'}", style="dim")


def _probe_host(host: str) -> str:
    return "127.0.0.1" if host in {"0.0.0.0", "::", ""} else host


def _port_in_use(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def _pid_path() -> Path:
    return nini_home() / "service.pid"


def _read_pid() -> int | None:
    try:
        return int(_pid_path().read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _live_pid() -> int | None:
    pid = _read_pid()
    if pid is None:
        return None
    try:
        os.kill(pid, 0)
    except OSError:
        _write_pid(_pid_path(), None)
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
