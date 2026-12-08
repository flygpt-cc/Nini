"""``nini restart`` — stop the daemon and start it again with the same parameters.

``nini serve --detach`` records what it started in ``${NINI_HOME}/service.json``
(host / port / workspace / argv). A restart is then just: read that record, stop
the old pid (SIGTERM, then SIGKILL after ``--timeout``), wait for the port to be
free, and run ``nini serve --detach`` again with the same parameters and the
same ``NINI_HOME``.

Old installs have no ``service.json``. For them the parameters are recovered
from ``ps -o command= -p <pid>``; when even that fails the documented defaults
apply (``127.0.0.1:4096``, the current directory) and one line says so — a
restart that silently changes the port would be worse than a loud fallback.

A restart is **not atomic**: the old process is gone before the new one exists.
Every failure that leaves the machine without a daemon therefore ends with the
exact command to bring it back (see ``cli.restart.recover``).
"""

from __future__ import annotations

import json
import os
import shlex
import signal
import socket
import subprocess
import sys
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Annotated, Any

import httpx
import typer

from nini_cli import ui
from nini_cli.commands import serve as serve_cmd
from nini_cli.config import service_address_from_record
from nini_cli.i18n import t

#: How long SIGTERM gets before SIGKILL (``--timeout``).
DEFAULT_TIMEOUT_S = 10.0
#: Health probe budget for the freshly started daemon.
HEALTH_TIMEOUT_S = 5.0
#: The single host's port (``docs/IDENTITY.md``), reused as the fallback.
DEFAULT_PORT = serve_cmd.DEFAULT_PORT

#: Remote restart (`--helper`, spawned by `POST /api/service/restart`).
HELPER_WAIT_S = 60.0
HELPER_GRACE_S = 3.0
HELPER_PORT_WAIT_S = 15.0
HELPER_ATTEMPTS = 2
HELPER_RETRY_DELAY_S = 2.0
RESTART_LOG = Path("logs") / "restart.log"

#: Seams for tests: replace with a recorder to assert argv/env/signals.
_popen: Callable[..., Any] = subprocess.Popen


def _ps(pid: int) -> str | None:
    return _run_ps(pid)


class RestartError(RuntimeError):
    """A restart that did not end with a healthy daemon on the same port."""

    exit_code = 1

    def __init__(
        self,
        message: str,
        *,
        detail: str = "",
        hint: str | None = None,
        code: str = "restart_failed",
    ) -> None:
        super().__init__(message)
        self.detail = detail
        self.hint = hint
        self.code = code


@dataclass(slots=True)
class ServiceState:
    """Where the daemon lives and how it was started."""

    host: str
    port: int
    workspace: Path
    source: str  # "record" | "ps" | "default"
    pid: int | None = None


@dataclass(slots=True)
class RestartResult:
    was_running: bool
    pid: int | None
    host: str
    port: int
    workspace: Path
    old_version: str | None = None
    new_version: str | None = None
    parameters_from: str = "default"

    @property
    def url(self) -> str:
        return f"http://{serve_cmd.probe_host(self.host)}:{self.port}"

    def as_dict(self) -> dict[str, object]:
        return {
            "ok": True,
            "was_running": self.was_running,
            "pid": self.pid,
            "host": self.host,
            "port": self.port,
            "workspace": str(self.workspace),
            "url": self.url,
            "old_version": self.old_version,
            "new_version": self.new_version,
            "parameters_from": self.parameters_from,
        }


# ------------------------------------------------------------ reading the state


