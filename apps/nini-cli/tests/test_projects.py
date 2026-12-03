"""Project resolution, registry and per-project daemon wiring (docs/PROJECTS.md).

Everything here runs in project mode: ``NINI_HOME`` is removed and ``HOME`` is a
tmp dir, so the registry lives at ``<tmp>/home/.nini/projects.json``. Real
daemons are never spawned — a threaded stdlib HTTP server plays nini-service, and
``projects._spawn`` is the seam for "start this project's daemon".
"""

from __future__ import annotations

import json
import os
import socket
import stat
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

import pytest
import typer
from nini_cli import projects, service_boot
from nini_cli.app import app
from nini_cli.config import Config, load_config
from typer.testing import CliRunner

runner = CliRunner()

GIT = [
    "git",
    "-c",
    "user.email=t@example.com",
    "-c",
    "user.name=t",
    "-c",
    "init.defaultBranch=main",
]


# ------------------------------------------------------------------- fixtures


@pytest.fixture(autouse=True)
def _no_requested_project() -> None:
    projects.set_requested_project(None)
    yield
    projects.set_requested_project(None)


@pytest.fixture
def project_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """Project mode (``NINI_PROJECTS=1``): no pinned home, HOME redirected.

    Per-project daemons are opt-in since N122 (default is one host), so every
    test here asks for the legacy behaviour explicitly.
    """
    monkeypatch.delenv("NINI_HOME", raising=False)
    monkeypatch.delenv("NINI_SERVICE_URL", raising=False)
    monkeypatch.setenv("NINI_PROJECTS", "1")
    monkeypatch.delenv("NINI_NO_AUTO_START", raising=False)
    monkeypatch.delenv("NINI_TOKEN", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home))
    return tmp_path


def _free_block(span: int = 30) -> int:
    for base in range(46000, 60000, 100):
        if all(projects.port_is_free(port) for port in range(base, base + span)):
            return base
    raise RuntimeError("no free port block")  # pragma: no cover


@pytest.fixture
def isolated_ports(monkeypatch: pytest.MonkeyPatch) -> int:
    """Keep every allocation/probe away from the real 4096–4200 window."""
    base = _free_block()
    original = projects.allocate_port

    def allocate(**kwargs: Any) -> int:
        return original(start=base, end=base + 20, **kwargs)

    monkeypatch.setattr(projects, "PORT_START", base)
    monkeypatch.setattr(projects, "PORT_END", base + 20)
    monkeypatch.setattr(projects, "allocate_port", allocate)
    return base


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run(
        [*GIT, *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
        timeout=30,
    )


def _repo(path: Path) -> Path:
    path.mkdir(parents=True)
    _git(["init", "-q"], path)
    return path


class FakeDaemon:
    """nini-service's two unauthenticated/authenticated endpoints, in a thread."""

    def __init__(self, workspace: str, token: str | None, port: int = 0) -> None:
        owner = self
        self.workspace = workspace
        self.token = token

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 — http.server API
                if self.path == "/health":
                    owner._send(self, 200, {"ok": True, "name": "nini-service", "version": "t"})
                elif self.path == "/api/info":
                    expected = f"Bearer {owner.token}" if owner.token else ""
                    header = self.headers.get("Authorization", "")
                    if expected and header != expected:
                        owner._send(self, 401, {"error": "unauthorized"})
                    else:
                        owner._send(
                            self,
                            200,
                            {"protocol": 1, "workspace": owner.workspace, "name": "nini-service"},
                        )
                else:
                    owner._send(self, 404, {})

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _send(self, handler: BaseHTTPRequestHandler, code: int, body: dict[str, Any]) -> None:
        payload = json.dumps(body).encode()
        handler.send_response(code)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(payload)))
        handler.end_headers()
        handler.wfile.write(payload)

    def start(self) -> FakeDaemon:
        self.thread.start()
        return self

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


@pytest.fixture
def daemons() -> list[FakeDaemon]:
    started: list[FakeDaemon] = []

    def make(workspace: str | Path, token: str | None, port: int = 0) -> FakeDaemon:
        daemon = FakeDaemon(str(workspace), token, port).start()
        started.append(daemon)
        return daemon

    yield make
    for daemon in started:
        daemon.stop()


# ------------------------------------------------------------------- git root


