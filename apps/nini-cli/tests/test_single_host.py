"""Single host: one endpoint, one token, the cwd only picks the project row.

N122 retired the per-project daemons (``docs/PROJECTS.md``) and made the default
"one local service, one database". These tests pin that behaviour:

* ``NINI_PROJECTS`` is off by default and ``=1`` is the opt-in rollback;
* two different cwds (git subdirectory + plain directory) resolve the *same*
  URL, port and token, and never create ``~/.nini/projects/<id>`` or a
  ``projects.json`` row;
* a running host is reused silently, a cold one is started exactly once with
  ``NINI_HOME=<host home>`` and the registry's most recent project as
  ``--workspace``;
* ``nini serve`` still starts the single host, never a per-directory one.

A threaded stdlib HTTP server plays nini-service; ``_start_detached`` is the
seam for "start the host", so no real daemon is ever launched.
"""

from __future__ import annotations

import json
import os
import subprocess
import threading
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
def _clean_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in (
        "NINI_HOME",
        "NINI_SERVICE_URL",
        "NINI_PROJECTS",
        "NINI_NO_AUTO_START",
        "NINI_TOKEN",
    ):
        monkeypatch.delenv(name, raising=False)


def _free_port() -> int:
    import socket

    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


@pytest.fixture
def home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """``HOME`` redirected: ``~/.nini`` and the registry stay inside tmp."""
    directory = tmp_path / "home"
    directory.mkdir()
    monkeypatch.setenv("HOME", str(directory))
    return directory


def _git(args: list[str], cwd: Path) -> None:
    subprocess.run([*GIT, *args], cwd=cwd, check=True, capture_output=True, text=True, timeout=30)


class FakeHost:
    """``/health``, ``/api/info`` and ``/api/sessions`` on a random port."""

    def __init__(self, token: str | None = None, workspace: str = "/w") -> None:
        owner = self
        self.token = token
        self.workspace = workspace

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802 — http.server API
                path = self.path.split("?")[0]
                if path == "/health":
                    owner._send(self, 200, {"ok": True, "name": "nini-service", "version": "t"})
                    return
                expected = f"Bearer {owner.token}" if owner.token else ""
                if expected and self.headers.get("Authorization", "") != expected:
                    owner._send(self, 401, {"error": "unauthorized"})
                    return
                if path == "/api/info":
                    owner._send(
                        self,
                        200,
                        {"protocol": 1, "workspace": owner.workspace, "name": "nini-service"},
                    )
                elif path == "/api/sessions":
                    owner._send(self, 200, {"items": []})
                else:
                    owner._send(self, 404, {"detail": "Not Found"})

            def log_message(self, *args: Any) -> None:
                pass

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.url = f"http://127.0.0.1:{self.port}"
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def _send(self, handler: BaseHTTPRequestHandler, code: int, body: dict[str, Any]) -> None:
        payload = json.dumps(body).encode()
        handler.send_response(code)
        handler.send_header("Content-Type", "application/json")
        handler.send_header("Content-Length", str(len(payload)))
        handler.end_headers()
        handler.wfile.write(payload)

    def start(self) -> FakeHost:
        self.thread.start()
        return self

    def stop(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=5)


@pytest.fixture
def hosts():
    started: list[FakeHost] = []

    def make(token: str | None = None) -> FakeHost:
        host = FakeHost(token).start()
        started.append(host)
        return host

    yield make
    for host in started:
        host.stop()


def _write_token(home: Path, value: str, *, workspace: str | None = None) -> Path:
    if workspace is None:
        path = home / ".nini" / "token"
    else:
        path = home / ".nini" / "workspaces" / workspace / "token"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"{value}\n", encoding="utf-8")
    path.chmod(0o600)
    return path


# ------------------------------------------------------------------ the switch