def _run_ps(pid: int) -> str | None:
    """``ps -o command= -p <pid>`` — the pre-``service.json`` recovery path."""
    try:
        completed = subprocess.run(  # noqa: S603 - fixed argv, no shell
            ["ps", "-o", "command=", "-p", str(pid)],
            capture_output=True,
            text=True,
            timeout=5,
            check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    output = (completed.stdout or "").strip()
    return output or None


def parse_ps_command(command: str) -> dict[str, str]:
    """Pull ``--host`` / ``--port`` / ``--workspace`` out of a command line.

    Only a line that really is ``nini_service`` counts: another process that
    happens to own a recycled pid must not lend us its flags.
    """
    try:
        tokens = shlex.split(command)
    except ValueError:
        return {}
    if not any("nini_service" in token for token in tokens):
        return {}
    found: dict[str, str] = {}
    for name in ("host", "port", "workspace"):
        flag = f"--{name}"
        for index, token in enumerate(tokens):
            if token == flag and index + 1 < len(tokens):
                found[name] = tokens[index + 1]
                break
            if token.startswith(f"{flag}="):
                found[name] = token.split("=", 1)[1]
                break
    return found


def is_service_command(command: str) -> bool:
    """Does this ``ps`` line look like ``nini_service`` (pid-reuse guard)?"""
    try:
        tokens = shlex.split(command)
    except ValueError:
        return False
    return any("nini_service" in token for token in tokens)


def resolve_state(
    home: Path,
    *,
    pid: int | None,
    ps_reader: Callable[[int], str | None] | None = None,
) -> ServiceState:
    """Record → ``ps`` → defaults, field by field.

    ``source`` names the *weakest* source that contributed a value, so the
    caller can say "restored from the process list" or "fell back to defaults"
    without guessing.
    """
    record = serve_cmd.read_service_state(home)
    # Shared parser (config) so `status` and `restart` never disagree about what
    # a service.json address means. Liveness is checked by the caller/status, not
    # here: a *stopped* daemon's last address is exactly what restart replays.
    address = service_address_from_record(record)
    host = address[0] if address else None
    port = address[1] if address else None
    workspace = _path_or_none(record.get("workspace"))

    if host and port and workspace:
        return ServiceState(host=host, port=port, workspace=workspace, source="record", pid=pid)

    parsed: dict[str, str] = {}
    if pid is not None:
        reader = ps_reader or _ps
        command = reader(pid)
        if command:
            parsed = parse_ps_command(command)

    if host is None:
        host = parsed.get("host") or "127.0.0.1"
    if port is None:
        port = _int_or_none(parsed.get("port"))
    if workspace is None:
        workspace = _path_or_none(parsed.get("workspace"))

    if port is not None and workspace is not None:
        return ServiceState(host=host, port=port, workspace=workspace, source="ps", pid=pid)

    return ServiceState(
        host=host or "127.0.0.1",
        port=port if port is not None else _config_default_port(),
        workspace=workspace if workspace is not None else Path.cwd(),
        source="default",
        pid=pid,
    )


def _config_default_port() -> int:
    """`[service] port` when configured, else the documented 4096.

    A restart that loses `service.json` (a fresh install, a hand-started daemon)
    must come back on the same port the machine is configured for.
    """
    try:
        from nini_cli.config import load_config

        return int(load_config().service_port)
    except Exception:  # noqa: BLE001 - a bad config must not block a restart
        return DEFAULT_PORT


def _int_or_none(value: object) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int) and value > 0:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        parsed = int(value.strip())
        return parsed if parsed > 0 else None
    return None


def _path_or_none(value: object) -> Path | None:
    if isinstance(value, str) and value.strip():
        return Path(value).expanduser()
    return None


# --------------------------------------------------------------- stopping a pid


def _alive(pid: int) -> bool:
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    return True


