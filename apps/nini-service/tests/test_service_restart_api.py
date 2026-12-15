"""``POST /api/service/restart`` — remote restart contract (auth / 409 / spawn).

The helper is a seam: ``restart_api._popen`` records the spawn and ``_stop``
stands in for the graceful SIGTERM, so no test ever stops the pytest process or
starts a real daemon.
"""

from __future__ import annotations

import json
import os
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service import __version__, restart_api


class FakePopen:
    calls: list[tuple[list[str], dict]] = []

    def __init__(self, argv, **kwargs) -> None:
        FakePopen.calls.append((list(argv), kwargs))
        self.pid = 777_777
        self.returncode = 0


@pytest.fixture
def spawn(monkeypatch: pytest.MonkeyPatch):
    FakePopen.calls = []
    stopped: list[str] = []
    monkeypatch.setattr(restart_api, "_popen", FakePopen)
    monkeypatch.setattr(restart_api, "_stop", lambda: stopped.append("stop"))
    return FakePopen, stopped


def _state(home: Path) -> Path:
    return home / "service.json"


def _read(home: Path) -> dict:
    return json.loads(_state(home).read_text(encoding="utf-8"))


def test_restart_without_token_is_401(app) -> None:
    with TestClient(app) as bare:
        response = bare.post("/api/service/restart", json={"wait": False})
    assert response.status_code == 401
    assert response.json()["code"] == "unauthorized"
    # Nothing was decided or written before the token gate.
    assert not _state(app.state.settings.home).exists()


def test_restart_returns_202_and_spawns_a_detached_helper(client, app, spawn, monkeypatch) -> None:
    fake, stopped = spawn
    # T952: never assert "the request took < 1.0 s" — under a loaded box a
    # correct handler takes 1.1 s and the gate goes red for the machine, not
    # the code. The property is ordering: the 202 is answered *before* the
    # process stop runs. Keep the stop 3600 s away so its absence after the
    # response is deterministic, not a race with the 0.4 s timer.
    monkeypatch.setattr(restart_api, "SELF_STOP_DELAY_S", 3600.0)
    response = client.post("/api/service/restart", json={"wait": False})

    assert response.status_code == 202
    body = response.json()
    assert body == {
        "restarting": True,
        "pid": os.getpid(),
        "version": __version__,
        "wait": False,
    }
    # The answer never waits for the restart (the connection would die):
    # helper spawned, 202 returned, stop only scheduled for later.
    assert stopped == []
    assert len(fake.calls) == 1
    argv, kwargs = fake.calls[0]
    assert argv[:4] == [
        __import__("sys").executable,
        "-m",
        "nini_cli",
        "restart",
    ]
    assert "--helper" in argv
    assert argv[argv.index("--wait-for-pid") + 1] == str(os.getpid())
    assert kwargs["start_new_session"] is True
    assert kwargs["close_fds"] is True
    assert kwargs["env"]["NINI_HOME"] == str(app.state.settings.home)
    # The record a helper replays is written before the response goes out.
    record = _read(app.state.settings.home)
    assert record["host"] == app.state.settings.host
    assert record["port"] == app.state.settings.port
    assert record["workspace"] == str(app.state.settings.workspace)
    assert isinstance(record["restart_requested_at"], float)


def test_endpoint_schedules_a_graceful_stop_after_answering(client, spawn, monkeypatch) -> None:
    """The 202 is written first; the stop is a loop callback, not the handler body."""
    _, stopped = spawn
    monkeypatch.setattr(restart_api, "SELF_STOP_DELAY_S", 0.01)

    response = client.post("/api/service/restart")

    assert response.status_code == 202
    deadline = time.monotonic() + 2.0
    while not stopped and time.monotonic() < deadline:
        time.sleep(0.01)
    assert stopped == ["stop"]


def test_second_restart_request_is_409_while_in_progress(client, spawn) -> None:
    fake, _ = spawn
    first = client.post("/api/service/restart")
    second = client.post("/api/service/restart")

    assert first.status_code == 202
    assert second.status_code == 409
    assert second.json()["code"] == "restart_in_progress"
    assert len(fake.calls) == 1  # never two helpers


def test_info_advertises_the_restart_capability(client) -> None:
    info = client.get("/api/info").json()
    assert "service.restart" in info["capabilities"]
    # Quiet daemon: no `restart` block at all.
    assert "restart" not in info


def test_info_reports_the_last_restart_error(client, app) -> None:
    home = app.state.settings.home
    home.mkdir(parents=True, exist_ok=True)
    restart_api.write_state(
        home,
        {"last_restart_error": "health check failed", "port": 4096},
    )
    info = client.get("/api/info").json()
    assert info["restart"]["last_error"] == "health check failed"
    assert info["restart"]["requested_at"] is None


def test_stale_restart_mark_does_not_block_a_new_request(client, app, spawn) -> None:
    fake, _ = spawn
    home = app.state.settings.home
    home.mkdir(parents=True, exist_ok=True)
    restart_api.write_state(home, {"restart_requested_at": time.time() - restart_api.WINDOW_S - 10})

    response = client.post("/api/service/restart")

    assert response.status_code == 202
    assert len(fake.calls) == 1


def test_helper_spawn_failure_is_500_and_recorded(client, app, monkeypatch) -> None:
    def explode(*args, **kwargs):
        raise OSError("no such interpreter")

    monkeypatch.setattr(restart_api, "_popen", explode)
    monkeypatch.setattr(restart_api, "_stop", lambda: None)

    response = client.post("/api/service/restart")

    assert response.status_code == 500
    assert response.json()["code"] == "restart_helper_failed"
    record = _read(app.state.settings.home)
    assert "no such interpreter" in record["last_restart_error"]
    assert "restart_requested_at" not in record
    # The lock is released so the next attempt is not blocked by this one.
    assert not restart_api.lock_path(app.state.settings.home).exists()


def test_request_body_is_optional_and_wait_is_echoed(client, spawn) -> None:
    response = client.post("/api/service/restart", json={"wait": True})
    assert response.status_code == 202
    assert response.json()["wait"] is True

    response = client.post("/api/service/restart")
    assert response.status_code == 409  # the first one is still in progress


def test_restart_marker_is_cleared_when_the_helper_finishes(tmp_path: Path) -> None:
    """The state file the endpoint writes is the one the CLI helper completes."""
    from nini_cli.commands import restart as cli_restart

    record = {
        "pid": 4242,
        "host": "127.0.0.1",
        "port": 4517,
        "workspace": str(tmp_path),
        "argv": ["-m", "nini_service"],
        "restart_requested_at": time.time(),
    }
    _state(tmp_path).write_text(json.dumps(record), encoding="utf-8")

    code = cli_restart.run_helper(
        4242,
        home=tmp_path,
        wait=lambda pid, **k: True,
        spawn=lambda *a, **k: (0, ""),
        claim=lambda *a, **k: "0.4.12",
    )

    assert code == 0
    assert "restart_requested_at" not in _read(tmp_path)
    assert "restart ok" in (tmp_path / "logs" / "restart.log").read_text(encoding="utf-8")
