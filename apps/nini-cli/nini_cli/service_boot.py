"""Start the local daemon on demand, so ``nini ls`` works from a cold boot.

Opening a terminal and typing ``nini ls`` used to require a separate
``nini serve`` first. This module makes the commands that need the service
behave like the desktop shell: probe it, and when nothing is listening start
``nini serve --detach`` and wait for it.

Rules:

* healthy and the token is accepted → reuse it and stay silent;
* the port answers but the token is rejected → loud error, **never** start a
  second daemon next to someone else's (that is the ``auth-mismatch`` case the
  desktop reports);
* nothing listening → start once, wait up to :data:`START_TIMEOUT_S`, print one
  line to stderr;
* auto-start switched off (``auto_start = false`` / ``--no-auto-start`` /
  ``NINI_NO_AUTO_START=1``) → touch nothing; the command reports its own
  connection error so the exit codes stay unchanged.

Concurrency: every starter takes an exclusive ``flock`` on
``$NINI_HOME/service.lock`` and re-probes after getting it, so three commands
racing on a cold boot produce exactly one daemon.

The process we spawn is `nini serve --detach`, i.e. exactly the manual path
(arguments, pid file, log file, workspace semantics). Auto-start never signals
a daemon it did not start.
"""

from __future__ import annotations

import contextlib
import os
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

import httpx
import typer
from nini_client import NiniClient

from nini_cli import projects as project_model
from nini_cli import ui
from nini_cli.cli_util import service_token
from nini_cli.config import Config, ConfigError, load_config
from nini_cli.i18n import t

try:  # pragma: no cover - the CLI targets macOS/Linux
    import fcntl
except ImportError:  # pragma: no cover - Windows has no flock
    fcntl = None  # type: ignore[assignment]

#: How long a fresh daemon gets to answer ``/health`` + ``/api/info``.
START_TIMEOUT_S = 15.0
#: Probe budget per request: a cold port fails instantly, a hung one cannot
#: stall the CLI for long.
PROBE_TIMEOUT_S = 1.0
#: How long a second command waits for the first one to finish starting.
LOCK_WAIT_S = START_TIMEOUT_S + 5.0

#: Service URLs we are willing to start ourselves (loopback only).
_LOCAL_HOSTS = frozenset({"127.0.0.1", "localhost"})

DisableEnv = "NINI_NO_AUTO_START"
_FALSE_VALUES = {"", "0", "false", "no", "off"}


class ServiceBootError(RuntimeError):
    """A readable failure; ``hints`` is the troubleshooting block for stderr."""

    exit_code = 1

    def __init__(self, message: str, *, hints: list[str] | None = None) -> None:
        super().__init__(message)
        self.hints: list[str] = list(hints or [])


class ServiceNotRunning(ServiceBootError):
    """Auto-start is off (or impossible) and nothing is listening."""


class TokenMismatch(ServiceBootError):
    """Something listens on the port but rejects our token; do not start."""


class ForeignService(ServiceBootError):
    """The port is taken by a process that is not nini-service."""


class StartFailed(ServiceBootError):
    """``nini serve --detach`` ran but the daemon never became healthy."""


@dataclass(frozen=True, slots=True)
class Probe:
    """What ``probe_service`` found: ``healthy`` / ``token_mismatch`` / ``foreign`` / ``down``."""

    state: str
    detail: str = ""


@dataclass(frozen=True, slots=True)
class _Target:
    host: str
    port: int
    url: str
    #: Root the daemon scopes its file API / PTYs to. ``None`` keeps the legacy
    #: "launch cwd" behaviour of an explicitly configured URL.
    workspace: Path | None = None


@dataclass(slots=True)
class _Started:
    started: bool
    pid: int | None = None
    output: str = field(default="")


# ------------------------------------------------------------------ public API