def stop_pid(
    pid: int,
    *,
    timeout: float = DEFAULT_TIMEOUT_S,
    kill: Callable[[int, int], None] = os.kill,
    alive: Callable[[int], bool] = _alive,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> str:
    """SIGTERM, wait, then SIGKILL. Returns ``"term"`` / ``"kill"`` / ``"gone"``."""
    try:
        kill(pid, signal.SIGTERM)
    except OSError:
        return "gone"
    deadline = clock() + max(float(timeout), 0.0)
    while clock() < deadline:
        if not alive(pid):
            return "term"
        sleep(0.05)
    if not alive(pid):
        return "term"
    try:
        kill(pid, signal.SIGKILL)
    except OSError:
        return "term"
    for _ in range(20):
        if not alive(pid):
            break
        sleep(0.05)
    return "kill"


def wait_port_free(
    host: str,
    port: int,
    *,
    timeout: float = DEFAULT_TIMEOUT_S,
    sleep: Callable[[float], None] = time.sleep,
    probe: Callable[[str, int], bool] | None = None,
) -> bool:
    """Wait until nothing accepts connections on ``host:port``."""
    check = probe or (lambda h, p: _connectable(h, p))
    deadline = time.monotonic() + max(float(timeout), 0.0)
    while time.monotonic() < deadline:
        if not check(host, port):
            return True
        sleep(0.1)
    return not check(host, port)


def _connectable(host: str, port: int, timeout: float = 0.5) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


# ------------------------------------------------------------- versions / health


def service_token(home: Path) -> str | None:
    """The token the daemon in ``home`` accepts (``NINI_TOKEN`` wins)."""
    from nini_cli.cli_util import service_token as resolve_token

    try:
        return resolve_token()
    except Exception:  # noqa: BLE001 - a broken config must not block the restart
        from nini_cli import projects

        return projects.read_token(home)


def probe_version(host: str, port: int, token: str | None, *, timeout: float = 1.0) -> str | None:
    """``version`` from ``/api/info`` (token) or ``/health``; ``None`` if unreachable."""
    base = f"http://{serve_cmd.probe_host(host)}:{port}"
    headers = {"Authorization": f"Bearer {token}"} if token else {}
    for path, extra in (("/api/info", headers), ("/health", {})):
        try:
            response = httpx.get(f"{base}{path}", headers=extra, timeout=timeout, trust_env=False)
        except (httpx.HTTPError, OSError, ValueError):
            continue
        if response.status_code != 200:
            continue
        try:
            payload = response.json()
        except ValueError:
            continue
        if isinstance(payload, dict) and payload.get("version"):
            return str(payload["version"])
    return None


def wait_healthy(
    host: str,
    port: int,
    *,
    token: str | None,
    timeout: float = HEALTH_TIMEOUT_S,
    sleep: Callable[[float], None] = time.sleep,
    probe: Callable[..., str | None] | None = None,
) -> str | None:
    """Poll ``/api/info`` until it answers; returns its version (may be ``""``)."""
    version_probe = probe or probe_version
    deadline = time.monotonic() + max(float(timeout), 0.0)
    while True:
        version = version_probe(host, port, token)
        if version is not None:
            return version
        if time.monotonic() >= deadline:
            return None
        sleep(0.1)


# ---------------------------------------------------------------- starting again


def _spawn_serve(
    home: Path,
    host: str,
    port: int,
    workspace: Path,
    *,
    timeout: float,
) -> tuple[int, str]:
    """Run ``nini serve --detach`` with the same parameters; returns (rc, output)."""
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
        "--workspace",
        str(workspace),
    ]
    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    env.pop("NINI_SERVICE_URL", None)
    process = _popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
        env=env,
    )
    budget = timeout + serve_cmd.START_TIMEOUT_S + 10.0
    try:
        output, _ = process.communicate(timeout=budget)
    except subprocess.TimeoutExpired:
        process.kill()
        output, _ = process.communicate()
        return 1, (output or "") + "\n" + t("cli.restart.spawnTimeout", seconds=f"{budget:g}")
    return int(process.returncode or 0), output or ""


def _recover_hint(host: str, port: int, workspace: Path) -> str:
    return t(
        "cli.restart.recover",
        host=host,
        port=port,
        workspace=str(workspace),
    )


