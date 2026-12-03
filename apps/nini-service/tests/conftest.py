"""Shared fixtures: an in-process app, a temp workspace and a live server."""

from __future__ import annotations

import time
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from live_server import LiveServer
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime


def make_app(workspace: Path, home: Path, **overrides: Any) -> Any:
    # Contract §17: relay channels are sealed by default in production. The shared
    # fixture opts out so the (many) plaintext relay tests stay readable; tests
    # that exercise the handshake pass `e2e="required"`.
    overrides.setdefault("e2e", "off")
    settings = Settings(home=home, workspace=workspace, **overrides)
    runtime = MemoryRuntime(workspace=workspace)
    return create_app(settings=settings, runtime=runtime)


@pytest.fixture(autouse=True)
def isolated_identity_file(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep every test's machine identity out of the developer's real ~/.nini.

    The daemon now stores `user_id` in the OS-user-global `~/.nini/identity.json`;
    without this override the suite would read/write the real home directory.
    """
    monkeypatch.setenv("NINI_IDENTITY_FILE", str(tmp_path / "identity.json"))


@pytest.fixture(autouse=True)
def offline_relay(monkeypatch: pytest.MonkeyPatch) -> None:
    """The relay is **on by default** (the official `wss://relay.flygpt.cc`).

    No test may dial a real relay, so the shared fixtures pin the documented
    opt-out. Tests that exercise the relay build an explicit `RelayConfig` with
    a fake connector (`tests/test_relay.py`), which this env switch cannot
    reach; config-resolution tests pass their own `environ` mapping.
    """
    monkeypatch.setenv("NINI_RELAY_ENABLED", "0")


@pytest.fixture(autouse=True)
def deterministic_pty_shell(monkeypatch: pytest.MonkeyPatch) -> None:
    """Pin the PTY shell so tests do not inherit the developer's shell profile.

    ``PtyManager`` spawns ``$SHELL -i``. On a developer machine that is usually
    an interactive zsh whose rc file (nvm/conda/prompt themes) can take many
    seconds — sometimes >20s on a loaded, swapping runner — to print its first
    prompt. PTY tests that wait for that prompt then fail for an environment
    reason, not a service one. A minimal shell bounds startup latency and makes
    the suite deterministic wherever it runs.
    """
    monkeypatch.setenv("SHELL", "/bin/sh")


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "workspace"
    root.mkdir()
    (root / "hello.txt").write_text("hello\n", encoding="utf-8")
    (root / "src").mkdir()
    (root / "src" / "main.py").write_text("print('hi')\n", encoding="utf-8")
    return root


@pytest.fixture
def app(workspace: Path, tmp_path: Path) -> Any:
    return make_app(workspace, tmp_path / "home")


@pytest.fixture
def app_factory(workspace: Path, tmp_path: Path):
    def build(**overrides: Any) -> Any:
        return make_app(workspace, tmp_path / "home", **overrides)

    return build


@pytest.fixture
def client(app: Any) -> Iterator[TestClient]:
    with TestClient(app) as test_client:
        test_client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield test_client


@pytest.fixture
def live(workspace: Path, tmp_path: Path) -> Iterator[LiveServer]:
    server = LiveServer(make_app(workspace, tmp_path / "home")).start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture
def core_live(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[LiveServer]:
    """Real `nini_core` runtime, so the core-owned bus path is covered too."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    # Keep the core runtime on the offline echo provider: without this,
    # `provider_from_env` falls through to the developer's real
    # ~/.nini/providers.json and the "part.delta" assertions become a live
    # network test (slow, flaky, and it spends the user's tokens).
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    app = create_app(
        settings=Settings(home=tmp_path / "home", workspace=workspace, watch_files=False),
        runtime=runtime,
    )
    server = LiveServer(app).start()
    try:
        yield server
    finally:
        server.stop()


@pytest.fixture
def watched_live(workspace: Path, tmp_path: Path) -> Iterator[LiveServer]:
    app = make_app(workspace, tmp_path / "home", watch_files=True)
    server = LiveServer(app).start()
    try:
        time.sleep(0.4)  # let FSEvents/inotify attach to the tree
        yield server
    finally:
        server.stop()