def ensure_service(
    reason: str = "",
    *,
    allow_start: bool = True,
    config: Config | None = None,
) -> NiniClient:
    """Return a client for the running host, starting it once when needed.

    ``allow_start=False`` skips every probe and start (that is the
    ``--no-auto-start`` / ``NINI_NO_AUTO_START`` path); the returned client is
    unopened, so dropping it leaks nothing.

    The default is the single-host model (``docs/IDENTITY.md``): one endpoint and
    one token per machine, the cwd only deciding the project *context* that is
    remembered in :func:`last_target` for the TUI. ``NINI_PROJECTS=1`` restores
    the retired per-project daemon path (``docs/PROJECTS.md``).

    Raises :class:`ServiceBootError` subclasses for the three failure modes the
    caller must show the user (token mismatch, foreign port, failed start).
    """
    cfg = config or _config()
    global _LAST_TARGET
    _LAST_TARGET = None

    if project_model.project_mode(cfg):
        return _ensure_project_service(cfg, reason, allow_start=allow_start)

    # Single host: the endpoint is the same from every directory; the cwd only
    # contributes the project label/root. Remember that context so the TUI can
    # show `project · path` even though it talks to the shared host.
    try:
        _LAST_TARGET = project_model.host_target(cfg)
    except project_model.ProjectError as exc:
        raise ServiceBootError(str(exc)) from exc

    base = cfg.service_url
    token = _LAST_TARGET.token if _LAST_TARGET is not None else None

    if not allow_start:
        return _client(base, token=token or "")

    probe = probe_service(base, token=token)
    if probe.state == "healthy":
        return _client(base, token=token)
    if probe.state == "token_mismatch":
        raise TokenMismatch(
            t(
                "cli.service.needsToken",
                who=_who(reason),
                origin=_origin(base),
                detail=probe.detail,
            ),
            hints=_troubleshooting(base, _service_home()),
        )
    if probe.state == "foreign":
        raise ForeignService(
            t(
                "cli.service.needsPort",
                who=_who(reason),
                origin=_origin(base),
                detail=probe.detail,
            ),
            hints=_troubleshooting(base, _service_home()),
        )

    # The host starts with a stable --workspace, not the shell's cwd.
    workspace = None if cfg.service_url_explicit else project_model.host_workspace()
    target = _start_target(base, workspace=workspace)
    if target is None:
        raise ServiceNotRunning(
            t("cli.service.notLocal", who=_who(reason), base=base),
            hints=[t("cli.service.currentUrl", origin=cfg.describe_source())],
        )

    service_home = _service_home()
    with _service_lock(service_home, wait=LOCK_WAIT_S) as acquired:
        # Another command may have started it while we waited for the lock.
        probe = probe_service(base, token=token)
        if probe.state == "healthy":
            return _client(base, token=token)
        if probe.state == "token_mismatch":
            raise TokenMismatch(
                t(
                    "cli.service.needsToken",
                    who=_who(reason),
                    origin=_origin(base),
                    detail=probe.detail,
                ),
                hints=_troubleshooting(base, service_home),
            )
        if probe.state == "foreign":
            raise ForeignService(
                t(
                    "cli.service.needsPort",
                    who=_who(reason),
                    origin=_origin(base),
                    detail=probe.detail,
                ),
                hints=_troubleshooting(base, service_home),
            )
        if not acquired:
            raise StartFailed(
                t(
                    "cli.service.lockTimeout",
                    who=_who(reason),
                    path=service_home / "service.lock",
                ),
                hints=_troubleshooting(base, service_home),
            )

        started = _start_detached(target, service_home, reason)
        if not os.environ.get("NINI_TOKEN", "").strip():
            # A cold `serve` may have created the token file itself; the one it
            # wrote is authoritative for the daemon we just started.
            token = project_model.read_token(service_home) or token
        probe = _wait_ready(base, token=token)
        if probe.state == "token_mismatch":
            raise TokenMismatch(
                t(
                    "cli.service.tokenRejected",
                    path=service_home / "token",
                    detail=probe.detail,
                ),
                hints=_troubleshooting(base, service_home),
            )
        if probe.state != "healthy":
            if started.started:
                _terminate(started.pid)
            timeout_text = t(
                "cli.service.startTimeout", who=_who(reason), seconds=f"{START_TIMEOUT_S:g}"
            )
            raise StartFailed(
                timeout_text + (f"（{probe.detail}）" if probe.detail else ""),
                hints=_troubleshooting(base, service_home),
            )

        if started.started:
            _announce(started.pid, base)
        return _client(base, token=token)