def test_project_mode_is_opt_in_only(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    assert projects.project_mode(Config()) is False  # default: single host
    for value in ("0", "false", "no", "off", ""):
        monkeypatch.setenv("NINI_PROJECTS", value)
        assert projects.project_mode(Config()) is False
    for value in ("1", "true", "yes", "on"):
        monkeypatch.setenv("NINI_PROJECTS", value)
        assert projects.project_mode(Config()) is True


def test_pinned_home_or_explicit_url_wins_over_the_project_switch(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("NINI_PROJECTS", "1")
    monkeypatch.setenv("NINI_HOME", str(home / "pinned"))
    assert projects.project_mode(Config()) is False
    monkeypatch.delenv("NINI_HOME")
    monkeypatch.setenv("NINI_SERVICE_URL", "http://127.0.0.1:4999")
    assert projects.project_mode(Config()) is False


# --------------------------------------------------------- same endpoint/token


def test_two_directories_resolve_the_same_host(home: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    repo = home.parent / "repo"
    repo.mkdir()
    _git(["init", "-q"], repo)
    (repo / "src" / "api").mkdir(parents=True)
    plain = home.parent / "plain"
    plain.mkdir()
    _write_token(home, "host-token", workspace=None)

    cfg = load_config()
    monkeypatch.chdir(repo / "src" / "api")
    first = projects.host_target(cfg)
    monkeypatch.chdir(plain)
    second = projects.host_target(cfg)

    assert first.url == second.url == cfg.service_url == "http://127.0.0.1:4096"
    assert first.token == second.token == "host-token"
    assert first.root == str(projects.realpath(repo))
    assert second.root == str(projects.realpath(plain))
    # The display name comes from the cwd, the endpoint does not.
    assert first.entry is not None and second.entry is not None
    assert first.entry.path != second.entry.path

    # Nothing was registered, no per-project state directory was created.
    assert not (home / ".nini" / "projects.json").exists()
    assert not (home / ".nini" / "projects").exists()


def test_the_cwd_decides_the_project_row_read_from_the_registry(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = home.parent / "repo"
    repo.mkdir()
    _git(["init", "-q"], repo)
    registry = home / ".nini" / "projects.json"
    registry.parent.mkdir(parents=True, exist_ok=True)
    registry.write_text(
        json.dumps(
            {
                str(projects.realpath(repo)): {
                    "id": "aaaaaaaabbbb",
                    "name": "repo-aaaaaaaa",
                    "path": str(projects.realpath(repo)),
                    "port": 4097,
                    "last_used": "2026-12-03T00:00:00Z",
                }
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.chdir(repo)
    target = projects.host_target(load_config())

    assert target.entry is not None
    assert target.entry.name == "repo-aaaaaaaa"
    assert target.url == "http://127.0.0.1:4096"  # the registered port is ignored
    assert registry.read_text(encoding="utf-8").count("4097") == 1  # untouched


def test_project_flag_changes_the_label_not_the_endpoint(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    mine = home.parent / "mine"
    mine.mkdir()
    other = home.parent / "other"
    other.mkdir()
    registry = home / ".nini" / "projects.json"
    registry.parent.mkdir(parents=True, exist_ok=True)
    registry.write_text(
        json.dumps(
            {
                str(projects.realpath(other)): {
                    "id": "ccccccccdddd",
                    "name": "other-cccccccc",
                    "path": str(projects.realpath(other)),
                    "port": 4098,
                    "last_used": "2026-12-03T00:00:00Z",
                }
            }
        ),
        encoding="utf-8",
    )

    monkeypatch.chdir(mine)
    projects.set_requested_project("other-cccccccc")
    try:
        target = projects.host_target(load_config())
    finally:
        projects.set_requested_project(None)

    assert target.entry is not None
    assert target.entry.name == "other-cccccccc"
    assert target.root == str(projects.realpath(other))
    assert target.url == "http://127.0.0.1:4096"


# ------------------------------------------------------------------ token rules


def test_token_is_the_one_the_host_accepts(
    home: Path, hosts, monkeypatch: pytest.MonkeyPatch
) -> None:
    _write_token(home, "stale-root")
    _write_token(home, "good-token", workspace="default")
    (home / ".nini" / "workspaces" / "default" / "workspace.json").write_text(
        '{"name": "default"}\n', encoding="utf-8"
    )
    (home / ".nini" / "active").write_text("default\n", encoding="utf-8")

    host = hosts("good-token")
    assert projects.host_token(host.url) == "good-token"
    # With no host to ask, the token of the home we would start is used.
    assert projects.host_token(None) == "good-token"
    assert projects.host_token("http://127.0.0.1:1") == "good-token"


def test_token_source_follows_the_resolved_token(home: Path) -> None:
    _write_token(home, "stale-root")
    workspace_token = _write_token(home, "good-token", workspace="default")
    (home / ".nini" / "workspaces" / "default" / "workspace.json").write_text(
        '{"name": "default"}\n', encoding="utf-8"
    )
    (home / ".nini" / "active").write_text("default\n", encoding="utf-8")

    assert projects.host_token_source(None) == workspace_token
    assert projects.host_token_source("http://127.0.0.1:1") == workspace_token


# ------------------------------------------------------------------ start/reuse


def _no_start(monkeypatch: pytest.MonkeyPatch) -> list[Any]:
    calls: list[Any] = []

    def boom(*args: Any, **kwargs: Any) -> None:
        calls.append(args)
        raise AssertionError("a healthy host must be reused, not restarted")

    monkeypatch.setattr(service_boot, "_start_detached", boom)
    return calls


def test_a_running_host_is_reused_silently(
    home: Path, hosts, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    token = "host-token"
    _write_token(home, token)
    host = hosts(token)
    _no_start(monkeypatch)

    monkeypatch.chdir(home.parent)
    client = service_boot.ensure_service("nini ls", config=Config(service_url=host.url))

    assert client.base_url.rstrip("/") == host.url
    assert client.token == token
    captured = capsys.readouterr()
    assert captured.out == "" and captured.err == ""

    target = service_boot.last_target()
    assert target is not None and target.entry is not None
    assert target.url == host.url
    assert target.root == str(projects.realpath(home.parent))
    assert target.state_dir == home / ".nini"


def test_a_cold_host_starts_once_with_the_registry_workspace(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = "host-token"
    _write_token(home, token)
    default_project = home.parent / "recent-project"
    default_project.mkdir()
    registry = home / ".nini" / "projects.json"
    registry.write_text(
        json.dumps(
            {
                str(projects.realpath(default_project)): {
                    "id": "eeeeeeeeffff",
                    "name": "recent-eeeeeeee",
                    "path": str(projects.realpath(default_project)),
                    "port": 4096,
                    "last_used": "2026-12-03T09:00:00Z",
                }
            }
        ),
        encoding="utf-8",
    )
    registry_before = registry.read_bytes()

    state = {"healthy": False, "starts": 0}
    started: list[tuple[Any, Path]] = []

    def fake_probe(service_url, *, timeout=service_boot.PROBE_TIMEOUT_S, token=None):
        return service_boot.Probe("healthy" if state["healthy"] else "down")

    def fake_start(target, host_home, reason):
        state["starts"] += 1
        state["healthy"] = True
        started.append((target, host_home))
        return service_boot._Started(started=True, pid=4242)

    monkeypatch.setattr(service_boot, "probe_service", fake_probe)
    monkeypatch.setattr(service_boot, "_start_detached", fake_start)

    monkeypatch.chdir(home.parent)
    port = _free_port()
    cfg = Config(service_url=f"http://127.0.0.1:{port}")
    first = service_boot.ensure_service("nini ls", config=cfg)
    second = service_boot.ensure_service("nini ls", config=cfg)

    assert state["starts"] == 1
    assert first.base_url == second.base_url == f"http://127.0.0.1:{port}"
    assert started and started[0][1] == home / ".nini"
    target, _ = started[0]
    assert target.workspace == projects.realpath(default_project)
    # The registry is read-only metadata: the cold start did not rewrite it.
    assert registry.read_bytes() == registry_before


def test_registry_is_never_written_by_status_or_ls(
    home: Path, hosts, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = "host-token"
    _write_token(home, token)
    host = hosts(token)
    _no_start(monkeypatch)
    monkeypatch.setenv("NINI_SERVICE_URL", host.url)
    monkeypatch.chdir(home.parent)

    for _ in range(2):
        result = runner.invoke(app, ["status"], env={**os.environ})
        assert result.exit_code == 0, result.stdout + result.stderr

    assert not (home / ".nini" / "projects.json").exists()
    assert not (home / ".nini" / "projects").exists()


# ---------------------------------------------------------------------- serve


def test_serve_starts_the_single_host_not_a_per_directory_one(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from nini_cli.commands import serve as serve_cmd

    project = home.parent / "somewhere"
    project.mkdir()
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
    # Port/host checks are about the real machine; this test is about the paths.
    monkeypatch.setattr(serve_cmd, "_port_in_use", lambda host, port, **kw: False)
    monkeypatch.setattr(serve_cmd, "_wait_healthy", lambda host, port: True)
    with pytest.raises(typer.Exit):
        serve_cmd.serve(workspace=str(project))

    argv, env = calls[0]
    assert argv[argv.index("--port") + 1] == "4096"
    assert env["NINI_HOME"] == str(home / ".nini")
    assert not (home / ".nini" / "projects").exists()
    assert not (home / ".nini" / "projects.json").exists()


# ------------------------------------------------------------ CLI from any cwd


def test_status_from_two_directories_shows_the_same_endpoint(
    home: Path, hosts, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = "host-token"
    _write_token(home, token)
    host = hosts(token)
    _no_start(monkeypatch)
    monkeypatch.setenv("NINI_SERVICE_URL", host.url)

    first = home.parent / "first"
    first.mkdir()
    (first / "sub").mkdir()
    second = home.parent / "second"
    second.mkdir()

    outputs = []
    for directory in (first / "sub", second):
        monkeypatch.chdir(directory)
        result = runner.invoke(app, ["status"], env={**os.environ})
        assert result.exit_code == 0, result.stdout + result.stderr
        outputs.append(result.stdout)

    endpoints = [
        line for out in outputs for line in out.splitlines() if line.startswith("endpoint")
    ]
    assert endpoints and len(set(endpoints)) == 1
    assert host.url in endpoints[0]
    projects_cell = [line for out in outputs for line in out.splitlines() if "project" in line]
    assert len(projects_cell) == 2 and projects_cell[0] != projects_cell[1]


# ------------------------------------------------------------------ TUI wiring


def test_the_tui_gets_the_shared_url_and_the_cwd_project(
    home: Path, hosts, monkeypatch: pytest.MonkeyPatch
) -> None:
    token = "host-token"
    _write_token(home, token)
    host = hosts(token)
    _no_start(monkeypatch)
    monkeypatch.setenv("NINI_SERVICE_URL", host.url)

    from nini_cli import tui_main

    captured: list[dict[str, Any]] = []
    monkeypatch.setattr("nini_cli.app._is_tty", lambda: True)
    monkeypatch.setattr(tui_main, "run_tui", lambda **kwargs: captured.append(kwargs) or 0)

    first = home.parent / "first"
    first.mkdir()
    second = home.parent / "second"
    second.mkdir()
    for directory in (first, second):
        monkeypatch.chdir(directory)
        result = runner.invoke(app, [], env={**os.environ})
        assert result.exit_code == 0, result.stdout + result.stderr

    assert len(captured) == 2
    assert {item["service_url"] for item in captured} == {host.url}
    assert {item["workspace_root"] for item in captured} == {
        str(projects.realpath(first)),
        str(projects.realpath(second)),
    }
    assert all(item["project"] for item in captured)
    assert captured[0]["project"] != captured[1]["project"]


# ------------------------------------------------------------- session cwd


def test_a_new_session_records_the_current_directory(
    home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import asyncio

    from nini_cli.commands import sessions as sessions_cmd

    captured: dict[str, Any] = {}

    class FakeClient:
        async def __aenter__(self) -> FakeClient:
            return self

        async def __aexit__(self, *args: Any) -> bool:
            return False

        async def create_session(self, **kwargs: Any) -> dict[str, str]:
            captured.update(kwargs)
            return {"id": "ses_1"}

    monkeypatch.setattr(sessions_cmd, "client_for", lambda *a, **k: FakeClient())
    monkeypatch.chdir(home.parent)

    asyncio.run(sessions_cmd.create_session(load_config(), title="t"))
    assert captured["cwd"] == os.getcwd()
    assert captured["title"] == "t"
