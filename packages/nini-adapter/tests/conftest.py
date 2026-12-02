"""Fixtures for the adapter SDK tests (doubles live in `helpers.py`)."""

from __future__ import annotations

import sys
from typing import Any

import pytest
from helpers import FakeAgent, Harness


@pytest.fixture
def agent() -> FakeAgent:
    return FakeAgent()


@pytest.fixture
def harness(agent: FakeAgent) -> Harness:
    return Harness(agent)


@pytest.fixture
def echo_command(tmp_path: Any) -> list[str]:
    pytest.importorskip("echo_agent")
    state = tmp_path / "echo-state"
    return [
        sys.executable,
        "-m",
        "echo_agent",
        "--nini-adapter",
        "--state-dir",
        str(state),
    ]