def test_subdirectory_maps_to_the_repository_root(project_home: Path) -> None:
    repo = _repo(project_home / "repo")
    (repo / "src" / "api").mkdir(parents=True)

    root = projects.resolve_root(repo)
    sub = projects.resolve_root(repo / "src" / "api")

    assert sub == root == projects.realpath(repo)
    assert projects.project_id(sub) == projects.project_id(root)
    assert projects.project_name(sub) == projects.project_name(root)


def test_two_worktrees_are_two_projects(project_home: Path) -> None:
    repo = _repo(project_home / "repo")
    (repo / "README.md").write_text("x\n")
    _git(["add", "."], repo)
    _git(["commit", "-qm", "init"], repo)
    worktree = project_home / "wt"
    _git(["worktree", "add", "-q", str(worktree), "-b", "other"], repo)

    root = projects.resolve_root(repo)
    other = projects.resolve_root(worktree)

    assert root != other
    assert projects.project_id(root) != projects.project_id(other)
    # Worktrees share the common dir, which is how the picker groups them.
    assert projects.git_meta(root)[0] == projects.git_meta(other)[0]


def test_non_git_directory_uses_realpath(project_home: Path) -> None:
    real = project_home / "plain"
    real.mkdir()
    link = project_home / "link"
    link.symlink_to(real)

    assert projects.resolve_root(link) == projects.realpath(real)
    assert projects.git_meta(real) == (None, None)


# -------------------------------------------------------------------- registry


def _entry(root: Path, port: int = 4096, **extra: Any) -> projects.ProjectEntry:
    return projects.ProjectEntry(
        id=projects.project_id(root),
        name=projects.project_name(root),
        path=str(projects.realpath(root)),
        port=port,
        **extra,
    )


def test_registry_is_private_and_atomic(project_home: Path) -> None:
    root = _repo(project_home / "repo")
    registry = projects.Registry()
    registry.write({str(projects.realpath(root)): _entry(root)})

    path = projects.registry_path()
    assert stat.S_IMODE(path.stat().st_mode) == 0o600
    payload = json.loads(path.read_text(encoding="utf-8"))
    row = payload[str(projects.realpath(root))]
    assert row["id"] == projects.project_id(root)
    assert {"id", "name", "path", "port", "last_used", "git_common_dir", "remote"} <= set(row)
    assert "token" not in json.dumps(payload)  # paths, ids, ports, names only

    # A torn write can never be observed: the temp file is renamed into place.
    leftovers = [p.name for p in path.parent.iterdir() if p.name.endswith(".tmp")]
    assert leftovers == []


def test_registry_tolerates_a_corrupt_file(project_home: Path) -> None:
    projects.registry_path().parent.mkdir(parents=True, exist_ok=True)
    projects.registry_path().write_text("{not json", encoding="utf-8")
    assert projects.Registry().read() == {}


def test_registry_lock_is_exclusive_across_threads(project_home: Path) -> None:
    registry = projects.Registry()
    held = threading.Event()
    release = threading.Event()

    def holder() -> None:
        with registry.locked() as acquired:
            assert acquired
            held.set()
            release.wait(5)

    thread = threading.Thread(target=holder)
    thread.start()
    assert held.wait(5)
    try:
        started = time.monotonic()
        with registry.locked(wait=0.3) as acquired:
            assert acquired is False
        assert time.monotonic() - started >= 0.25
    finally:
        release.set()
        thread.join(5)

    with registry.locked(wait=1.0) as acquired:
        assert acquired is True


def test_concurrent_registrations_keep_both(project_home: Path) -> None:
    roots = []
    for name in ("a", "b"):
        root = _repo(project_home / name)
        roots.append(root)

    errors: list[BaseException] = []

    def register(root: Path) -> None:
        try:
            projects.ensure_entry(root)
        except BaseException as exc:  # noqa: BLE001 — report from the main thread
            errors.append(exc)

    threads = [threading.Thread(target=register, args=(root,)) for root in roots]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(15)

    assert errors == []
    entries = projects.Registry().read()
    assert {str(projects.realpath(root)) for root in roots} <= set(entries)
    assert len({entries[str(projects.realpath(root))].port for root in roots}) == 2


