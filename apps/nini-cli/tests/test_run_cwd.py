"""R1 in the CLI: register the shell's root, then create the session there.

`cd ~/other-repo && nini run "hi"` used to reach the daemon with
``{"cwd": "/Users/jerry/other-repo"}`` and be refused (the daemon only knew one
root). Now the CLI registers ``projects.host_root()`` first (best effort) and
sends the shell's cwd, so the session really belongs to that repository.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from support import (
    CLI_SESSION as SESSION,
)
from support import (
    env_for,
    mock_session_run,
    turn_events,
)
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()


def test_run_registers_root_and_sends_cwd(
    respx_mock, ws_server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "other-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    registered = respx_mock.post(f"{base}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"root": {"path": str(repo.resolve())}})
    )
    created = respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(201, json=SESSION)
    )
    mock_session_run(respx_mock, base)

    result = runner.invoke(app, ["run", "hello there"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(registered.calls[0].request.content)["path"] == str(repo.resolve())
    assert json.loads(created.calls[0].request.content)["cwd"] == str(repo.resolve())


def test_run_tolerates_pre_r1_daemon(
    respx_mock, ws_server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A daemon without `/api/workspaces` (404) must behave exactly like today."""
    repo = tmp_path / "other-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.post(f"{base}/api/workspaces").mock(
        return_value=httpx.Response(404, json={"code": "not_found", "message": "route not found"})
    )
    created = respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(201, json=SESSION)
    )
    mock_session_run(respx_mock, base)

    result = runner.invoke(app, ["run", "hello there"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert created.called
    assert "登记项目根失败" not in result.stdout + result.stderr


def test_run_explains_root_not_allowed(
    respx_mock, ws_server, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "other-repo"
    repo.mkdir()
    monkeypatch.chdir(repo)
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.post(f"{base}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"root": {"path": str(repo.resolve())}})
    )
    respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(
            403,
            json={"code": "root_not_allowed", "message": "not inside a registered root"},
        )
    )

    result = runner.invoke(app, ["run", "hello there"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    output = result.stdout + result.stderr
    assert "不在已登记的项目根内" in output
    assert "POST /api/workspaces" in output