def restart_service(
    *,
    port: int | None = None,
    workspace: str | Path | None = None,
    timeout: float = DEFAULT_TIMEOUT_S,
    home: Path | None = None,
    start_if_down: bool = True,
    announce: Callable[[str], None] | None = None,
) -> RestartResult | None:
    """Stop and start the daemon; raise :class:`RestartError` when it is down.

    ``start_if_down=False`` (the upgrade path) returns ``None`` when nothing was
    running instead of starting a daemon the user did not ask for.
    """
    from nini_cli.projects import host_home

    home_path = Path(home) if home is not None else host_home()
    # Diagnostics go to stderr so `--json` stdout stays one parseable object.
    say = announce or (lambda message: ui.note(message))
    pid = serve_cmd.live_pid(home_path)
    state = resolve_state(home_path, pid=pid)
    if port is not None:
        state.port = int(port)
    if workspace is not None:
        state.workspace = Path(workspace).expanduser().resolve()
    state.workspace = Path(state.workspace).expanduser()

    host = state.host
    dial_host = serve_cmd.probe_host(host)
    result = RestartResult(
        was_running=pid is not None,
        pid=pid,
        host=host,
        port=state.port,
        workspace=state.workspace,
        parameters_from=state.source,
    )
    if state.source == "ps":
        say(t("cli.restart.stateFromPs"))
    elif state.source == "default":
        # "Falling back to 4096" would be a lie when the caller passed --port /
        # --workspace: those are the parameters, and the record was simply absent
        # (a fresh install).
        if port is None and workspace is None:
            say(
                t(
                    "cli.restart.stateDefault",
                    port=state.port,
                    workspace=str(state.workspace),
                )
            )
        else:
            say(
                t(
                    "cli.restart.stateExplicit",
                    port=state.port,
                    workspace=str(state.workspace),
                )
            )

    token = service_token(home_path)
    if pid is None:
        serve_cmd.clear_pid(home_path)
        serve_cmd.write_service_state(home_path, None)
        if not start_if_down:
            # Upgrade path: nothing was running, so there is nothing to restart.
            return None
        say(t("cli.restart.notRunning"))
    else:
        result.old_version = probe_version(host, state.port, token)
        say(t("cli.restart.stopping", pid=pid))
        outcome = stop_pid(pid, timeout=timeout)
        if outcome == "kill":
            say(t("cli.restart.killed", pid=pid, seconds=f"{timeout:g}"))
        serve_cmd.clear_pid(home_path)
        # The pid file may live in a home the daemon does not own (workspace
        # switch); the record is stale the moment the process is gone.
        serve_cmd.write_service_state(home_path, None)

    if serve_cmd.port_in_use(host, state.port) and not wait_port_free(
        host, state.port, timeout=timeout
    ):
        raise RestartError(
            t("cli.restart.portBusy", host=dial_host, port=state.port),
            hint=t("cli.restart.portBusyHint", port=state.port),
            code="port_busy",
        )

    code, output = _spawn_serve(home_path, host, state.port, state.workspace, timeout=timeout)
    if code != 0:
        raise RestartError(
            t("cli.restart.startFailed", code=code, workspace=str(state.workspace)),
            detail=output.strip(),
            hint=_recover_hint(host, state.port, state.workspace),
            code="start_failed",
        )

    new_pid = serve_cmd.live_pid(home_path)
    result.pid = new_pid
    version = wait_healthy(
        host,
        state.port,
        token=service_token(home_path) or token,
        timeout=HEALTH_TIMEOUT_S,
    )
    if version is None:
        if new_pid is not None:
            stop_pid(new_pid, timeout=timeout)
        serve_cmd.clear_pid(home_path)
        serve_cmd.write_service_state(home_path, None)
        raise RestartError(
            t("cli.restart.unhealthy", seconds=f"{HEALTH_TIMEOUT_S:g}", port=state.port),
            detail=output.strip(),
            hint=_recover_hint(host, state.port, state.workspace),
            code="unhealthy",
        )
    result.new_version = version or None
    return result


# ------------------------------------------------------------- the remote helper


def append_log(path: Path, text: str) -> None:
    """Append one timestamped line; a broken log must never break the restart."""
    line = datetime.now(UTC).isoformat(timespec="seconds").replace("+00:00", "Z")
    try:
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        with path.open("a", encoding="utf-8") as handle:
            handle.write(f"{line} {text}\n")
    except OSError:
        pass


