"""Auto-start of nini-service: probe → lock → `serve --detach` → one stderr line.

These tests keep the spawn and the probe injectable so no real daemon is ever
launched: `_start_detached` is the seam around `nini serve --detach`, and
`probe_service` the seam around `/health` + `/api/info`. The command tests use
the real command wiring (switch handling, exit codes, stream separation).
"""

from __future__ import annotations

import json
import threading
import time
from pathlib import Path

import httpx
import pytest
from nini_cli import service_boot
from nini_cli.app import app
from nini_cli.config import Config
from nini_cli.i18n import t
from nini_cli.service_boot import (
    ForeignService,
    Probe,
    StartFailed,
    TokenMismatch,
    auto_start_allowed,
    ensure_service,
    probe_service,
)
from nini_client import NiniClient
from typer.testing import CliRunner

runner = CliRunner()

BASE = "https://svc.test"


def env_for(tmp_path: Path, base: str = BASE, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
    }
    env.update(extra)
    return env


def _healthy_mocks(respx_mock, base: str = BASE) -> None:
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(200, json={"protocol": 1, "workspace": "/w"})
    )


def _no_start(monkeypatch) -> None:
    def boom(*args, **kwargs):
        raise AssertionError("_start_detached must not be called")

    monkeypatch.setattr(service_boot, "_start_detached", boom)


# ------------------------------------------------------------------ probe paths


@pytest.mark.respx(assert_all_called=False)
def test_probe_healthy_when_health_and_info_accept_token(respx_mock, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")
    base = "http://127.0.0.1:4096"
    _healthy_mocks(respx_mock, base)
    assert probe_service(base).state == "healthy"


@pytest.mark.respx(assert_all_called=False)
def test_probe_token_mismatch_when_info_is_401(respx_mock, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "stale")
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "nini-service"})
    )
    respx_mock.get(f"{base}/api/info").mock(return_value=httpx.Response(401, json={}))
    probe = probe_service(base)
    assert probe.state == "token_mismatch"
    assert "401" in probe.detail


@pytest.mark.respx(assert_all_called=False)
def test_probe_foreign_when_health_is_not_nini(respx_mock, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "some-other-server"})
    )
    assert probe_service(base).state == "foreign"


def test_probe_down_when_nothing_listens() -> None:
    # Port 1 is never something we run a service on; connect is refused at once.
    assert probe_service("http://127.0.0.1:1", timeout=0.5).state == "down"


# --------------------------------------------------------------- ensure_service


@pytest.mark.respx(assert_all_called=False)
def test_ensure_reuses_healthy_service_without_starting(
    respx_mock, tmp_path, monkeypatch, capsys
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")
    base = "http://127.0.0.1:4096"
    _healthy_mocks(respx_mock, base)
    _no_start(monkeypatch)

    client = ensure_service("test", config=Config(service_url=base))

    assert isinstance(client, NiniClient)
    assert client.base_url == base
    assert client.token == "tok"
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err == ""  # a reused service says nothing at all


@pytest.mark.respx(assert_all_called=False)
def test_ensure_token_mismatch_raises_and_never_starts(respx_mock, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "stale")
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "nini-service"})
    )
    respx_mock.get(f"{base}/api/info").mock(return_value=httpx.Response(401, json={}))
    _no_start(monkeypatch)

    with pytest.raises(TokenMismatch) as caught:
        ensure_service("nini ls", config=Config(service_url=base))

    assert "不会自动再起一个" in str(caught.value)
    assert any("nini token" in hint for hint in caught.value.hints)


@pytest.mark.respx(assert_all_called=False)
def test_ensure_foreign_port_raises_and_never_starts(respx_mock, tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "other"})
    )
    _no_start(monkeypatch)

    with pytest.raises(ForeignService):
        ensure_service("nini ls", config=Config(service_url=base))


def test_ensure_starts_daemon_and_announces_on_stderr(tmp_path, monkeypatch, capsys) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")
    state = {"healthy": False, "starts": 0}

    def fake_probe(service_url, *, timeout=service_boot.PROBE_TIMEOUT_S, token=None):
        return Probe("healthy" if state["healthy"] else "down")

    def fake_start(target, home, reason):
        state["starts"] += 1
        state["healthy"] = True
        return service_boot._Started(started=True, pid=4242)

    monkeypatch.setattr(service_boot, "probe_service", fake_probe)
    monkeypatch.setattr(service_boot, "_start_detached", fake_start)

    client = ensure_service("nini ls", config=Config(service_url="http://127.0.0.1:4096"))

    assert isinstance(client, NiniClient)
    assert state["starts"] == 1
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "· 已启动 nini-service（pid 4242，http://127.0.0.1:4096）" in captured.err


