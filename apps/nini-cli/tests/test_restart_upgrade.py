"""``nini restart`` / ``nini upgrade`` — parameters, signals, installer and helper.

No real daemon is ever started: ``subprocess.Popen`` (serve), ``restart._popen``
and ``upgrade._runner`` are the documented seams, so the tests assert exactly
what the process would have been given (argv, env, signals) without touching the
network, ``~/.nini`` or the machine's service.
"""

from __future__ import annotations

import json
import os
import signal
import stat
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

import httpx
import pytest
from nini_cli import __version__
from nini_cli.app import app
from nini_cli.commands import restart as restart_mod
from nini_cli.commands import serve as serve_cmd
from nini_cli.commands import upgrade as upgrade_mod
from nini_cli.i18n import t
from typer.testing import CliRunner

runner = CliRunner()


@pytest.fixture(autouse=True)
def isolated_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("HOME", str(tmp_path / "user"))
    monkeypatch.setenv("NINI_HOME", str(home))
    monkeypatch.delenv("NINI_SOURCE", raising=False)
    monkeypatch.delenv("NINI_SRC", raising=False)
    return home


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    path = tmp_path / "workspace"
    path.mkdir()
    return path


def _state(home: Path) -> Path:
    return home / "service.json"


def _read_state(home: Path) -> dict:
    return json.loads(_state(home).read_text(encoding="utf-8"))


def _write_record(home: Path, **overrides: object) -> dict:
    payload = {
        "pid": 4242,
        "host": "127.0.0.1",
        "port": 4517,
        "workspace": "/tmp/ws",
        "argv": ["-m", "nini_service", "--host", "127.0.0.1", "--port", "4517"],
        "started_at": "2026-12-07T00:00:00Z",
        "version": "0.4.10",
    }
    payload.update(overrides)
    _state(home).write_text(json.dumps(payload), encoding="utf-8")
    return payload


class FakePopen:
    """Records argv/env and answers ``communicate`` like a finished process."""

    calls: list[tuple[list[str], dict]] = []

    def __init__(self, argv, **kwargs) -> None:
        FakePopen.calls.append((list(argv), kwargs))
        self.argv = list(argv)
        self.kwargs = kwargs
        self.returncode = 0

    def communicate(self, timeout: float | None = None):  # noqa: ARG002 - Popen API
        return ("", None)

    def kill(self) -> None:  # pragma: no cover - only on a hung spawn
        self.returncode = -9


@pytest.fixture
def fake_popen(monkeypatch: pytest.MonkeyPatch):
    FakePopen.calls = []
    monkeypatch.setattr(restart_mod, "_popen", FakePopen)
    return FakePopen


# ----------------------------------------------------------- 1. service.json