def wait_pid_gone(
    pid: int,
    *,
    timeout: float = HELPER_WAIT_S,
    grace: float = HELPER_GRACE_S,
    alive: Callable[[int], bool] = _alive,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
    terminate: Callable[[], None] | None = None,
) -> bool:
    """Wait for ``pid`` to disappear; never SIGKILL, one identity-checked SIGTERM.

    The endpoint asks its process to stop right after the 202 is flushed, so the
    normal case is "gone in a second". The SIGTERM after ``grace`` is only the
    safety net for a daemon that was started outside ``nini serve --detach``
    (no ``service.json.pid`` match, hence no self-stop).
    """
    deadline = clock() + timeout
    grace_at = clock() + grace
    asked = False
    terminate = terminate or (lambda: terminate_if_service(pid))
    while clock() < deadline:
        if not alive(pid):
            return True
        if not asked and clock() >= grace_at:
            asked = True
            terminate()
        sleep(0.2)
    return not alive(pid)


def terminate_if_service(
    pid: int,
    *,
    ps_reader: Callable[[int], str | None] | None = None,
    kill: Callable[[int, int], None] = os.kill,
) -> bool:
    """SIGTERM ``pid`` only when ``ps`` still shows ``nini_service`` behind it."""
    reader = ps_reader or _ps
    command = reader(pid)
    if not command or not is_service_command(command):
        return False
    try:
        kill(pid, signal.SIGTERM)
    except OSError:
        return False
    return True


def _mark_failure(home: Path, message: str) -> None:
    record = dict(serve_cmd.read_service_state(home))
    record.pop("restart_requested_at", None)
    record["last_restart_error"] = message
    serve_cmd.write_service_state(home, record)
    _release_restart_lock(home)


def _mark_success(home: Path) -> None:
    record = dict(serve_cmd.read_service_state(home))
    record.pop("restart_requested_at", None)
    record.pop("last_restart_error", None)
    serve_cmd.write_service_state(home, record)
    _release_restart_lock(home)


def _release_restart_lock(home: Path) -> None:
    try:
        (home / "service.restart.lock").unlink(missing_ok=True)
    except OSError:
        pass


def run_helper(
    old_pid: int | None,
    *,
    home: Path | None = None,
    wait: Callable[..., bool] = wait_pid_gone,
    spawn: Callable[..., tuple[int, str]] | None = None,
    claim: Callable[..., str | None] | None = None,
    sleep: Callable[[float], None] = time.sleep,
    attempts: int = HELPER_ATTEMPTS,
) -> int:
    """The detached half of a remote restart; returns the process exit code.

    1. wait for ``old_pid`` to disappear (60 s; no SIGKILL, one identity-checked
       SIGTERM after 3 s);
    2. wait for the port to be free;
    3. ``nini serve --detach`` with the recorded host/port/workspace and NINI_HOME;
    4. ``/api/info`` health check; retry the whole start once after 2 s;
    5. log every step to ``logs/restart.log``; on the final failure store
       ``last_restart_error`` in ``service.json`` and stop. Never retry forever.
    """
    from nini_cli.projects import host_home

    home_path = Path(home) if home is not None else host_home()
    log_path = home_path / RESTART_LOG
    starter = spawn or _spawn_serve
    health = claim or wait_healthy
    append_log(log_path, f"helper start old_pid={old_pid}")

    state = resolve_state(home_path, pid=old_pid)
    if old_pid is not None and not wait(old_pid):
        append_log(log_path, f"old pid {old_pid} did not exit")
        _mark_failure(home_path, "old pid did not exit")
        return 1
    append_log(log_path, f"old pid gone; port {state.port} workspace {state.workspace}")

    if serve_cmd.port_in_use(state.host, state.port) and not wait_port_free(
        state.host, state.port, timeout=HELPER_PORT_WAIT_S
    ):
        append_log(log_path, f"port {state.port} still in use")
        _mark_failure(home_path, f"port {state.port} still in use")
        return 1

    token = service_token(home_path)
    error = "not attempted"
    for attempt in range(1, max(attempts, 1) + 1):
        code, output = starter(
            home_path,
            state.host,
            state.port,
            state.workspace,
            timeout=HELPER_PORT_WAIT_S,
        )
        if code == 0:
            version = health(
                state.host,
                state.port,
                token=service_token(home_path) or token,
                timeout=HEALTH_TIMEOUT_S + 10.0,
            )
            if version is not None:
                new_pid = serve_cmd.live_pid(home_path)
                _mark_success(home_path)
                append_log(
                    log_path,
                    f"restart ok old_pid={old_pid} new_pid={new_pid} "
                    f"version={version or '?'} port={state.port}",
                )
                return 0
            error = "health check failed"
        else:
            error = f"nini serve --detach exited {code}"
        first = (output or "").strip().splitlines()[:3]
        append_log(log_path, f"attempt {attempt} failed: {error} {first}".rstrip())
        if attempt < max(attempts, 1):
            sleep(HELPER_RETRY_DELAY_S)
    append_log(log_path, f"restart failed: {error}")
    append_log(
        log_path,
        "recover: nini serve --detach --host "
        f"{state.host} --port {state.port} --workspace {state.workspace}",
    )
    _mark_failure(home_path, error)
    return 1