def test_state_dir_is_private_and_idempotent(project_home: Path) -> None:
    root = _repo(project_home / "repo")
    entry = projects.ensure_entry(root)
    state = projects.state_dir_of(entry)

    assert state == projects.projects_root() / entry.id
    assert stat.S_IMODE(state.stat().st_mode) == 0o700
    assert stat.S_IMODE((state / "uploads").stat().st_mode) == 0o700
    assert stat.S_IMODE((state / "token").stat().st_mode) == 0o600
    token = (state / "token").read_text(encoding="utf-8").strip()
    assert len(token) == 64
    for name in ("IDENTITY.md", "SOUL.md", "USER.md", "MEMORY.md"):
        assert (state / name).exists()
    assert entry.name.startswith("repo-")

    # Re-running must not rotate the token or rewrite a document.
    (state / "MEMORY.md").write_text("edited\n", encoding="utf-8")
    again = projects.ensure_entry(root)
    assert again.id == entry.id
    assert (state / "token").read_text(encoding="utf-8").strip() == token
    assert (state / "MEMORY.md").read_text(encoding="utf-8") == "edited\n"


# ------------------------------------------------------------ port allocation


def test_allocated_port_skips_a_bound_port() -> None:
    base = _free_block(span=8)
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as taken:
        taken.bind(("127.0.0.1", base))
        taken.listen(1)
        chosen = projects.allocate_port(start=base, end=base + 3)
    assert chosen == base + 1


def test_two_projects_get_distinct_ports_and_state(project_home: Path, isolated_ports: int) -> None:
    first = projects.ensure_entry(_repo(project_home / "one"))
    second = projects.ensure_entry(_repo(project_home / "two"))

    assert first.port != second.port
    assert projects.state_dir_of(first) != projects.state_dir_of(second)
    assert projects.token_of(first) != projects.token_of(second)
    assert projects.state_dir_of(first).is_dir()
    assert projects.state_dir_of(second).is_dir()


# ------------------------------------------------------------------- attach