def test_serve_detach_records_service_state_atomically(
    isolated_home: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`nini serve --detach` leaves a 0600 record `restart` can replay."""

    class FakeProcess:
        pid = 4242
        returncode = 0

    monkeypatch.setattr(serve_cmd.subprocess, "Popen", lambda *a, **k: FakeProcess())
    monkeypatch.setattr(serve_cmd, "_wait_healthy", lambda host, port: True)

    serve_cmd.serve(port=4517, workspace=str(workspace), detach=True)

    record = _read_state(isolated_home)
    assert record["pid"] == 4242
    assert record["host"] == "127.0.0.1"
    assert record["port"] == 4517
    assert record["workspace"] == str(workspace.resolve())
    assert record["argv"] == [
        "-m",
        "nini_service",
        "--host",
        "127.0.0.1",
        "--port",
        "4517",
        "--workspace",
        str(workspace.resolve()),
    ]
    assert record["version"] == __version__
    assert record["started_at"].endswith("Z")
    datetime.fromisoformat(record["started_at"].replace("Z", "+00:00"))
    # 0600 and no temp file left next to it (temp + replace, not in-place write).
    assert stat.S_IMODE(_state(isolated_home).stat().st_mode) == 0o600
    leftovers = [p.name for p in isolated_home.glob(".service.*.tmp")]
    assert leftovers == []
    assert (isolated_home / "service.pid").read_text(encoding="utf-8").strip() == "4242"


# ------------------------------------------------- 2/3. legacy install recovery


def test_restart_recovers_parameters_from_ps_without_service_json(
    isolated_home: Path, workspace: Path
) -> None:
    """A pre-restart install has no service.json; `ps` supplies port/workspace."""

    command = f"{sys.executable} -m nini_service --host 0.0.0.0 --port 5123 --workspace {workspace}"
    state = restart_mod.resolve_state(isolated_home, pid=os.getpid(), ps_reader=lambda pid: command)
    assert state.source == "ps"
    assert state.host == "0.0.0.0"
    assert state.port == 5123
    assert state.workspace == workspace


def test_restart_falls_back_to_defaults_with_a_hint_when_ps_fails(
    isolated_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    messages: list[str] = []
    state = restart_mod.resolve_state(
        isolated_home, pid=os.getpid(), ps_reader=lambda pid: "bash -c sleep 10"
    )
    assert state.source == "default"
    assert state.port == serve_cmd.DEFAULT_PORT == 4096
    assert state.workspace == Path.cwd()

    result = restart_mod.restart_service(
        home=isolated_home, announce=messages.append, start_if_down=False
    )
    assert result is None
    assert any("4096" in message for message in messages)
    assert (
        t("cli.restart.stateDefault", port=4096, workspace=str(Path.cwd())) in messages
    )


def test_an_explicit_port_is_not_reported_as_a_fallback_to_4096(
    isolated_home: Path,
) -> None:
    """A fresh install with `--port 4177` must not claim it fell back to 4096."""
    messages: list[str] = []
    result = restart_mod.restart_service(
        port=4177,
        workspace=isolated_home / "proj",
        home=isolated_home,
        announce=messages.append,
        start_if_down=False,
    )
    assert result is None
    assert not any("4096" in message for message in messages), messages
    assert t(
        "cli.restart.stateExplicit", port=4177, workspace=str(isolated_home / "proj")
    ) in messages


# ------------------------------------------------------------ 4/5. stop & start


def test_restart_sends_sigterm_then_sigkill_after_the_timeout() -> None:
    signals: list[int] = []
    now = [0.0]

    def sleep(seconds: float) -> None:
        now[0] += seconds

    outcome = restart_mod.stop_pid(
        4242,
        timeout=1.0,
        kill=lambda pid, sig: signals.append(sig),
        alive=lambda pid: True,  # never exits: SIGKILL path
        sleep=sleep,
        clock=lambda: now[0],
    )
    assert outcome == "kill"
    assert signals[0] == signal.SIGTERM
    assert signal.SIGKILL in signals

    signals.clear()
    now[0] = 0.0
    polite = restart_mod.stop_pid(
        4242,
        timeout=1.0,
        kill=lambda pid, sig: signals.append(sig),
        alive=lambda pid: False,  # gone during the grace window
        sleep=sleep,
        clock=lambda: now[0],
    )
    assert polite == "term"
    assert signals == [signal.SIGTERM]


def test_restart_preserves_host_port_workspace_and_nini_home(
    isolated_home: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, fake_popen
) -> None:
    """The new daemon gets exactly what the old one had (plus NINI_HOME)."""
    _write_record(
        isolated_home,
        pid=4242,
        host="127.0.0.1",
        port=4517,
        workspace=str(workspace),
    )
    pids = iter([4242, 4243])
    monkeypatch.setattr(serve_cmd, "live_pid", lambda home: next(pids))
    monkeypatch.setattr(restart_mod, "stop_pid", lambda pid, timeout=10.0: "term")
    monkeypatch.setattr(serve_cmd, "port_in_use", lambda host, port: False)
    monkeypatch.setattr(restart_mod, "probe_version", lambda *a, **k: "0.4.10")
    monkeypatch.setattr(restart_mod, "wait_healthy", lambda *a, **k: "0.4.11")

    result = restart_mod.restart_service(home=isolated_home, timeout=3.0)

    assert result.was_running is True
    assert result.pid == 4243
    assert (result.old_version, result.new_version) == ("0.4.10", "0.4.11")
    assert result.url == "http://127.0.0.1:4517"
    assert len(fake_popen.calls) == 1
    argv, kwargs = fake_popen.calls[0]
    assert argv[:4] == [sys.executable, "-m", "nini_cli", "serve"]
    assert "--detach" in argv
    assert argv[argv.index("--host") + 1] == "127.0.0.1"
    assert argv[argv.index("--port") + 1] == "4517"
    assert argv[argv.index("--workspace") + 1] == str(workspace)
    assert kwargs["env"]["NINI_HOME"] == str(isolated_home)
    assert "NINI_SERVICE_URL" not in kwargs["env"]
    assert kwargs["start_new_session"] is True


# --------------------------------------------------------------- 6/7. failures


def test_restart_health_check_failure_exits_nonzero(
    isolated_home: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, fake_popen
) -> None:
    _write_record(isolated_home, pid=4242, port=4517, workspace=str(workspace))
    pids = iter([4242, 4243])
    monkeypatch.setattr(serve_cmd, "live_pid", lambda home: next(pids))
    monkeypatch.setattr(restart_mod, "stop_pid", lambda pid, timeout=10.0: "term")
    monkeypatch.setattr(serve_cmd, "port_in_use", lambda host, port: False)
    monkeypatch.setattr(restart_mod, "probe_version", lambda *a, **k: None)
    monkeypatch.setattr(restart_mod, "wait_healthy", lambda *a, **k: None)

    with pytest.raises(restart_mod.RestartError) as caught:
        restart_mod.restart_service(home=isolated_home, timeout=1.0)
    assert caught.value.code == "unhealthy"
    assert str(caught.value) == t("cli.restart.unhealthy", seconds="5", port=4517)
    assert "nini serve --detach" in (caught.value.hint or "")

    # Same path through the command: exit 1, the copy, and the recovery hint.
    _write_record(isolated_home, pid=4242, port=4517, workspace=str(workspace))
    pids = iter([4242, 4243])
    monkeypatch.setattr(serve_cmd, "live_pid", lambda home: next(pids))
    result = runner.invoke(
        app, ["restart", "--timeout", "1"], env={"NINI_HOME": str(isolated_home)}
    )
    assert result.exit_code == 1
    output = result.stdout + result.stderr
    assert t("cli.restart.unhealthy", seconds="5", port=4517) in output
    assert "恢复" in output


def test_restart_starts_when_service_was_not_running(
    isolated_home: Path, workspace: Path, monkeypatch: pytest.MonkeyPatch, fake_popen
) -> None:
    _write_record(isolated_home, pid=999_999, port=4517, workspace=str(workspace))
    monkeypatch.setattr(serve_cmd, "live_pid", lambda home: None if not fake_popen.calls else 5151)
    monkeypatch.setattr(serve_cmd, "port_in_use", lambda host, port: False)
    monkeypatch.setattr(restart_mod, "wait_healthy", lambda *a, **k: "0.4.11")
    messages: list[str] = []

    result = restart_mod.restart_service(home=isolated_home, announce=messages.append)

    assert result.was_running is False
    assert result.pid == 5151
    assert t("cli.restart.notRunning") in messages
    assert not (isolated_home / "service.pid").exists()


# ------------------------------------------------------------------ 8-10. upgrade


def _completed(argv, returncode: int = 0, stdout: str = "", stderr: str = ""):
    return subprocess.CompletedProcess(argv, returncode, stdout=stdout, stderr=stderr)


def test_upgrade_check_reports_available_update_and_latest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(upgrade_mod, "fetch_latest_version", lambda **k: "99.0.0")
    result = runner.invoke(app, ["upgrade", "--check"])
    assert result.exit_code == 0
    assert t("cli.upgrade.available", local=__version__, latest="99.0.0") in result.stdout

    monkeypatch.setattr(upgrade_mod, "fetch_latest_version", lambda **k: __version__)
    result = runner.invoke(app, ["upgrade", "--check"])
    assert result.exit_code == 0
    assert t("cli.upgrade.latest", version=__version__) in result.stdout


def test_upgrade_check_network_failure_exits_nonzero_and_installs_nothing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls: list[list[str]] = []
    monkeypatch.setattr(upgrade_mod, "_runner", lambda argv, **k: calls.append(argv))

    def boom(*args, **kwargs):
        raise httpx.ConnectError("dns boom")

    monkeypatch.setattr(upgrade_mod, "_fetch", boom)

    result = runner.invoke(app, ["upgrade", "--check"])

    assert result.exit_code == 1
    assert t("cli.upgrade.network", detail="dns boom") in (result.stdout + result.stderr)
    assert calls == []  # no pip, no install-cli.sh
    assert not _state(Path(os.environ["NINI_HOME"])).exists()


def test_upgrade_uses_the_running_interpreter_then_restarts(
    isolated_home: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    calls: list[tuple[list[str], dict]] = []

    def fake_run(argv, **kwargs):
        calls.append((list(argv), kwargs))
        if argv[:2] == ["bash", str(Path("/nowhere"))]:
            raise AssertionError("unexpected source install")
        if len(argv) >= 2 and argv[1] == "-c":
            return _completed(argv, stdout="99.0.0\n")
        assert argv[:4] == [sys.executable, "-m", "pip", "install"], argv
        return _completed(argv)

    restarted: list[dict] = []
    monkeypatch.setattr(upgrade_mod, "_runner", fake_run)
    monkeypatch.setattr(
        restart_mod,
        "restart_service",
        lambda **kwargs: (
            restarted.append(kwargs)
            or restart_mod.RestartResult(
                was_running=True,
                pid=6000,
                host="127.0.0.1",
                port=4517,
                workspace=Path("/tmp/ws"),
                old_version="0.4.10",
                new_version="99.0.0",
            )
        ),
    )

    result = runner.invoke(app, ["upgrade"])

    assert result.exit_code == 0, result.stdout + result.stderr
    assert calls[0][0] == [sys.executable, "-m", "pip", "install", "--upgrade", "nini-cli"]
    assert t("cli.upgrade.done", old=__version__, new="99.0.0") in result.stdout
    assert restarted == [{"start_if_down": False, "timeout": 10.0}]


def test_upgrade_no_restart_and_source_uses_install_cli_sh(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "checkout"
    (source / "scripts").mkdir(parents=True)
    script = source / "scripts" / "install-cli.sh"
    script.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    calls: list[tuple[list[str], dict]] = []

    def fake_run(argv, **kwargs):
        calls.append((list(argv), kwargs))
        if len(argv) >= 2 and argv[1] == "-c":
            return _completed(argv, stdout="99.0.0\n")
        return _completed(argv)

    restarted: list[dict] = []
    monkeypatch.setattr(upgrade_mod, "_runner", fake_run)
    monkeypatch.setattr(restart_mod, "restart_service", lambda **k: restarted.append(k))

    result = runner.invoke(app, ["upgrade", "--source", str(source), "--no-restart"])

    assert result.exit_code == 0, result.stdout + result.stderr
    assert calls[0][0] == ["bash", str(script)]
    assert calls[0][1]["cwd"] == str(source)
    assert restarted == []
    assert t("cli.upgrade.restartSkipped") in (result.stdout + result.stderr)


def test_upgrade_skips_restart_when_the_service_is_down(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    def fake_run(argv, **kwargs):
        if len(argv) >= 2 and argv[1] == "-c":
            return _completed(argv, stdout="99.0.0\n")
        return _completed(argv)

    monkeypatch.setattr(upgrade_mod, "_runner", fake_run)
    monkeypatch.setattr(restart_mod, "restart_service", lambda **k: None)

    result = runner.invoke(app, ["upgrade"])

    assert result.exit_code == 0
    assert t("cli.upgrade.serviceDown") in (result.stdout + result.stderr)


def test_upgrade_failure_exits_nonzero_with_the_installer_output(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(
        upgrade_mod,
        "_runner",
        lambda argv, **k: _completed(argv, returncode=1, stderr="ERROR: no matching distribution"),
    )
    restarted: list[str] = []
    monkeypatch.setattr(restart_mod, "restart_service", lambda **k: restarted.append("x"))

    result = runner.invoke(app, ["upgrade"])

    assert result.exit_code == 1
    assert "no matching distribution" in (result.stdout + result.stderr)
    assert restarted == []


# ------------------------------------------------------ 11-13. remote helper


def test_helper_starts_the_service_once_the_old_pid_is_gone(
    isolated_home: Path, workspace: Path
) -> None:
    _write_record(
        isolated_home,
        pid=4242,
        port=4517,
        workspace=str(workspace),
        restart_requested_at=time.time(),
    )
    spawned: list[tuple[Path, str, int, Path]] = []

    def spawn(home, host, port, ws, *, timeout):
        spawned.append((home, host, port, ws))
        return 0, ""

    code = restart_mod.run_helper(
        4242,
        home=isolated_home,
        wait=lambda pid, **k: True,
        spawn=spawn,
        claim=lambda *a, **k: "99.0.0",
    )

    assert code == 0
    assert spawned == [(isolated_home, "127.0.0.1", 4517, Path(str(workspace)))]
    record = _read_state(isolated_home)
    assert "restart_requested_at" not in record
    assert "last_restart_error" not in record
    log_text = (isolated_home / "logs" / "restart.log").read_text(encoding="utf-8")
    assert "restart ok" in log_text and "version=99.0.0" in log_text


def test_helper_gives_up_when_the_old_pid_never_exits(isolated_home: Path) -> None:
    _write_record(isolated_home, pid=4242, restart_requested_at=time.time())
    spawned: list[str] = []

    code = restart_mod.run_helper(
        4242,
        home=isolated_home,
        wait=lambda pid, **k: False,
        spawn=lambda *a, **k: spawned.append("x") or (0, ""),
        claim=lambda *a, **k: "1.0.0",
    )

    assert code == 1
    assert spawned == []
    assert _read_state(isolated_home)["last_restart_error"] == "old pid did not exit"
    log_text = (isolated_home / "logs" / "restart.log").read_text(encoding="utf-8")
    assert "old pid 4242 did not exit" in log_text


def test_helper_retries_exactly_once_then_records_the_error(isolated_home: Path) -> None:
    _write_record(isolated_home, pid=4242, restart_requested_at=time.time())
    spawned: list[int] = []
    slept: list[float] = []

    code = restart_mod.run_helper(
        4242,
        home=isolated_home,
        wait=lambda pid, **k: True,
        spawn=lambda *a, **k: spawned.append(1) or (1, "boom"),
        claim=lambda *a, **k: None,
        sleep=slept.append,
    )

    assert code == 1
    assert len(spawned) == restart_mod.HELPER_ATTEMPTS == 2
    assert slept == [restart_mod.HELPER_RETRY_DELAY_S]
    assert _read_state(isolated_home)["last_restart_error"] == "nini serve --detach exited 1"
    assert not (isolated_home / "service.restart.lock").exists()
