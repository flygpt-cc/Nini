"""Fixtures for the ACP bridge tests."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest


@pytest.fixture
def fake(
    tmp_path: Path,
) -> Any:
    """Factory: ``fake(mode="normal")`` → (command, log path)."""

    def factory(mode: str = "normal", **flags: Any) -> tuple[list[str], Path]:
        from acp_helpers import fake_command

        log = tmp_path / f"fake-{mode}-{len(list(tmp_path.iterdir()))}.jsonl"
        return fake_command(log, mode=mode, **flags), log

    return factory