def probe_service(
    service_url: str, *, timeout: float = PROBE_TIMEOUT_S, token: str | None = None
) -> Probe:
    """``/health`` (open) then ``/api/info`` (token) — the two facts we need.

    ``/health`` is intentionally unauthenticated (contract §5) so it tells us
    "something answers" even when the token is wrong; ``/api/info`` then proves
    the token. A timeout on ``/api/info`` while ``/health`` is green is treated
    as healthy: the service is there, the command will surface the detail.
    ``token`` defaults to the host-resolved token (``NINI_TOKEN`` > token files).
    """
    base = service_url.rstrip("/")
    try:
        health = httpx.get(f"{base}/health", timeout=timeout, trust_env=False)
    except httpx.HTTPError:
        return Probe("down")
    if health.status_code != 200:
        return Probe("foreign", f"/health → HTTP {health.status_code}")
    try:
        payload = health.json()
    except ValueError:
        payload = None
    name = payload.get("name") if isinstance(payload, dict) else None
    if not (name == "nini-service" or (name is None and isinstance(payload, dict))):
        return Probe("foreign", t("cli.service.foreign", name=name))

    resolved = token if token is not None else service_token(service_url)
    headers = {"Authorization": f"Bearer {resolved}"} if resolved else {}
    try:
        info = httpx.get(f"{base}/api/info", headers=headers, timeout=timeout, trust_env=False)
    except httpx.HTTPError:
        return Probe("healthy")
    if info.status_code in {401, 403}:
        return Probe("token_mismatch", f"/api/info → HTTP {info.status_code}")
    return Probe("healthy")


def auto_start_allowed(cfg: Config, *, no_auto_start: bool = False) -> bool:
    """``--no-auto-start`` > ``NINI_NO_AUTO_START`` > ``auto_start`` in config."""
    if no_auto_start:
        return False
    env = os.environ.get(DisableEnv)
    if env is not None and env.strip().lower() not in _FALSE_VALUES:
        return False
    return bool(cfg.auto_start)


def ensure_service_or_exit(
    reason: str,
    *,
    no_auto_start: bool = False,
    config: Config | None = None,
) -> project_model.ServiceTarget | None:
    """Command-facing wrapper: honour the switch and turn failures into exits.

    Returns the resolved :class:`~nini_cli.projects.ServiceTarget` (the shared
    host on the default path, the project's daemon under ``NINI_PROJECTS=1``) so
    the TUI can use the exact URL / project label that was resolved instead of
    re-deriving them. ``None`` only when the project a ``--project`` named does
    not exist / auto-start is off in project mode.
    """
    try:
        cfg = config or _config()
    except ServiceBootError as exc:
        _report(exc)
        raise typer.Exit(exc.exit_code) from exc

    if not auto_start_allowed(cfg, no_auto_start=no_auto_start):
        if not project_model.project_mode(cfg):
            # Single host: still show the cwd's project context in the TUI; the
            # command itself reports its own connection error.
            try:
                return project_model.host_target(cfg)
            except project_model.ProjectError as exc:
                ui.error(str(exc))
                raise typer.Exit(exc.exit_code) from exc
        return None
    try:
        ensure_service(reason, allow_start=True, config=cfg)
    except ServiceBootError as exc:
        _report(exc)
        raise typer.Exit(exc.exit_code) from exc
    return last_target()


