"""R4.1 — `nini workspace list|add|remove` manage the daemon's project roots.

The service is mocked (respx), so these pin the CLI side of the contract: what is
posted/deleted, what the operator reads when a root is still in use, and the
"service is too old" path (404 = no `/api/workspaces`).
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from test_cli import env_for
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"

ROOTS = {
    "workspace": "/tmp/ws",
    "roots": [
        {
            "id": "abc123def456",
            "path": "/tmp/other-repo",
            "name": "other-repo-abc123de",
            "last_used": "2026-12-04T10:00:00Z",
        }
    ],
}


def invoke(tmp_path: Path, args: list[str]):
    return runner.invoke(app, args, env=env_for(tmp_path, BASE))


# ----------------------------------------------------------------------- list
def test_list_shows_roots_and_marks_the_workspace(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/workspaces").mock(return_value=httpx.Response(200, json=ROOTS))
    result = invoke(tmp_path, ["workspace", "list"])
    assert result.exit_code == 0, result.stdout + result.stderr
    # The workspace itself is not a row: it is the anchor, printed underneath.
    assert "/tmp/other-repo" in result.stdout
    assert "workspace: /tmp/ws" in result.stdout
    assert "abc123def456"[:12] in result.stdout


def test_list_marks_the_root_holding_the_cwd(
    respx_mock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "repo"
    (repo / "sub").mkdir(parents=True)
    monkeypatch.chdir(repo / "sub")
    respx_mock.get(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200,
            json={"workspace": "/tmp/ws", "roots": [{"id": "x", "path": str(repo.resolve())}]},
        )
    )
    result = invoke(tmp_path, ["workspace", "list"])
    assert result.exit_code == 0, result.stdout
    assert "›" in result.stdout


def test_list_on_an_old_service_says_so(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/workspaces").mock(return_value=httpx.Response(404))
    result = invoke(tmp_path, ["workspace", "list"])
    assert result.exit_code == 1
    assert "服务端版本不支持" in result.stdout + result.stderr


def test_list_with_no_roots_explains_how_to_add(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"workspace": "/tmp/ws", "roots": []})
    )
    result = invoke(tmp_path, ["workspace", "list"])
    assert result.exit_code == 0
    assert "nini workspace add" in result.stdout


# ------------------------------------------------------------------------ add
def test_add_posts_the_real_path(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    route = respx_mock.post(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200,
            json={
                "root": {
                    "id": "abc123def456",
                    "path": str(repo.resolve()),
                    "name": "repo-abc123de",
                    "last_used": "2026-12-04T10:00:00Z",
                }
            },
        )
    )
    result = invoke(tmp_path, ["workspace", "add", str(repo)])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[0].request.content)["path"] == str(repo.resolve())
    assert str(repo.resolve()) in result.stdout


def test_add_defaults_to_the_current_directory(
    respx_mock, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    repo = tmp_path / "here"
    repo.mkdir()
    monkeypatch.chdir(repo)
    route = respx_mock.post(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(200, json={"root": {"id": "x", "path": str(repo.resolve())}})
    )
    result = invoke(tmp_path, ["workspace", "add"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[0].request.content)["path"] == str(repo.resolve())


def test_add_rejects_a_missing_directory(respx_mock, tmp_path: Path) -> None:
    result = invoke(tmp_path, ["workspace", "add", str(tmp_path / "nope")])
    assert result.exit_code == 2
    assert "is not a directory" in result.stdout + result.stderr


def test_add_on_an_old_service_says_so(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    respx_mock.post(f"{BASE}/api/workspaces").mock(return_value=httpx.Response(404))
    result = invoke(tmp_path, ["workspace", "add", str(repo)])
    assert result.exit_code == 1
    assert "服务端版本不支持" in result.stdout + result.stderr


# --------------------------------------------------------------------- remove
def test_remove_sends_the_path(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    route = respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "removed": True, "path": str(repo.resolve()), "root": {}}
        )
    )
    result = invoke(tmp_path, ["workspace", "remove", str(repo)])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.calls[0].request.url.params["path"] == str(repo.resolve())
    assert "force" not in route.calls[0].request.url.params
    assert str(repo.resolve()) in result.stdout


def test_remove_refuses_while_sessions_use_the_root(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    sessions = [
        {"id": f"ses_{index}", "title": f"t{index}", "cwd": str(repo)} for index in range(5)
    ]
    respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            409,
            json={
                "code": "root_in_use",
                "message": "5 session(s) still work here",
                "details": {"total": 5, "sessions": sessions},
                "hint": f"nini workspace remove {repo.resolve()} --force",
            },
        )
    )
    result = invoke(tmp_path, ["workspace", "remove", str(repo)])
    out = result.stdout + result.stderr
    assert result.exit_code == 1
    assert "5 个会话" in out
    for index in range(5):
        assert f"ses_{index}" in out
    assert "--force" in out


def test_remove_force_passes_the_flag_and_keeps_sessions(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    route = respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "removed": True, "path": str(repo.resolve()), "root": {}}
        )
    )
    result = invoke(tmp_path, ["workspace", "remove", str(repo), "--force"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.calls[0].request.url.params["force"] == "true"
    assert "会话没有被删除" in result.stdout


def test_remove_explains_the_daemon_workspace(respx_mock, tmp_path: Path) -> None:
    workspace = tmp_path / "ws"
    workspace.mkdir()
    respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            409,
            json={"code": "workspace_not_removable", "message": "it is the workspace"},
        )
    )
    result = invoke(tmp_path, ["workspace", "remove", str(workspace)])
    assert result.exit_code == 1
    assert "不能移除" in result.stdout + result.stderr


def test_remove_is_idempotent_from_the_cli(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    respx_mock.delete(f"{BASE}/api/workspaces").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "removed": False, "path": str(repo.resolve()), "root": None}
        )
    )
    result = invoke(tmp_path, ["workspace", "remove", str(repo)])
    assert result.exit_code == 0
    assert "本来就不在根集合内" in result.stdout


def test_remove_on_an_old_service_says_so(respx_mock, tmp_path: Path) -> None:
    repo = tmp_path / "repo"
    repo.mkdir()
    respx_mock.delete(f"{BASE}/api/workspaces").mock(return_value=httpx.Response(404))
    result = invoke(tmp_path, ["workspace", "remove", str(repo)])
    assert result.exit_code == 1
    assert "服务端版本不支持" in result.stdout + result.stderr
