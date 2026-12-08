"""One durable note about the last automatic login attempt (cross-process).

ACP credentials live *inside* the agent process, so every fresh ``codebuddy
--acp`` starts logged out and each ``authenticate`` makes the provider send the
user a "本次登录请求来自 CodeBuddy CLI" notification. When several bridge runs
(or a burst of restarts) follow each other, that turns into the same login email
every few minutes.

``<state-dir>/auth-attempt.json`` is the memory that stops it: before starting a
login the bridge records ``{method, at, pid, url}``, and a bridge that finds a
record younger than :data:`DEFAULT_AUTH_COOLDOWN` (10 min) for the same
``--acp-auth`` method does **not** log in again — it reports ``auth_required``
with the previous attempt instead. A successful login clears the record, so the
cooldown never blocks a login the user actually finished.

Wall-clock, not ``time.monotonic``: the note is read by *another* process (and
possibly after a reboot).
"""

from __future__ import annotations

import contextlib
import json
import os
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

AUTH_ATTEMPT_FILE = "auth-attempt.json"
"""``<state-dir>/auth-attempt.json``: the last automatic ``authenticate``."""

DEFAULT_AUTH_COOLDOWN = 600.0
"""Seconds during which one ``--acp-auth`` method may be attempted only once."""


@dataclass(frozen=True)
class AuthAttempt:
    """The recorded attempt: enough to tell the user *when* it happened."""

    method: str
    epoch: float
    pid: int = 0
    url: str | None = None

    @property
    def at(self) -> str:
        """ISO-8601 UTC timestamp (what ``sessions``/logs quote back)."""
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(self.epoch))

    def age(self, now: float | None = None) -> float:
        return max(0.0, (time.time() if now is None else now) - self.epoch)


def auth_attempt_path(state_dir: str | Path) -> Path:
    return Path(state_dir).expanduser() / AUTH_ATTEMPT_FILE


def record_auth_attempt(
    state_dir: str | Path,
    method: str,
    *,
    now: float | None = None,
    url: str | None = None,
) -> AuthAttempt:
    """Persist "we are logging in with *method* right now" (atomic replace)."""
    attempt = AuthAttempt(
        method=method,
        epoch=time.time() if now is None else float(now),
        pid=os.getpid(),
        url=url,
    )
    path = auth_attempt_path(state_dir)
    payload = {
        "method": attempt.method,
        "at": attempt.at,
        "epoch": attempt.epoch,
        "pid": attempt.pid,
    }
    if attempt.url:
        payload["url"] = attempt.url
    target = path.with_suffix(".tmp")
    with contextlib.suppress(OSError):
        path.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(json.dumps(payload), encoding="utf-8")
        os.replace(target, path)
    return attempt


def read_auth_attempt(state_dir: str | Path) -> AuthAttempt | None:
    """The recorded attempt, or ``None`` when there is none (or it is corrupt)."""
    try:
        data = json.loads(auth_attempt_path(state_dir).read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(data, dict):
        return None
    method = data.get("method")
    if not isinstance(method, str) or not method:
        return None
    epoch: float | None = None
    raw_epoch = data.get("epoch")
    if isinstance(raw_epoch, (int, float)) and not isinstance(raw_epoch, bool):
        epoch = float(raw_epoch)
    elif isinstance(data.get("at"), str):
        with contextlib.suppress(ValueError):
            epoch = (
                datetime.strptime(str(data["at"]), "%Y-%m-%dT%H:%M:%SZ")
                .replace(tzinfo=UTC)
                .timestamp()
            )
    if epoch is None:
        return None
    try:
        pid = int(data.get("pid") or 0)
    except (TypeError, ValueError):
        pid = 0
    url = data.get("url")
    return AuthAttempt(
        method=method,
        epoch=epoch,
        pid=pid,
        url=url if isinstance(url, str) and url else None,
    )


def clear_auth_attempt(state_dir: str | Path, *, method: str | None = None) -> None:
    """Forget the attempt (a successful login makes the cooldown meaningless)."""
    path = auth_attempt_path(state_dir)
    if method is not None:
        attempt = read_auth_attempt(state_dir)
        if attempt is not None and attempt.method != method:
            return
    with contextlib.suppress(OSError):
        path.unlink()


def remember_auth_url(state_dir: str | Path, url: str, *, pid: int | None = None) -> None:
    """Attach the login URL the agent published to the recorded attempt.

    Keeps the original ``at`` (the cooldown is about *when we asked*), so a later
    bridge can hand the user the link instead of starting another login.
    """
    attempt = read_auth_attempt(state_dir)
    if attempt is None or attempt.url or not url:
        return
    if pid is not None and attempt.pid not in (0, pid):
        return
    record_auth_attempt(state_dir, attempt.method, now=attempt.epoch, url=url)


def cooldown_remaining(
    attempt: AuthAttempt | None, *, cooldown: float, now: float | None = None
) -> float:
    """Seconds still left in the cooldown for *attempt* (``0`` when it expires)."""
    if attempt is None or cooldown <= 0:
        return 0.0
    return max(0.0, float(cooldown) - attempt.age(now))


__all__ = [
    "AUTH_ATTEMPT_FILE",
    "DEFAULT_AUTH_COOLDOWN",
    "AuthAttempt",
    "auth_attempt_path",
    "clear_auth_attempt",
    "cooldown_remaining",
    "read_auth_attempt",
    "record_auth_attempt",
    "remember_auth_url",
]