# ---------------------------------------------------------------- the subcommand


def restart(
    port: Annotated[
        int | None,
        typer.Option("--port", help="TCP port to start on (default: the recorded one)."),
    ] = None,
    workspace: Annotated[
        str | None,
        typer.Option("--workspace", help="Root for files and PTYs (default: the recorded one)."),
    ] = None,
    timeout: Annotated[
        float,
        typer.Option(
            "--timeout",
            help="Seconds SIGTERM gets before SIGKILL (default: 10).",
        ),
    ] = DEFAULT_TIMEOUT_S,
    json_output: Annotated[
        bool,
        typer.Option("--json", help="Print one JSON object instead of prose."),
    ] = False,
    helper: Annotated[
        bool,
        typer.Option(
            "--helper",
            hidden=True,
            help="Internal: finish a remote restart (spawned by the service).",
        ),
    ] = False,
    wait_for_pid: Annotated[
        int | None,
        typer.Option(
            "--wait-for-pid",
            hidden=True,
            help="Internal: pid the helper waits for before starting the new daemon.",
        ),
    ] = None,
) -> None:
    """Stop the daemon and start it again with the same parameters."""
    if helper:
        raise typer.Exit(run_helper(wait_for_pid))

    try:
        result = restart_service(port=port, workspace=workspace, timeout=timeout)
    except RestartError as exc:
        if json_output:
            typer.echo(
                json.dumps(
                    {"ok": False, "error": exc.code, "message": str(exc), "hint": exc.hint},
                    ensure_ascii=False,
                )
            )
        else:
            ui.error(str(exc))
            for line in (exc.detail or "").splitlines()[-8:]:
                ui.line(f"  {line}", style="dim")
            if exc.hint:
                ui.hint(exc.hint)
        raise typer.Exit(exc.exit_code) from exc

    if json_output:
        typer.echo(json.dumps(result.as_dict(), ensure_ascii=False))
        return

    ui.ok(
        t(
            "cli.restart.ok",
            pid=result.pid if result.pid is not None else "?",
            url=result.url,
            old=result.old_version or t("cli.restart.versionUnknown"),
            new=result.new_version or t("cli.restart.versionUnknown"),
        )
    )


__all__ = [
    "DEFAULT_TIMEOUT_S",
    "RestartError",
    "RestartResult",
    "ServiceState",
    "append_log",
    "is_service_command",
    "parse_ps_command",
    "resolve_state",
    "restart",
    "restart_service",
    "run_helper",
    "stop_pid",
    "terminate_if_service",
    "wait_healthy",
    "wait_pid_gone",
    "wait_port_free",
]