def test_attach_reuses_this_projects_daemon(
    project_home: Path, isolated_ports: int, daemons, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(project_home / "repo")
    entry = projects.ensure_entry(root)
    daemons(root, projects.token_of(entry), entry.port)

    def boom(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("a healthy project daemon must be reused, not restarted")

    monkeypatch.setattr(projects, "_spawn", boom)
    target = projects.ensure_project_service(None, reason="test", root=root)

    assert target.url == f"http://127.0.0.1:{entry.port}"
    assert target.started is False
    assert target.root == str(projects.realpath(root))
    assert target.token == projects.token_of(entry)


def test_never_attaches_to_another_projects_daemon(
    project_home: Path, isolated_ports: int, daemons, monkeypatch: pytest.MonkeyPatch
) -> None:
    mine = _repo(project_home / "mine")
    other = _repo(project_home / "other")
    entry = projects.ensure_entry(mine)
    projects.ensure_entry(other)
    daemons(other, projects.token_of(projects.Registry().find_by_path(other)), entry.port)

    spawned: list[tuple[int, Path, Path]] = []

    def fake_spawn(port: int, state_dir: Path, root: Path, **kwargs: Any) -> None:
        spawned.append((port, state_dir, root))
        daemons(root, projects.read_token(state_dir), port)

    monkeypatch.setattr(projects, "_spawn", fake_spawn)
    target = projects.ensure_project_service(None, reason="test", root=mine)

    assert target.started is True
    assert spawned and spawned[0][0] != entry.port
    assert target.entry is not None and target.entry.port == spawned[0][0]
    assert target.url == f"http://127.0.0.1:{spawned[0][0]}"
    # The foreign daemon is untouched: it still answers for /other.
    other_entry = projects.Registry().find_by_path(other)
    assert projects.probe_port(entry.port, projects.token_of(other_entry)).workspace == str(
        projects.realpath(other)
    )


def test_recorded_port_taken_by_a_foreign_process_gets_the_next_free(
    project_home: Path, isolated_ports: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(project_home / "repo")
    entry = projects.ensure_entry(root)

    class Foreign(BaseHTTPRequestHandler):
        def do_GET(self) -> None:  # noqa: N802
            body = b"hello"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args: Any) -> None:
            pass

    server = ThreadingHTTPServer(("127.0.0.1", entry.port), Foreign)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def fake_spawn(port: int, state_dir: Path, root_path: Path, **kwargs: Any) -> None:
        started = FakeDaemon(str(root_path), projects.read_token(state_dir), port).start()
        servers.append(started)

    servers: list[FakeDaemon] = []
    monkeypatch.setattr(projects, "_spawn", fake_spawn)
    try:
        target = projects.ensure_project_service(None, reason="test", root=root)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(5)
        for item in servers:
            item.stop()

    assert target.entry is not None
    assert target.entry.port not in {entry.port}
    assert projects.Registry().find_by_path(root).port == target.entry.port


# ----------------------------------------------------------- legacy adoption


def test_legacy_daemon_is_adopted_without_rebuilding_state(
    project_home: Path, isolated_ports: int, daemons
) -> None:
    root = _repo(project_home / "repo")
    legacy = projects.nini_home() / "workspaces" / "default"
    legacy.mkdir(parents=True)
    (legacy / "token").write_text("legacy-token\n", encoding="utf-8")
    (legacy / "nini.db").write_bytes(b"SQLite format 3\x00sessions")
    (legacy / "MEMORY.md").write_text("118 sessions live here\n", encoding="utf-8")
    daemon = daemons(root, "legacy-token", isolated_ports)

    target = projects.ensure_project_service(None, reason="test", root=root)

    assert target.adopted is True
    assert target.entry is not None
    assert target.entry.port == daemon.port
    assert target.entry.state_dir == str(projects.realpath(legacy))
    assert projects.state_dir_of(target.entry) == projects.realpath(legacy)
    assert target.token == "legacy-token"
    # Nothing was rebuilt or rotated.
    assert (legacy / "token").read_text(encoding="utf-8").strip() == "legacy-token"
    assert (legacy / "nini.db").read_bytes() == b"SQLite format 3\x00sessions"
    assert (legacy / "MEMORY.md").read_text(encoding="utf-8") == "118 sessions live here\n"
    assert not (projects.projects_root() / target.entry.id).exists()
    assert projects.Registry().find_by_path(root).state_dir == str(projects.realpath(legacy))


def test_peek_shows_a_legacy_daemon_without_writing_the_registry(
    project_home: Path, isolated_ports: int, daemons, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(project_home / "repo")
    legacy = projects.nini_home() / "workspaces" / "default"
    legacy.mkdir(parents=True)
    (legacy / "token").write_text("legacy-token\n", encoding="utf-8")
    daemon = daemons(root, "legacy-token", isolated_ports)

    monkeypatch.chdir(root)
    target = projects.peek_target(None)

    assert target is not None
    assert target.adopted is True
    assert target.url == f"http://127.0.0.1:{daemon.port}"
    assert not projects.registry_path().exists()


def test_project_mode_is_off_with_an_explicit_url(
    project_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_SERVICE_URL", "http://127.0.0.1:4999")
    cfg = load_config()

    assert cfg.service_url_explicit is True
    assert projects.project_mode(cfg) is False
    assert projects.peek_target(cfg) is None


def test_project_mode_is_off_with_a_pinned_home(
    project_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_HOME", str(project_home / "pinned"))
    assert projects.project_mode(Config()) is False


def test_no_auto_start_touches_nothing(
    project_home: Path, isolated_ports: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = _repo(project_home / "repo")
    projects.ensure_entry(root)

    def boom(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("--no-auto-start must not start a daemon")

    monkeypatch.setattr(projects, "_spawn", boom)
    monkeypatch.chdir(root)
    client = service_boot.ensure_service("test", allow_start=False)
    assert (
        client.base_url.rstrip("/")
        == f"http://127.0.0.1:{projects.Registry().find_by_path(root).port}"
    )


# --------------------------------------------------------------- token safety


def test_a_project_never_sends_another_home_token(
    project_home: Path, isolated_ports: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from nini_cli.cli_util import client_for

    root = _repo(project_home / "repo")
    entry = projects.ensure_entry(root)
    (projects.nini_home() / "token").write_text("global-token\n", encoding="utf-8")
    monkeypatch.chdir(root)
    cfg = load_config()

    client = client_for(cfg)
    assert client.base_url == f"http://127.0.0.1:{entry.port}"
    assert client.token == projects.token_of(entry) != "global-token"

    # A missing project token means "no auth", never the global one.
    (projects.state_dir_of(entry) / "token").unlink()
    assert client_for(cfg).token == ""

    # NINI_TOKEN stays the explicit override.
    monkeypatch.setenv("NINI_TOKEN", "override")
    assert client_for(cfg).token == "override"

    # Helpers that take a Config (relay / mcp / import) address the same daemon.
    from nini_cli.cli_util import resolve_service

    assert resolve_service(load_config()).service_url == f"http://127.0.0.1:{entry.port}"


# ----------------------------------------------------------------------- CLI


def test_nini_passes_the_resolved_service_url_to_the_tui(
    project_home: Path,
    isolated_ports: int,
    daemons,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from nini_cli import tui_main

    first = _repo(project_home / "first")
    second = _repo(project_home / "second")
    for root in (first, second):
        entry = projects.ensure_entry(root)
        daemons(root, projects.token_of(entry), entry.port)

    captured: list[dict[str, Any]] = []
    holder: list[projects.ServiceTarget] = []
    monkeypatch.setattr("nini_cli.app._is_tty", lambda: True)
    monkeypatch.setattr(service_boot, "ensure_service_or_exit", lambda *a, **k: holder[-1])
    monkeypatch.setattr(service_boot, "last_target", lambda: holder[-1])
    monkeypatch.setattr(tui_main, "run_tui", lambda **kwargs: captured.append(kwargs) or 0)

    for root in (first, second):
        monkeypatch.chdir(root)
        holder.append(projects.ensure_project_service(load_config(), reason="test"))
        result = runner.invoke(app, [], env={"HOME": os.environ["HOME"]})
        assert result.exit_code == 0, result.output

    urls = [item["service_url"] for item in captured]
    assert len(urls) == 2 and urls[0] != urls[1]
    assert {item["workspace_root"] for item in captured} == {
        str(projects.realpath(first)),
        str(projects.realpath(second)),
    }
    assert all(item["project"] for item in captured)
    assert urls[0] == f"http://127.0.0.1:{projects.Registry().find_by_path(first).port}"
    assert urls[1] == f"http://127.0.0.1:{projects.Registry().find_by_path(second).port}"


def test_unknown_project_exits_with_a_clear_error(project_home: Path) -> None:
    result = runner.invoke(
        app,
        ["--project", "no-such-project", "status"],
        env={"HOME": os.environ["HOME"], "NINI_NO_AUTO_START": "1"},
    )
    assert result.exit_code == 2
    assert "unknown project" in result.output


def test_project_flag_targets_another_project(
    project_home: Path, isolated_ports: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = _repo(project_home / "first")
    second = _repo(project_home / "second")
    projects.ensure_entry(first)
    entry = projects.ensure_entry(second)

    monkeypatch.chdir(first)
    projects.set_requested_project(entry.name)
    try:
        assert projects.resolve_current_root() == projects.realpath(second)
        target = projects.peek_target(None)
    finally:
        projects.set_requested_project(None)

    assert target is not None and target.entry is not None
    assert target.entry.id == entry.id


def test_serve_registers_the_workspace_as_a_project(
    project_home: Path, isolated_ports: int, monkeypatch: pytest.MonkeyPatch
) -> None:
    from nini_cli.commands import serve as serve_cmd

    root = _repo(project_home / "repo")
    (root / "src").mkdir()
    calls: list[tuple[list[str], dict[str, str]]] = []

    real_run = subprocess.run

    class Done:
        returncode = 0

    def fake_run(argv: list[str], **kwargs: Any):
        if "nini_service" in argv:
            calls.append((argv, kwargs.get("env") or {}))
            return Done()
        return real_run(argv, **kwargs)

    monkeypatch.setattr(serve_cmd.subprocess, "run", fake_run)
    with pytest.raises(typer.Exit):
        serve_cmd.serve(workspace=str(root / "src"))

    entry = projects.Registry().find_by_path(root)
    assert entry is not None
    assert calls, "no nini-service process was started"
    argv, env = calls[0]
    assert argv[argv.index("--workspace") + 1] == str(projects.realpath(root))
    assert argv[argv.index("--port") + 1] == str(entry.port)
    assert env["NINI_HOME"] == str(projects.state_dir_of(entry))
    assert (projects.state_dir_of(entry) / "token").exists()


# ----------------------------------------------------------------------- TUI


@pytest.mark.asyncio
async def test_status_bar_shows_project_and_root() -> None:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from nini_cli.tui.app import NiniTUIApp  # noqa: E402
    from nini_cli.tui.keymap import Keymap  # noqa: E402
    from test_tui_app import FakeClient  # noqa: E402

    app = NiniTUIApp(
        client=FakeClient(),
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
        project="repo-3f9c2a1b",
        workspace_root="/abs/repo",
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        bar = app.status_bar.plain_text

    assert "repo-3f9c2a1b · /abs/repo" in " ".join(bar.split())