def service_url_for(cfg: Config) -> str:
    """The URL a command should display (never starts anything).

    Single host: the configured endpoint, identical from every directory.
    Project mode: the project's daemon (read-only peek).
    """
    if not project_model.project_mode(cfg):
        return cfg.service_url
    try:
        target = project_model.peek_target(cfg)
    except project_model.ProjectError:
        return cfg.service_url
    return target.url if target is not None else cfg.service_url


def start_hint() -> str:
    """One-line "how do I start it" for commands that reported a dead service."""
    return t("cli.hint.startDetached", env=DisableEnv)


# ------------------------------------------------------------------- internals


def _config() -> Config:
    try:
        return load_config()
    except ConfigError as exc:
        raise ServiceBootError(f"config error: {exc}") from exc


_LAST_TARGET: project_model.ServiceTarget | None = None
_UNSET = object()


def last_target() -> project_model.ServiceTarget | None:
    """The target resolved by the last :func:`ensure_service` call (same process)."""
    return _LAST_TARGET


def _ensure_project_service(cfg: Config, reason: str, *, allow_start: bool) -> NiniClient:
    """Project mode: one daemon per working tree, resolved from the registry."""
    global _LAST_TARGET
    _LAST_TARGET = None
    try:
        if allow_start:
            target = project_model.ensure_project_service(cfg, reason=reason)
        else:
            target = project_model.peek_target(cfg)
            if target is None:
                root = project_model.resolve_current_root()
                target = project_model.ServiceTarget(
                    url=f"http://127.0.0.1:{project_model.DEFAULT_PORT}",
                    token=None,
                    root=str(root),
                )
    except project_model.ProjectError as exc:
        raise ServiceBootError(str(exc)) from exc

    _LAST_TARGET = target
    # Commands keep using the same Config for relay/mcp/import helpers; point it
    # at the daemon we resolved instead of the default 4096.
    cfg.service_url = target.url
    if target.started and target.state_dir is not None:
        _announce(_read_pid(target.state_dir), target.url)
    elif target.adopted:
        sys.stderr.write(t("cli.service.adopted", detail=target.note) + "\n")
        sys.stderr.flush()
    return _client(target.url, token=target.token or "")


def _client(base: str, token: str | None | object = _UNSET) -> NiniClient:
    """Unopened client (``NiniClient`` creates its HTTP pool lazily)."""
    resolved = service_token() if token is _UNSET else token
    return NiniClient(base, token=resolved)


def _who(reason: str) -> str:
    return f"{reason} " if reason else ""


def _origin(base: str) -> str:
    return base or "(default)"


def _service_home() -> Path:
    """The directory the daemon uses as ``NINI_HOME`` (one per host).

    ``~/.nini/workspaces/<active>`` on a workspace layout, the root ``~/.nini``
    on a pre-merge install, ``NINI_HOME`` when the shell pinned it. Same rule as
    ``nini status`` / ``nini token`` and the ``nini serve`` default.
    """
    return project_model.host_home()


def _start_target(service_url: str, *, workspace: Path | None = None) -> _Target | None:
    try:
        parts = urlsplit(service_url)
        port = parts.port
    except ValueError:
        return None
    if parts.scheme != "http":
        return None
    host = (parts.hostname or "").lower()
    if host not in _LOCAL_HOSTS:
        return None
    port = port or 80
    return _Target(host="127.0.0.1", port=port, url=f"http://127.0.0.1:{port}", workspace=workspace)


