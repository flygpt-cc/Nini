"""Lifecycle for the compiled Swift helper (``nini-cu``).

The helper binary lives in ``~/.nini/computer-use/bin/nini-cu``. It is built
once from ``native/main.swift`` with ``swiftc`` (Xcode is a hard prerequisite on
macOS) and rebuilt automatically when the source is newer than the binary.

Everything user-facing goes through :meth:`HelperClient.call`, which returns the
parsed JSON object or raises a typed :class:`~.errors.CuError`. The helper is a
trusted local binary, but its output is still parsed defensively: a crash or a
stray ``print`` must not desynchronise the MCP stream.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import threading
import time
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any

from . import paths
from .errors import (
    ACCESSIBILITY_DEEPLINK,
    SCREEN_RECORDING_DEEPLINK,
    BadArguments,
    CuError,
    HelperFailed,
    HelperUnavailable,
    PermissionDenied,
)

DEFAULT_TIMEOUT = 30.0
BUILD_TIMEOUT = 240.0
_SWIFT_FLAGS = ("-O",)


class HelperClient:
    """Build, locate and invoke ``nini-cu``."""

    def __init__(
        self,
        *,
        environ: Mapping[str, str] | None = None,
        timeout: float = DEFAULT_TIMEOUT,
        build_timeout: float = BUILD_TIMEOUT,
    ) -> None:
        self._explicit_env = environ is not None
        self.environ = paths.environ_of(environ)
        self.timeout = float(timeout)
        self.build_timeout = float(build_timeout)
        self._lock = threading.Lock()
        self._ensured: Path | None = None
        self.build_count = 0

    def live_env(self) -> dict[str, str]:
        """Current child environment (live ``os.environ`` + explicit overrides)."""
        env = {} if self._explicit_env else dict(os.environ)
        env.update(self.environ)
        return env

    # -- discovery ---------------------------------------------------------
    @property
    def binary(self) -> Path:
        return paths.helper_path(self.environ)

    @property
    def is_mock(self) -> bool:
        """An explicit ``NINI_CU_HELPER`` bypasses the Swift build entirely."""
        return bool(self.environ.get(paths.HELPER_ENV))

    def ensure(self) -> Path:
        """Return a usable helper path, compiling it if needed."""
        target = self.binary
        with self._lock:
            if (
                self._ensured is not None
                and self._ensured == target
                and self._usable(target)
                and not self._stale(target)
            ):
                return target
            if self.is_mock:
                if not self._usable(target):
                    raise HelperUnavailable(
                        f"NINI_CU_HELPER points at {target}, which is missing or not executable",
                        hint="unset NINI_CU_HELPER to let the server compile the bundled helper",
                    )
                self._ensured = target
                return target
            if self._usable(target) and not self._stale(target):
                self._ensured = target
                return target
            self._build(target)
            self._ensured = target
            return target

    @staticmethod
    def _usable(path: Path) -> bool:
        return path.is_file() and os.access(path, os.X_OK)

    def _stale(self, binary: Path) -> bool:
        try:
            source = paths.swift_source(self.environ)
            if not source.is_file():
                return False
            return source.stat().st_mtime > binary.stat().st_mtime
        except OSError:  # pragma: no cover - race with a concurrent build
            return False

    def _swiftc(self) -> str:
        configured = self.environ.get(paths.SWIFTC_ENV)
        if configured:
            return configured
        found = shutil.which("swiftc", path=self.environ.get("PATH"))
        if not found:
            raise HelperUnavailable(
                "swiftc not found: building nini-cu needs the Xcode Command Line Tools",
                hint="run `xcode-select --install`, then call again",
            )
        return found

    def _build(self, target: Path) -> None:
        source = paths.swift_source(self.environ)
        if not source.is_file():
            raise HelperUnavailable(
                f"helper source not found: {source}",
                hint="reinstall nini-computer-use (native/main.swift is missing)",
            )
        compiler = self._swiftc()
        if not self._compiler_usable(compiler):
            raise HelperUnavailable(
                f"swiftc is not runnable: {compiler}",
                hint="run `xcode-select --install`",
            )
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_name(target.name + ".tmp")
        started = time.monotonic()
        try:
            proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
                [compiler, *_SWIFT_FLAGS, str(source), "-o", str(tmp)],
                capture_output=True,
                text=True,
                timeout=self.build_timeout,
                env=self.environ,
            )
        except subprocess.TimeoutExpired as exc:
            tmp.unlink(missing_ok=True)
            raise HelperUnavailable(
                f"swiftc timed out after {self.build_timeout:.0f}s", code=None
            ) from exc
        except OSError as exc:
            raise HelperUnavailable(f"could not run swiftc: {exc}") from exc
        if proc.returncode != 0 or not tmp.is_file():
            tmp.unlink(missing_ok=True)
            tail = (proc.stderr or proc.stdout or "").strip().splitlines()[-6:]
            raise HelperUnavailable(
                "swiftc failed to build the helper",
                data={"returncode": proc.returncode, "stderr": "\n".join(tail)},
            )
        os.chmod(tmp, 0o755)
        os.replace(tmp, target)
        self.build_count += 1
        elapsed = time.monotonic() - started
        print(
            f"nini-computer-use: built {target} in {elapsed:.1f}s",
            file=sys.stderr,
        )

    def _compiler_usable(self, compiler: str) -> bool:
        if os.path.sep in compiler:
            return os.access(compiler, os.X_OK)
        return True

    # -- invocation --------------------------------------------------------
    def call(
        self,
        command: str,
        *args: str | int | float,
        timeout: float | None = None,
        env: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        binary = self.ensure()
        argv = [str(binary), command, *(str(item) for item in args)]
        # Inherit the *live* environment so late changes (NINI_* exported by a
        # host, FAKE_HELPER_* in tests) reach the child; explicit overrides win.
        child_env = self.live_env()
        if env:
            child_env.update({str(key): str(value) for key, value in env.items()})
        try:
            proc = subprocess.run(  # noqa: S603 - fixed argv, no shell
                argv,
                capture_output=True,
                text=True,
                timeout=self.timeout if timeout is None else float(timeout),
                env=child_env,
            )
        except FileNotFoundError as exc:
            raise HelperUnavailable(f"helper disappeared: {binary}") from exc
        except subprocess.TimeoutExpired as exc:
            raise HelperFailed(
                f"{command} timed out after {self.timeout:.0f}s", code="helper_timeout"
            ) from exc
        except OSError as exc:
            raise HelperUnavailable(f"could not run {binary}: {exc}") from exc

        payload = parse_payload(proc.stdout)
        if payload is None:
            stderr = (proc.stderr or "").strip().splitlines()[-4:]
            raise HelperFailed(
                f"{command} produced no JSON (exit {proc.returncode})",
                data={"returncode": proc.returncode, "stderr": "\n".join(stderr)},
            )
        if payload.get("ok") is False:
            raise translate_error(payload, exit_code=proc.returncode)
        if proc.returncode != 0:
            raise HelperFailed(
                f"{command} exited {proc.returncode} after reporting success",
                data={"returncode": proc.returncode},
            )
        return payload


def parse_payload(stdout: str | None) -> dict[str, Any] | None:
    """Return the last JSON object printed on stdout (helper diagnostics may precede)."""
    if not stdout:
        return None
    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if not line or line[0] != "{":
            continue
        try:
            payload = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(payload, dict):
            return payload
    return None


def translate_error(payload: Mapping[str, Any], *, exit_code: int | None = None) -> CuError:
    """Map the helper's ``{"ok": false, "error": {...}}`` to a typed error."""
    raw = payload.get("error")
    error = dict(raw) if isinstance(raw, Mapping) else {}
    code = str(error.get("code") or "helper_failed")
    message = str(error.get("message") or "helper reported an error")
    if code == "permission_denied":
        return PermissionDenied(
            message,
            data={"exit_code": exit_code} if exit_code is not None else None,
            deeplinks=[ACCESSIBILITY_DEEPLINK, SCREEN_RECORDING_DEEPLINK],
            hint="grant the permission in System Settings, then restart the MCP host",
        )
    if code == "bad_arguments":
        return BadArguments(message)
    return HelperFailed(message, code=code, data={"exit_code": exit_code})


def run_sequence(
    helper: HelperClient, calls: Sequence[tuple[str, Sequence[str | int | float]]]
) -> None:
    """Small helper used by ``--smoke``; kept here so tests can exercise it."""
    for command, args in calls:
        helper.call(command, *args)


__all__ = ["BUILD_TIMEOUT", "DEFAULT_TIMEOUT", "HelperClient", "parse_payload", "translate_error"]