def test_ensure_start_failure_has_three_step_troubleshooting(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")
    terminated: list[int | None] = []
    monkeypatch.setattr(service_boot, "START_TIMEOUT_S", 0.05)
    monkeypatch.setattr(service_boot, "probe_service", lambda url, **kw: Probe("down"))
    monkeypatch.setattr(
        service_boot,
        "_start_detached",
        lambda target, home, reason: service_boot._Started(started=True, pid=777),
    )
    monkeypatch.setattr(service_boot, "_terminate", terminated.append)

    with pytest.raises(StartFailed) as caught:
        ensure_service("nini ls", config=Config(service_url="http://127.0.0.1:4096"))

    hints = "\n".join(caught.value.hints)
    assert "lsof -i :4096" in hints
    assert "nini token" in hints
    assert "service.log" in hints
    assert terminated == [777]  # only the daemon this call spawned


def test_ensure_disabled_is_a_no_op(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")

    def boom(*args, **kwargs):
        raise AssertionError("disabled auto-start must not probe or start")

    monkeypatch.setattr(service_boot, "probe_service", boom)
    monkeypatch.setattr(service_boot, "_start_detached", boom)

    client = ensure_service("nini ls", allow_start=False, config=Config())
    assert client.token == "tok"


# ----------------------------------------------------------------------- switch


def test_auto_start_switch_matrix(tmp_path, monkeypatch) -> None:
    cfg = Config()
    monkeypatch.delenv("NINI_NO_AUTO_START", raising=False)
    assert auto_start_allowed(cfg) is True
    assert auto_start_allowed(cfg, no_auto_start=True) is False

    assert auto_start_allowed(Config(auto_start=False)) is False
    # the flag wins over a config that says true
    assert auto_start_allowed(cfg, no_auto_start=True) is False

    for value in ("1", "true", "yes", "on"):
        monkeypatch.setenv("NINI_NO_AUTO_START", value)
        assert auto_start_allowed(cfg) is False
    for value in ("", "0", "false", "off"):
        monkeypatch.setenv("NINI_NO_AUTO_START", value)
        assert auto_start_allowed(cfg) is True


# ------------------------------------------------------------------- concurrency


def test_three_commands_start_exactly_one_daemon(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.setenv("NINI_TOKEN", "tok")
    state = {"healthy": False, "starts": 0, "pid": 9000}
    guard = threading.Lock()

    def fake_probe(service_url, *, timeout=service_boot.PROBE_TIMEOUT_S, token=None):
        return Probe("healthy" if state["healthy"] else "down")

    def fake_start(target, home, reason):
        with guard:
            state["starts"] += 1
            state["pid"] += 1
            pid = state["pid"]
        time.sleep(0.3)  # a real `serve --detach` is slow; hold the lock that long
        state["healthy"] = True
        return service_boot._Started(started=True, pid=pid)

    monkeypatch.setattr(service_boot, "probe_service", fake_probe)
    monkeypatch.setattr(service_boot, "_start_detached", fake_start)

    cfg = Config(service_url="http://127.0.0.1:4096")
    results: list[object] = []

    def worker() -> None:
        try:
            results.append(ensure_service("nini ls", config=cfg))
        except Exception as exc:  # noqa: BLE001 - surface in the assertion
            results.append(exc)

    threads = [threading.Thread(target=worker) for _ in range(3)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=20)
        assert not thread.is_alive()

    assert state["starts"] == 1
    assert len(results) == 3
    assert all(isinstance(item, NiniClient) for item in results)


# --------------------------------------------------------------- command wiring


@pytest.mark.respx(assert_all_called=False)
def test_ls_autostarts_and_keeps_stdout_clean(respx_mock, tmp_path, monkeypatch) -> None:
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    state = {"healthy": False}

    def fake_probe(service_url, *, timeout=service_boot.PROBE_TIMEOUT_S, token=None):
        return Probe("healthy" if state["healthy"] else "down")

    def fake_start(target, home, reason):
        state["healthy"] = True
        return service_boot._Started(started=True, pid=1234)

    monkeypatch.setattr(service_boot, "probe_service", fake_probe)
    monkeypatch.setattr(service_boot, "_start_detached", fake_start)

    result = runner.invoke(app, ["ls"], env=env_for(tmp_path, base))

    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.sessions.empty") in result.stdout
    assert "已启动 nini-service" in result.stderr
    assert "已启动" not in result.stdout


def test_ls_no_auto_start_errors_with_start_hint(tmp_path, monkeypatch) -> None:
    def boom(*args, **kwargs):
        raise AssertionError("--no-auto-start must not probe or start")

    monkeypatch.setattr(service_boot, "probe_service", boom)
    monkeypatch.setattr(service_boot, "_start_detached", boom)

    result = runner.invoke(
        app, ["ls", "--no-auto-start"], env=env_for(tmp_path, "http://127.0.0.1:1")
    )

    assert result.exit_code == 1
    output = result.stdout + result.stderr
    assert t("error.connect.title") in output
    assert "nini serve --detach" in output


def test_ls_env_switch_errors_with_start_hint(tmp_path, monkeypatch) -> None:
    def boom(*args, **kwargs):
        raise AssertionError("NINI_NO_AUTO_START must not probe or start")

    monkeypatch.setattr(service_boot, "probe_service", boom)
    monkeypatch.setattr(service_boot, "_start_detached", boom)

    result = runner.invoke(
        app,
        ["ls"],
        env=env_for(tmp_path, "http://127.0.0.1:1", NINI_NO_AUTO_START="1"),
    )

    assert result.exit_code == 1
    assert "nini serve" in result.stdout + result.stderr


@pytest.mark.respx(assert_all_called=False)
def test_run_json_stdout_stays_pure_json(respx_mock, ws_server, tmp_path, monkeypatch) -> None:
    events = _turn_events()
    server = ws_server(events)
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions/ses_1").mock(
        return_value=httpx.Response(200, json={"id": "ses_1", "status": "idle"})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": {}, "messages": [], "last_seq": 0})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"message_id": "msg_user"})
    )
    state = {"healthy": False}

    def fake_probe(service_url, *, timeout=service_boot.PROBE_TIMEOUT_S, token=None):
        return Probe("healthy" if state["healthy"] else "down")

    def fake_start(target, home, reason):
        state["healthy"] = True
        return service_boot._Started(started=True, pid=4321)

    monkeypatch.setattr(service_boot, "probe_service", fake_probe)
    monkeypatch.setattr(service_boot, "_start_detached", fake_start)

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--json"], env=env_for(tmp_path, base)
    )

    assert result.exit_code == 0, result.stdout + result.stderr
    records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    assert records and all(isinstance(record["type"], str) for record in records)
    assert "已启动 nini-service" in result.stderr
    assert "已启动" not in result.stdout


@pytest.mark.respx(assert_all_called=False)
def test_ls_token_mismatch_exits_with_troubleshooting(respx_mock, tmp_path, monkeypatch) -> None:
    base = "http://127.0.0.1:4096"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(200, json={"ok": True, "name": "nini-service"})
    )
    respx_mock.get(f"{base}/api/info").mock(return_value=httpx.Response(401, json={}))
    _no_start(monkeypatch)

    result = runner.invoke(app, ["ls"], env=env_for(tmp_path, base))

    assert result.exit_code == 1
    output = result.stdout + result.stderr
    assert "不认当前 token" in output
    assert "lsof -i :4096" in output
    assert result.stdout == ""


def _turn_events() -> list[dict]:
    return [
        {
            "v": 1,
            "seq": 1,
            "ts": "2026-12-02T04:00:00.000Z",
            "type": "message.created",
            "session": "ses_1",
            "data": {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}},
        },
        {
            "v": 1,
            "seq": 2,
            "ts": "2026-12-02T04:00:00.000Z",
            "type": "part.delta",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "part_id": "p1", "delta": "hi"},
        },
        {
            "v": 1,
            "seq": 3,
            "ts": "2026-12-02T04:00:00.000Z",
            "type": "message.completed",
            "session": "ses_1",
            "data": {"message_id": "msg_a", "usage": {"input_tokens": 1, "output_tokens": 2}},
        },
        {
            "v": 1,
            "seq": 4,
            "ts": "2026-12-02T04:00:00.000Z",
            "type": "session.updated",
            "session": "ses_1",
            "data": {"session": {"id": "ses_1", "status": "idle"}},
        },
    ]
