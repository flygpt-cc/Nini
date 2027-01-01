"""`nini routine add --task-mode`: the CLI half of task-mode routines."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"


def env_for(tmp_path: Path) -> dict[str, str]:
    return {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": BASE,
        "NINI_NO_AUTO_START": "1",
    }


def routine(**overrides: object) -> dict:
    body: dict = {
        "id": "rtn_abc123",
        "name": "晨间简报",
        "schedule": "0 8 * * *",
        "enabled": True,
        "acknowledged": True,
        "taskMode": True,
        "lastTaskId": None,
        "nextFireAt": "2026-12-26T08:00:00+08:00",
        "lastFiredAt": None,
        "lastError": None,
        "prompt": "整理昨天的提交",
    }
    body.update(overrides)
    return body


def test_add_task_mode_sends_task_mode_true(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/routines").mock(
        return_value=httpx.Response(200, json={"ok": True, "routine": routine()})
    )
    result = runner.invoke(
        app,
        [
            "routine",
            "add",
            "晨间简报",
            "0 8 * * *",
            "整理昨天的提交",
            "--yes",
            "--task-mode",
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    sent = json.loads(route.calls[-1].request.content)
    assert sent["task_mode"] is True
    assert sent["acknowledged"] is True


def test_add_without_task_mode_omits_the_field(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/routines").mock(
        return_value=httpx.Response(200, json={"ok": True, "routine": routine(taskMode=False)})
    )
    result = runner.invoke(
        app,
        ["routine", "add", "简报", "0 8 * * *", "跑一下", "--yes"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    sent = json.loads(route.calls[-1].request.content)
    assert "task_mode" not in sent
