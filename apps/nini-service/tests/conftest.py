"""Shared fixtures: an in-process app, a temp workspace and a live server."""

from __future__ import annotations

import atexit
import faulthandler
import fcntl
import json
import os
import signal
import sys
import threading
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

# --------------------------------------------------------------- suite guards
#: T1186: two full `apps/nini-service` pytest sessions on one machine can hang
#: each other (T895: 52 min at 0% CPU, no output, no failure). The lock is
#: non-blocking on purpose — the second suite must fail immediately with the
#: holder's pid instead of waiting (silent queueing would just hide the hang).
SERVICE_PYTEST_LOCK = Path(
    os.environ.get("NINI_SERVICE_PYTEST_LOCK", "~/.local/share/nini/service-pytest.lock")
).expanduser()
_lock_handle: Any = None


def _lock_owner(path: Path) -> str:
    try:
        raw = path.read_text(encoding="utf-8").strip()
    except OSError:
        return "unknown holder"
    return raw or "unknown holder"


def _release_service_pytest_lock() -> None:
    global _lock_handle
    handle, _lock_handle = _lock_handle, None
    if handle is None:
        return
    try:
        handle.seek(0)
        handle.truncate()
        handle.flush()
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
    except OSError:
        pass
    finally:
        handle.close()


def _acquire_service_pytest_lock() -> None:
    """Grab the machine-wide service-suite lock once, or exit immediately."""
    global _lock_handle
    if _lock_handle is not None:
        return
    path = SERVICE_PYTEST_LOCK
    path.parent.mkdir(parents=True, exist_ok=True)
    handle = path.open("a+", encoding="utf-8")
    try:
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        owner = _lock_owner(path)
        handle.close()
        pytest.exit(
            "another nini-service pytest is already running on this machine "
            f"(T1186 lock {path}): {owner}. Not waiting — two service suites "
            "concurrently can hang silently (T895).",
            returncode=3,
        )
    payload = {
        "pid": os.getpid(),
        "started_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "command": " ".join([sys.executable, *sys.argv]),
    }
    handle.seek(0)
    handle.truncate()
    handle.write(json.dumps(payload, ensure_ascii=False) + "\n")
    handle.flush()
    _lock_handle = handle
    atexit.register(_release_service_pytest_lock)


def pytest_configure(config: pytest.Config) -> None:
    _acquire_service_pytest_lock()


def pytest_unconfigure(config: pytest.Config) -> None:
    _release_service_pytest_lock()


#: T895: a hung test must fail with its name + stacks, never sit silently. The
#: alarm interrupts Python-level waits in the main thread (what the 66–68%
#: hangs were); the hard-kill watchdog is the backstop for a non-interruptible
#: C call. Per-test budget is 120 s unless overridden for a targeted run.
DEFAULT_TEST_TIMEOUT_S = 120.0
_current_nodeid: str | None = None
_hard_kill_timer: threading.Timer | None = None


class _TestHangTimeout(TimeoutError):
    pass


def _test_timeout_s() -> float:
    try:
        return float(os.environ.get("NINI_PYTEST_TEST_TIMEOUT", DEFAULT_TEST_TIMEOUT_S))
    except ValueError:
        return DEFAULT_TEST_TIMEOUT_S


def _hang_signal_handler(signum: int, frame: Any) -> None:
    nodeid = _current_nodeid or "unknown test"
    raise _TestHangTimeout(
        f"test {nodeid} exceeded {_test_timeout_s():g}s — hang guardrail (T895); "
        "raise NINI_PYTEST_TEST_TIMEOUT only if the test is legitimately that slow"
    )


def _hard_kill(nodeid: str, timeout: float) -> None:
    sys.stderr.write(
        f"\nT895 hang guardrail: {nodeid} still blocked after {timeout * 2:g}s; "
        "dumping all thread stacks and exiting\n"
    )
    sys.stderr.flush()
    faulthandler.dump_traceback(file=sys.stderr, all_threads=True)
    sys.stderr.flush()
    os._exit(4)


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_protocol(item: pytest.Item, nextitem: pytest.Item | None):
    global _current_nodeid, _hard_kill_timer
    timeout = _test_timeout_s()
    if timeout <= 0:
        yield
        return
    _current_nodeid = item.nodeid
    previous = signal.signal(signal.SIGALRM, _hang_signal_handler)
    signal.setitimer(signal.ITIMER_REAL, timeout)
    _hard_kill_timer = threading.Timer(
        timeout + max(10.0, timeout), _hard_kill, args=(item.nodeid, timeout)
    )
    _hard_kill_timer.daemon = True
    _hard_kill_timer.start()
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, previous)
        if _hard_kill_timer is not None:
            _hard_kill_timer.cancel()
            _hard_kill_timer = None
        _current_nodeid = None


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
def no_real_sleep_assertion(monkeypatch: pytest.MonkeyPatch) -> None:
    """No test may hold a real OS sleep assertion on the runner box.

    `RoutineScheduler` syncs a `keepawake.SleepGuard` on every boot and tick;
    with an enabled routine present that would spawn `caffeinate -i` (macOS) or
    `systemd-inhibit ... sleep infinity` (Linux) and keep a developer machine or
    CI runner awake for the length of the suite. The back-end is deliberately
    resolved through a module-level lookup so this one patch covers every guard
    built inside a test (`tests/test_keepawake.py` injects its own fake).
    """
    import nini_service.keepawake as keepawake

    monkeypatch.setattr(keepawake, "_default_command", lambda: None)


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
