"""Test fixtures: isolated ``NINI_HOME`` and a deterministic helper.

Nothing here may touch the real ``~/.nini`` or the user's screen. Every test gets
a temporary home plus a wrapper script that runs ``tests/fake_helper.py`` with
the *current* interpreter, so the helper seam (argv + JSON + exit codes) is
exercised for real, just without TCC.
"""

from __future__ import annotations

import json
import stat
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest

APP_DIR = Path(__file__).resolve().parents[1]
if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))

FAKE_HELPER = Path(__file__).resolve().parent / "fake_helper.py"


class FakeHelperFixture:
    """Wrapper around the fake helper binary plus its call log."""

    def __init__(self, home: Path, calls: Path) -> None:
        self.home = home
        self.calls = calls
        self.path = home / "bin" / "nini-cu"

    def setup(self) -> str:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.path.write_text(
            f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_HELPER}" "$@"\n', encoding="utf-8"
        )
        self.path.chmod(0o755)
        return str(self.path)

    def invocations(self) -> list[dict[str, Any]]:
        if not self.calls.exists():
            return []
        rows: list[dict[str, Any]] = []
        for line in self.calls.read_text(encoding="utf-8").splitlines():
            if line.strip():
                rows.append(json.loads(line))
        return rows

    def commands(self) -> list[str]:
        return [row["argv"][0] for row in self.invocations()]

    def argv_for(self, command: str) -> list[str]:
        for row in self.invocations():
            if row["argv"] and row["argv"][0] == command:
                return row["argv"]
        raise AssertionError(f"{command} was never invoked; saw {self.commands()}")


@pytest.fixture
def nini_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / ".nini"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    monkeypatch.delenv("NINI_CU_DIR", raising=False)
    monkeypatch.delenv("NINI_CU_SKIP_PERMISSION_PRECHECK", raising=False)
    monkeypatch.delenv("NINI_CU_ALLOW_PROTECTED_APPS", raising=False)
    monkeypatch.delenv("FAKE_HELPER_PERMISSIONS", raising=False)
    monkeypatch.delenv("FAKE_HELPER_FRONT_APP", raising=False)
    return home


@pytest.fixture
def fake_helper(nini_home: Path, monkeypatch: pytest.MonkeyPatch) -> Iterator[FakeHelperFixture]:
    calls = nini_home / "calls.jsonl"
    fixture = FakeHelperFixture(nini_home, calls)
    monkeypatch.setenv("NINI_CU_HELPER", fixture.setup())
    monkeypatch.setenv("FAKE_HELPER_CALLS", str(calls))
    yield fixture


@pytest.fixture
def service_factory(nini_home: Path, fake_helper: FakeHelperFixture):
    """Build a ``ComputerUseService`` bound to the fake helper."""

    def build(**kwargs: Any):
        from nini_computer_use.audit import AuditLog
        from nini_computer_use.helper import HelperClient
        from nini_computer_use.paths import audit_path
        from nini_computer_use.tools import ComputerUseService

        helper = kwargs.pop("helper", None) or HelperClient()
        audit = kwargs.pop("audit", None) or AuditLog(audit_path())
        return ComputerUseService(helper=helper, audit=audit, **kwargs)

    return build


@pytest.fixture
def service(service_factory):
    return service_factory()


def assert_private_file(path: Path) -> None:
    mode = stat.S_IMODE(path.stat().st_mode)
    assert mode == 0o600, f"{path} must be 0600, got {oct(mode)}"


def png_size(data: bytes) -> tuple[int, int]:
    """Read width/height straight from the PNG IHDR chunk."""
    assert data[:8] == b"\x89PNG\r\n\x1a\n", "not a PNG"
    width, height = int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big")
    return width, height
