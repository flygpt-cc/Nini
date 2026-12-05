"""Path layout for the computer-use MCP server.

Everything lives under ``<nini home>/computer-use`` (``~/.nini`` by default):

    bin/nini-cu     compiled Swift helper
    last.png        most recent screenshot (local only, never uploaded)
    audit.jsonl     append-only audit log (0600)

``NINI_HOME`` mirrors the rest of the monorepo (tests point it at a tmp dir), and
``NINI_CU_DIR`` overrides the state directory alone.
"""

from __future__ import annotations

import os
from collections.abc import Mapping
from pathlib import Path

APP_DIR = Path(__file__).resolve().parent
# Source checkout (editable install) keeps the Swift file next to the package;
# a wheel install embeds it inside the package. Prefer the checkout so a dirty
# working tree keeps beating the wheel copy, then fall back to the packaged one.
NATIVE_DIR = APP_DIR / "native"
REPO_NATIVE_DIR = APP_DIR.parent / "native"


def _default_swift_source() -> Path:
    repo_source = REPO_NATIVE_DIR / "main.swift"
    if repo_source.is_file():
        return repo_source
    return NATIVE_DIR / "main.swift"


DEFAULT_SWIFT_SOURCE = _default_swift_source()

STATE_ENV = "NINI_CU_DIR"
HELPER_ENV = "NINI_CU_HELPER"
SWIFT_SRC_ENV = "NINI_CU_SWIFT_SRC"
SWIFTC_ENV = "NINI_CU_SWIFTC"


def environ_of(environ: Mapping[str, str] | None = None) -> dict[str, str]:
    return dict(os.environ if environ is None else environ)


def nini_home(environ: Mapping[str, str] | None = None) -> Path:
    env = environ_of(environ)
    raw = env.get("NINI_HOME") or "~/.nini"
    return Path(raw).expanduser()


def state_dir(environ: Mapping[str, str] | None = None) -> Path:
    env = environ_of(environ)
    override = env.get(STATE_ENV)
    if override:
        return Path(override).expanduser()
    return nini_home(env) / "computer-use"


def bin_dir(environ: Mapping[str, str] | None = None) -> Path:
    return state_dir(environ) / "bin"


def helper_path(environ: Mapping[str, str] | None = None) -> Path:
    env = environ_of(environ)
    override = env.get(HELPER_ENV)
    if override:
        return Path(override).expanduser()
    return bin_dir(env) / "nini-cu"


def last_screenshot_path(environ: Mapping[str, str] | None = None) -> Path:
    return state_dir(environ) / "last.png"


def audit_path(environ: Mapping[str, str] | None = None) -> Path:
    return state_dir(environ) / "audit.jsonl"


def swift_source(environ: Mapping[str, str] | None = None) -> Path:
    env = environ_of(environ)
    override = env.get(SWIFT_SRC_ENV)
    return Path(override).expanduser() if override else DEFAULT_SWIFT_SOURCE


def ensure_private_dir(path: Path) -> Path:
    """Create ``path`` with mode 0700 (audit data must not be world-readable)."""
    path.mkdir(parents=True, exist_ok=True)
    try:
        path.chmod(0o700)
    except OSError:  # pragma: no cover - exotic filesystems
        pass
    return path


__all__ = [
    "APP_DIR",
    "DEFAULT_SWIFT_SOURCE",
    "HELPER_ENV",
    "STATE_ENV",
    "SWIFTC_ENV",
    "SWIFT_SRC_ENV",
    "audit_path",
    "bin_dir",
    "ensure_private_dir",
    "environ_of",
    "helper_path",
    "last_screenshot_path",
    "nini_home",
    "state_dir",
    "swift_source",
]
