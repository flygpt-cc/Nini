"""``POST /api/service/restart`` — restart the daemon from any paired client.

The restart cannot happen *inside* the request: the daemon has to stop, so the
connection dies and the caller would never see the answer. The route therefore:

1. takes a short-lived lock (``<home>/service.restart.lock`` plus
   ``service.json.restart_requested_at``) and answers **409** ``restart_in_progress``
   to a second request inside the window — one restart per window, never two
   helpers racing each other;
2. records the parameters a fresh daemon needs (host / port / workspace / argv)
   in ``<home>/service.json``, so a daemon started outside ``nini serve --detach``
   is still restartable;
3. spawns a *detached* helper (``nini restart --helper --wait-for-pid <pid>``,
   ``start_new_session=True``, ``close_fds=True``) that waits for this pid to
   disappear and then runs ``nini serve --detach`` again;
4. answers **202** immediately, then asks this process to stop gracefully once
   the response is on the wire.

Everything the helper learns is written to ``logs/restart.log``; a failure is
also stored as ``last_restart_error`` in ``service.json`` so ``GET /api/info``
(and `nini status`) can say "the last restart failed" instead of repeating it.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import signal
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from nini_service import __version__
from nini_service.errors import ApiError

log = logging.getLogger("nini_service.restart")

router = APIRouter(prefix="/api")

#: Advertised in ``GET /api/info.capabilities``.
RESTART_CAPABILITY = "service.restart"
#: A restart mark older than this is stale (a helper that died mid-way must not
#: block the machine forever). The helper itself gives up after 60 s.
WINDOW_S = 120.0
#: How long this process waits before stopping itself, so the 202 is flushed.
SELF_STOP_DELAY_S = 0.4
LOCK_NAME = "service.restart.lock"
STATE_NAME = "service.json"
LOG_NAME = os.path.join("logs", "restart.log")

#: Seams for tests.
_popen: Callable[..., Any] = subprocess.Popen


def _stop() -> None:
    """Graceful SIGTERM to this process (uvicorn shuts down on it)."""
    os.kill(os.getpid(), signal.SIGTERM)


class RestartIn(BaseModel):
    """Body is optional; ``wait`` is accepted for forward compatibility."""

    wait: bool = False


# ------------------------------------------------------------------ the state


def state_path(home: Path) -> Path:
    return Path(home) / STATE_NAME


def read_state(home: Path) -> dict[str, Any]:
    try:
        payload = json.loads(state_path(home).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}
    return payload if isinstance(payload, dict) else {}


def write_state(home: Path, payload: dict[str, Any]) -> None:
    """Atomic 0600 write; a failure here must not break the request."""
    path = state_path(home)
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
        log.warning("cannot write %s", path, exc_info=True)


def restart_info(home: Path) -> dict[str, Any] | None:
    """The block ``/api/info.restart`` carries; ``None`` when all is quiet."""
    record = read_state(home)
    requested_at = record.get("restart_requested_at")
    last_error = record.get("last_restart_error")
    if not requested_at and not last_error:
        return None
    return {"requested_at": requested_at, "last_error": last_error}


def _stamp(payload: dict[str, Any]) -> dict[str, Any]:
    payload = dict(payload)
    payload.pop("restart_requested_at", None)
    payload.pop("last_restart_error", None)
    return payload


def _fresh(moment: Any) -> bool:
    """Is ``moment`` (epoch seconds) inside the in-progress window?"""
    try:
        return (time.time() - float(moment)) < WINDOW_S
    except (TypeError, ValueError):
        return False


# --------------------------------------------------------------- the lock


def lock_path(home: Path) -> Path:
    return Path(home) / LOCK_NAME


def acquire_lock(home: Path) -> bool:
    """Exclusive ``service.restart.lock``; a stale lock (older than the window) is dropped."""
    path = lock_path(home)
    try:
        if path.exists():
            age = time.time() - path.stat().st_mtime
            if age < WINDOW_S:
                return False
            path.unlink(missing_ok=True)
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return False
    except OSError:
        return False
    os.close(descriptor)
    return True


def release_lock(home: Path) -> None:
    try:
        lock_path(home).unlink(missing_ok=True)
    except OSError:
        pass


# ------------------------------------------------------------------ the route


def _helper_argv(pid: int) -> list[str]:
    return [
        sys.executable,
        "-m",
        "nini_cli",
        "restart",
        "--helper",
        "--wait-for-pid",
        str(pid),
    ]


def _prepare_record(settings: Any) -> dict[str, Any]:
    """Merge the live parameters into ``service.json`` (never clobber a record)."""
    record = read_state(settings.home)
    record.setdefault("host", settings.host)
    record.setdefault("port", settings.port)
    record.setdefault("workspace", str(settings.workspace))
    if not isinstance(record.get("argv"), list):
        record["argv"] = [
            "-m",
            "nini_service",
            "--host",
            str(settings.host),
            "--port",
            str(settings.port),
            "--workspace",
            str(settings.workspace),
        ]
    record["pid"] = os.getpid()
    record["version"] = __version__
    return record


@router.post("/service/restart", status_code=202)
async def request_restart(request: Request, body: RestartIn | None = None) -> JSONResponse:
    """Stop this daemon after answering, and let a detached helper start it again."""
    settings = request.app.state.settings
    wait = bool(body.wait) if body is not None else False
    return JSONResponse(status_code=202, content=schedule_restart(settings, wait=wait))


def schedule_restart(settings: Any, *, wait: bool = False) -> dict[str, Any]:
    """The reusable half of the restart contract (used by ``agents.manage`` too).

    Takes the short-lived lock, records what a fresh daemon needs in
    ``service.json``, spawns the detached helper and schedules this process's
    graceful stop (``SELF_STOP_DELAY_S`` later, so the caller's response is
    flushed first). Returns the 202 body; raises :class:`ApiError` 409
    ``restart_in_progress`` (one restart per window) or 500
    ``restart_helper_failed``.

    Must be called from a coroutine (it uses the running loop for the delayed
    stop) and never awaits the restart itself.
    """
    home = Path(settings.home)
    record = read_state(home)

    if record.get("restart_requested_at") and _fresh(record.get("restart_requested_at")):
        raise ApiError(
            409,
            "restart_in_progress",
            "a restart was already requested; wait for it to finish",
        )
    if not acquire_lock(home):
        raise ApiError(
            409,
            "restart_in_progress",
            "a restart was already requested; wait for it to finish",
        )

    pid = os.getpid()
    record = _prepare_record(settings)
    record["restart_requested_at"] = time.time()
    record.pop("last_restart_error", None)
    write_state(home, record)

    helper_argv = _helper_argv(pid)
    env = os.environ.copy()
    env["NINI_HOME"] = str(home)
    env.pop("NINI_SERVICE_URL", None)
    try:
        _popen(
            helper_argv,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
            cwd=str(settings.workspace),
            env=env,
        )
    except OSError as exc:  # pragma: no cover - spawn of the interpreter itself
        release_lock(home)
        record = _stamp(record)
        record["last_restart_error"] = f"cannot spawn the restart helper: {exc}"
        write_state(home, record)
        raise ApiError(500, "restart_helper_failed", f"cannot spawn the helper: {exc}") from exc

    # The response has to reach the client before this process goes away; the
    # helper waits for our pid to disappear, so the order is: 202 → stop → start.
    asyncio.get_running_loop().call_later(SELF_STOP_DELAY_S, _stop_soon)
    return {"restarting": True, "pid": pid, "version": __version__, "wait": wait}


def _stop_soon() -> None:
    """Module seam: tests replace it to keep the pytest process alive."""
    _stop()


__all__ = [
    "RESTART_CAPABILITY",
    "RestartIn",
    "acquire_lock",
    "read_state",
    "release_lock",
    "request_restart",
    "restart_info",
    "router",
    "schedule_restart",
    "write_state",
]