def _start_detached(target: _Target, home: Path, reason: str) -> _Started:
    """Run the documented manual path: ``nini serve --detach`` (it waits itself)."""
    workspace = target.workspace or Path.cwd()
    argv = [
        sys.executable,
        "-m",
        "nini_cli",
        "serve",
        "--detach",
        "--host",
        target.host,
        "--port",
        str(target.port),
        "--workspace",
        str(workspace),
    ]
    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    try:
        completed = subprocess.run(
            argv,
            capture_output=True,
            text=True,
            timeout=START_TIMEOUT_S + 20.0,
            env=env,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise StartFailed(
            t("cli.service.spawnFailed", who=_who(reason), detail=exc),
            hints=_troubleshooting(target.url, home),
        ) from exc
    output = "\n".join(part.strip() for part in (completed.stdout, completed.stderr) if part)
    if completed.returncode != 0:
        raise StartFailed(
            t("cli.service.exitCode", who=_who(reason), code=completed.returncode)
            + (f"：\n{output}" if output else ""),
            hints=_troubleshooting(target.url, home),
        )
    # `serve` exits 0 for "already running" too; then this caller did not start it.
    already = "already running" in output
    return _Started(started=not already, pid=_read_pid(home), output=output)


def _wait_ready(service_url: str, *, token: str | None = None) -> Probe:
    deadline = time.monotonic() + START_TIMEOUT_S
    probe = probe_service(service_url, token=token)
    while probe.state == "down" and time.monotonic() < deadline:
        time.sleep(0.2)
        probe = probe_service(service_url, token=token)
    return probe


def _announce(pid: int | None, service_url: str) -> None:
    """One line, stderr only, printed on a TTY *and* a pipe (CI troubleshooting)."""
    shown = pid if pid is not None else "?"
    sys.stderr.write(t("cli.service.started", pid=shown, url=service_url) + "\n")
    sys.stderr.flush()


def _report(exc: ServiceBootError) -> None:
    ui.error(str(exc))
    for line in exc.hints:
        sys.stderr.write(f"  {line}\n")
    sys.stderr.flush()


def _troubleshooting(service_url: str, home: Path) -> list[str]:
    port = _port_of(service_url)
    return [
        t("cli.hint.port", port=port),
        t("cli.hint.token"),
        t("cli.hint.log", path=home / "logs" / "service.log"),
    ]


def _port_of(service_url: str) -> str:
    try:
        return str(urlsplit(service_url).port or 4096)
    except ValueError:
        return "4096"


def _read_pid(home: Path) -> int | None:
    try:
        return int((home / "service.pid").read_text(encoding="utf-8").strip())
    except (OSError, ValueError):
        return None


def _terminate(pid: int | None) -> None:
    """Stop the daemon *we* spawned when it never became healthy."""
    if pid is None:
        return
    with contextlib.suppress(OSError, ProcessLookupError):
        os.kill(pid, 15)


@contextlib.contextmanager
def _service_lock(home: Path, *, wait: float):
    """Exclusive flock on ``<home>/service.lock``; yields ``False`` on timeout."""
    try:
        home.mkdir(parents=True, exist_ok=True, mode=0o700)
    except OSError:
        pass
    path = home / "service.lock"
    try:
        handle = path.open("a+")
    except OSError:
        yield True  # cannot lock; still better to try than to hang
        return
    acquired = _acquire(handle, wait)
    try:
        yield acquired
    finally:
        if acquired and fcntl is not None:
            with contextlib.suppress(OSError):
                fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
        handle.close()


def _acquire(handle, wait: float) -> bool:
    if fcntl is None:  # pragma: no cover - non-POSIX
        return True
    deadline = time.monotonic() + max(wait, 0.0)
    while True:
        try:
            fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError:
            if time.monotonic() >= deadline:
                return False
            time.sleep(0.05)


__all__ = [
    "DisableEnv",
    "ForeignService",
    "Probe",
    "START_TIMEOUT_S",
    "ServiceBootError",
    "ServiceNotRunning",
    "StartFailed",
    "TokenMismatch",
    "auto_start_allowed",
    "ensure_service",
    "ensure_service_or_exit",
    "last_target",
    "probe_service",
    "service_url_for",
    "start_hint",
]
