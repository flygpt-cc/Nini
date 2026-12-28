"""``nini routine``: the CLI half of ``/api/routines``.

A routine is ``{name, schedule, prompt}`` the daemon fires on its own tick loop
(``docs/ROUTINES.md``). The CLI is a thin client: ``--json`` is the route
payload verbatim, ``add`` refuses to send anything without ``--yes``, and the
run ledger is the notice outlet (``nini routine runs ID``).
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.commands.routine_cmd import RUNS_DEFAULT_LIMIT, RUNS_MAX_LIMIT, clamp_limit
from nini_cli.i18n import t
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"


def env_for(tmp_path: Path, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": BASE,
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def routine(**overrides: object) -> dict:
    body: dict = {
        "id": "rtn_abc123",
        "name": "晨间简报",
        "schedule": "0 8 * * *",
        "enabled": True,
        "acknowledged": True,
        "nextFireAt": "2026-12-26T08:00:00+08:00",
        "lastFiredAt": None,
        "lastError": None,
        "prompt": "整理昨天的提交",
    }
    body.update(overrides)
    return body


def run_row(**overrides: object) -> dict:
    body: dict = {
        "firedAt": "2026-12-25T08:00:00+08:00",
        "status": "fired",
        "mode": "prompt",
        "sessionId": "ses_0123456789abcdef",
        "detail": None,
    }
    body.update(overrides)
    return body


# ------------------------------------------------------------------- ls
def test_ls_renders_the_table_and_surfaces_last_error(respx_mock, tmp_path: Path) -> None:
    body = {"items": [routine(lastError="boom: provider down")]}
    respx_mock.get(f"{BASE}/api/routines").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["routine", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    out = result.stdout
    assert "rtn_abc123" in out
    assert "0 8 * * *" in out
    # `ui.note` is stderr-only, so a piped `--json` consumer never sees it.
    assert t("cli.routine.lastError", id="rtn_abc123", error="boom: provider down") in result.stderr


def test_ls_says_so_when_there_are_no_routines(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/routines").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    result = runner.invoke(app, ["routine", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.routine.empty") in result.stdout


def test_ls_json_is_the_payload_verbatim(respx_mock, tmp_path: Path) -> None:
    body = {"items": [routine()], "extra": "kept"}
    respx_mock.get(f"{BASE}/api/routines").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["routine", "ls", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ------------------------------------------------------------------ add
def test_add_without_yes_is_a_usage_error_and_sends_nothing(respx_mock, tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["routine", "add", "简报", "0 8 * * *", "跑一下"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.routine.ackRequired") in result.stderr + result.stdout
    assert not respx_mock.calls, "no request leaves the CLI before the acknowledgement"


def test_add_with_an_empty_name_is_a_usage_error(respx_mock, tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["routine", "add", "  ", "0 8 * * *", "跑一下", "--yes"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.routine.badName") in result.stderr + result.stdout
    assert not respx_mock.calls


def test_add_posts_the_acknowledged_body_and_prints_the_create(respx_mock, tmp_path: Path) -> None:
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
            "--cwd",
            "/tmp/work",
            "--model",
            "prov/m1",
            "--disabled",
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    sent = json.loads(route.calls[-1].request.content)
    assert sent == {
        "name": "晨间简报",
        "schedule": "0 8 * * *",
        "prompt": "整理昨天的提交",
        "enabled": False,
        "acknowledged": True,
        "cwd": "/tmp/work",
        "model": "prov/m1",
    }
    assert "rtn_abc123" in result.stdout


def test_add_json_passes_the_route_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"ok": True, "routine": routine()}
    respx_mock.post(f"{BASE}/api/routines").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(
        app,
        ["routine", "add", "简报", "0 8 * * *", "跑一下", "--yes", "--json"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ------------------------------------------------------- enable / disable
@pytest.mark.parametrize(("verb", "expected"), [("enable", True), ("disable", False)])
def test_enable_and_disable_patch_the_switch(
    respx_mock, tmp_path: Path, verb: str, expected: bool
) -> None:
    route = respx_mock.patch(f"{BASE}/api/routines/rtn_abc123").mock(
        return_value=httpx.Response(200, json={"ok": True, "routine": routine(enabled=expected)})
    )
    result = runner.invoke(app, ["routine", verb, "rtn_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"enabled": expected}
    state = t("cli.routine.on") if expected else t("cli.routine.off")
    assert t("cli.routine.enabled", id="rtn_abc123", state=state) in result.stdout


# ------------------------------------------------------------------ rm
def test_rm_reports_a_missing_id_without_failing(respx_mock, tmp_path: Path) -> None:
    respx_mock.delete(f"{BASE}/api/routines/rtn_gone").mock(
        return_value=httpx.Response(200, json={"ok": True, "removed": False})
    )
    result = runner.invoke(app, ["routine", "rm", "rtn_gone"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.routine.missing", id="rtn_gone") in result.stdout + result.stderr


# ------------------------------------------------------------------ run
def test_run_reports_the_session_it_opened(respx_mock, tmp_path: Path) -> None:
    body = {
        "ok": True,
        "routine": routine(lastFiredAt="2026-12-25T09:00:00+08:00"),
        "sessionId": "ses_0123456789abcdef",
        "error": None,
    }
    respx_mock.post(f"{BASE}/api/routines/rtn_abc123/run").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(app, ["routine", "run", "rtn_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "ses_0123456789abcdef" in result.stdout


def test_a_run_that_did_not_start_exits_one(respx_mock, tmp_path: Path) -> None:
    body = {
        "ok": False,
        "routine": routine(lastError="no agent"),
        "sessionId": None,
        "error": "no agent",
    }
    respx_mock.post(f"{BASE}/api/routines/rtn_abc123/run").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(app, ["routine", "run", "rtn_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert (
        t("cli.routine.fireFailed", id="rtn_abc123", error="no agent")
        in result.stderr + result.stdout
    )


# ------------------------------------------------------------------ runs
def test_runs_clamps_the_limit_and_renders_the_ledger(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.get(f"{BASE}/api/routines/rtn_abc123/runs").mock(
        return_value=httpx.Response(200, json={"items": [run_row()], "total": 1})
    )
    result = runner.invoke(
        app, ["routine", "runs", "rtn_abc123", "--limit", "9999"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert dict(route.calls[-1].request.url.params)["limit"] == str(RUNS_MAX_LIMIT)
    assert "ses_01234567" in result.stdout


def test_runs_without_limit_sends_the_route_default(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.get(f"{BASE}/api/routines/rtn_abc123/runs").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )
    result = runner.invoke(app, ["routine", "runs", "rtn_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert dict(route.calls[-1].request.url.params)["limit"] == str(RUNS_DEFAULT_LIMIT)
    assert t("cli.routine.noRuns", id="rtn_abc123") in result.stdout


def test_clamp_limit_never_leaves_the_store_range() -> None:
    assert clamp_limit(None) == RUNS_DEFAULT_LIMIT
    assert clamp_limit(0) == 1
    assert clamp_limit(10_000) == RUNS_MAX_LIMIT


# ------------------------------------------------------------ transport
def test_a_401_names_the_token_instead_of_printing_an_http_dump(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/routines").mock(
        return_value=httpx.Response(401, json={"detail": "unauthorized"})
    )
    result = runner.invoke(app, ["routine", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.routine.unauthorized") in result.stderr + result.stdout


def test_an_unreachable_daemon_exits_one_and_keeps_stdout_empty(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/routines").mock(side_effect=httpx.ConnectError("nobody home"))
    result = runner.invoke(app, ["routine", "ls", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert result.stdout.strip() == ""
