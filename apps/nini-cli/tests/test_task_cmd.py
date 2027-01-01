"""``nini task``: the CLI half of ``/api/tasks``.

The CLI is a thin client: ``--json`` is the route payload verbatim, usage
errors (empty goal, illegal ``--acceptance`` JSON, unknown ``--action``) exit
``2`` before a request leaves the process, and every transport failure exits
``1`` with the same copy ``nini routine`` uses.
"""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.commands.task_cmd import ALLOWED_ACTIONS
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


def task(**overrides: object) -> dict:
    body: dict = {
        "id": "tsk_abc123",
        "title": "修 CI",
        "goal": "修好 CI 里红的用例",
        "project_id": "prj_1",
        "cwd": "/tmp/repo",
        "base_ref": "main",
        "delivery_mode": "worktree",
        "isolation": "worktree",
        "status": "executing",
        "phase": "execute",
        "blocked_from": None,
        "revert_reason": None,
        "total_tokens_used": 1200,
        "created_at": "2026-12-30T08:00:00+00:00",
        "updated_at": "2026-12-30T08:05:00+00:00",
    }
    body.update(overrides)
    return body


def run_row(**overrides: object) -> dict:
    body: dict = {
        "id": "run_1",
        "task_id": "tsk_abc123",
        "attempt": 1,
        "role": "execute",
        "status": "finished",
        "session_id": "ses_0123456789abcdef",
        "tokens_in": 100,
        "tokens_out": 40,
        "started_at": "2026-12-30T08:01:00+00:00",
    }
    body.update(overrides)
    return body


def verification(**overrides: object) -> dict:
    body: dict = {
        "id": "ver_1",
        "task_id": "tsk_abc123",
        "attempt": 1,
        "verdict": "fail",
        "scope": "task_verify",
        "final": True,
        "summary": "pytest 红了 2 条",
        "created_at": "2026-12-30T08:04:00+00:00",
    }
    body.update(overrides)
    return body


def artifact(**overrides: object) -> dict:
    body: dict = {
        "id": "art_1",
        "task_id": "tsk_abc123",
        "kind": "log",
        "path": "/tmp/artifacts/tsk_abc123/verify.log",
        "bytes": 2048,
        "created_at": "2026-12-30T08:04:30+00:00",
    }
    body.update(overrides)
    return body


# --------------------------------------------------------------------- ls
def test_ls_renders_the_table(respx_mock, tmp_path: Path) -> None:
    body = {"items": [task()], "total": 1}
    respx_mock.get(f"{BASE}/api/tasks").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "tsk_abc123" in result.stdout
    assert "executing" in result.stdout
    assert "修 CI" in result.stdout


def test_ls_says_so_when_there_are_no_tasks(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/tasks").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )
    result = runner.invoke(app, ["task", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.task.empty") in result.stdout


def test_ls_sends_status_and_project_filters(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.get(f"{BASE}/api/tasks").mock(
        return_value=httpx.Response(200, json={"items": [], "total": 0})
    )
    result = runner.invoke(
        app,
        ["task", "ls", "--status", "needs_human", "--project", "prj_1"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    params = dict(route.calls[-1].request.url.params)
    assert params == {"status": "needs_human", "project_id": "prj_1"}


def test_ls_json_is_the_payload_verbatim(respx_mock, tmp_path: Path) -> None:
    body = {"items": [task()], "total": 1, "extra": "kept"}
    respx_mock.get(f"{BASE}/api/tasks").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "ls", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# -------------------------------------------------------------------- new
def test_new_posts_the_contract_body_and_prints_the_task(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks").mock(
        return_value=httpx.Response(200, json={"task": task(status="planning")})
    )
    result = runner.invoke(
        app,
        [
            "task",
            "new",
            "修好 CI 里红的用例",
            "--title",
            "修 CI",
            "--cwd",
            "/tmp/repo",
            "--isolation",
            "worktree",
            "--delivery-mode",
            "worktree",
            "--base-ref",
            "main",
            "--acceptance",
            '{"checks": ["pytest -q"]}',
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    sent = json.loads(route.calls[-1].request.content)
    assert sent == {
        "goal": "修好 CI 里红的用例",
        "auto_start": True,
        "title": "修 CI",
        "cwd": "/tmp/repo",
        "isolation": "worktree",
        "delivery_mode": "worktree",
        "base_ref": "main",
        "acceptance": {"checks": ["pytest -q"]},
    }
    assert "tsk_abc123" in result.stdout
    assert "planning" in result.stdout


def test_new_reads_acceptance_from_a_file(respx_mock, tmp_path: Path) -> None:
    contract = tmp_path / "acceptance.json"
    contract.write_text(json.dumps({"checks": ["ruff check"]}), encoding="utf-8")
    route = respx_mock.post(f"{BASE}/api/tasks").mock(
        return_value=httpx.Response(200, json={"task": task()})
    )
    result = runner.invoke(
        app,
        ["task", "new", "跑 ruff", "--acceptance", f"@{contract}", "--no-start"],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    sent = json.loads(route.calls[-1].request.content)
    assert sent["acceptance"] == {"checks": ["ruff check"]}
    assert sent["auto_start"] is False


def test_new_with_an_empty_goal_is_a_usage_error(respx_mock, tmp_path: Path) -> None:
    result = runner.invoke(app, ["task", "new", "  "], env=env_for(tmp_path))
    assert result.exit_code == 2
    assert t("cli.task.badGoal") in result.stdout + result.stderr
    assert not respx_mock.calls


@pytest.mark.parametrize("value", ["bogus", "shared-ish"])
def test_new_rejects_an_unknown_isolation(respx_mock, tmp_path: Path, value: str) -> None:
    result = runner.invoke(
        app, ["task", "new", "做点事", "--isolation", value], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.task.badIsolation") in result.stdout + result.stderr
    assert not respx_mock.calls


@pytest.mark.parametrize("value", ["bogus", "patch"])
def test_new_rejects_an_unknown_delivery_mode(respx_mock, tmp_path: Path, value: str) -> None:
    result = runner.invoke(
        app, ["task", "new", "做点事", "--delivery-mode", value], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.task.badDeliveryMode") in result.stdout + result.stderr
    assert not respx_mock.calls


@pytest.mark.parametrize("raw", ["not-json", "[]", '"text"', "@does-not-exist.json"])
def test_new_rejects_a_bad_acceptance(respx_mock, tmp_path: Path, raw: str) -> None:
    result = runner.invoke(
        app, ["task", "new", "做点事", "--acceptance", raw], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert "--acceptance" in result.stdout + result.stderr
    assert not respx_mock.calls


def test_new_json_passes_the_route_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"task": task()}
    respx_mock.post(f"{BASE}/api/tasks").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "new", "做点事", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ------------------------------------------------------------------- show
def test_show_renders_the_task_and_its_recent_records(respx_mock, tmp_path: Path) -> None:
    body = {
        "task": task(status="needs_human", blocked_from="verifying"),
        "runs": [run_row()],
        "verifications": [verification()],
        "artifacts": [artifact()],
        "worktrees": [],
        "role_decisions": [],
        "audit": [],
    }
    respx_mock.get(f"{BASE}/api/tasks/tsk_abc123").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "show", "tsk_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    out = result.stdout
    assert "tsk_abc123" in out
    assert "needs_human" in out
    assert "verifying" in out  # blocked_from surfaced
    assert "ses_01234567" in out
    assert "pytest 红了 2 条" in out
    assert "/tmp/artifacts/tsk_abc123/verify.log" in out


def test_show_json_is_the_full_detail(respx_mock, tmp_path: Path) -> None:
    body = {
        "task": task(),
        "runs": [run_row()],
        "verifications": [verification()],
        "artifacts": [artifact()],
        "worktrees": [],
        "role_decisions": [],
        "audit": [{"id": 1, "type": "task.created"}],
    }
    respx_mock.get(f"{BASE}/api/tasks/tsk_abc123").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "show", "tsk_abc123", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ---------------------------------------------------------- cancel / retry
def test_cancel_posts_the_reason(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/cancel").mock(
        return_value=httpx.Response(200, json={"task": task(status="cancelled")})
    )
    result = runner.invoke(
        app, ["task", "cancel", "tsk_abc123", "--reason", "不需要了"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"reason": "不需要了"}
    assert "cancelled" in result.stdout


def test_cancel_without_reason_sends_no_body_field(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/cancel").mock(
        return_value=httpx.Response(200, json={"task": task(status="cancelled")})
    )
    result = runner.invoke(app, ["task", "cancel", "tsk_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.calls[-1].request.content == b""


def test_cancel_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"task": task(status="cancelled")}
    respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/cancel").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(app, ["task", "cancel", "tsk_abc123", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


def test_retry_posts_the_reason(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/retry").mock(
        return_value=httpx.Response(200, json={"task": task(status="executing")})
    )
    result = runner.invoke(
        app, ["task", "retry", "tsk_abc123", "--reason", "再试一次"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"reason": "再试一次"}
    assert "executing" in result.stdout


# ----------------------------------------------------------------- approve
def test_approve_defaults_to_the_approve_action(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/approve").mock(
        return_value=httpx.Response(200, json={"task": task(status="executing")})
    )
    result = runner.invoke(app, ["task", "approve", "tsk_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"action": "approve"}


def test_approve_sends_the_compound_action_and_reason(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/approve").mock(
        return_value=httpx.Response(200, json={"task": task(status="executing")})
    )
    result = runner.invoke(
        app,
        [
            "task",
            "approve",
            "tsk_abc123",
            "--action",
            "extend_budget+retry_new_attempt",
            "--reason",
            "加预算重跑",
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {
        "action": "extend_budget+retry_new_attempt",
        "reason": "加预算重跑",
    }
    assert "extend_budget+retry_new_attempt" in result.stdout


def test_approve_rejects_an_unknown_action_as_a_usage_error(respx_mock, tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["task", "approve", "tsk_abc123", "--action", "yolo"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert (
        t("cli.task.badAction", detail="yolo", choices=" | ".join(ALLOWED_ACTIONS))
        in result.stdout + result.stderr
    )
    assert not respx_mock.calls


def test_approve_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"task": task(status="executing")}
    respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/approve").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(app, ["task", "approve", "tsk_abc123", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ------------------------------------------------------------------ reject
def test_reject_posts_the_reason(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/reject").mock(
        return_value=httpx.Response(200, json={"task": task(status="failed")})
    )
    result = runner.invoke(
        app, ["task", "reject", "tsk_abc123", "--reason", "方向不对"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"reason": "方向不对"}
    assert "failed" in result.stdout


# ----------------------------------------------------------- extend-budget
def test_extend_budget_posts_tokens_seconds_and_action(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/extend-budget").mock(
        return_value=httpx.Response(200, json={"task": task(status="executing")})
    )
    result = runner.invoke(
        app,
        [
            "task",
            "extend-budget",
            "tsk_abc123",
            "--tokens",
            "50000",
            "--seconds",
            "600",
            "--action",
            "retry_new_attempt",
        ],
        env=env_for(tmp_path),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {
        "tokens": 50000,
        "seconds": 600,
        "action": "retry_new_attempt",
    }


@pytest.mark.parametrize("flag", ["--tokens", "--seconds"])
@pytest.mark.parametrize("value", ["0", "-5"])
def test_extend_budget_rejects_a_non_positive_budget(
    respx_mock, tmp_path: Path, flag: str, value: str
) -> None:
    result = runner.invoke(
        app, ["task", "extend-budget", "tsk_abc123", flag, value], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.task.badBudget") in result.stdout + result.stderr
    assert not respx_mock.calls


# ------------------------------------------------------------------- merge
def test_merge_posts_to_approve_merge_with_the_reason(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/approve-merge").mock(
        return_value=httpx.Response(200, json={"task": task(status="passed")})
    )
    result = runner.invoke(
        app, ["task", "merge", "tsk_abc123", "--reason", "看过了"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(route.calls[-1].request.content) == {"reason": "看过了"}
    assert "passed" in result.stdout


def test_merge_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"task": task(status="passed")}
    respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/approve-merge").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(app, ["task", "merge", "tsk_abc123", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ----------------------------------------------------------------- cleanup
def cleanup_body(**overrides: object) -> dict:
    body: dict = {
        "removed": ["wt_1", "wt_2"],
        "skipped": ["wt_3"],
        "bytes_freed": 3 * 1024 * 1024,
        "orphan_dirs": ["/tmp/worktrees/wt_orphan"],
    }
    body.update(overrides)
    return body


def test_cleanup_of_one_task_uses_the_task_route(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/cleanup").mock(
        return_value=httpx.Response(200, json=cleanup_body())
    )
    result = runner.invoke(app, ["task", "cleanup", "tsk_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.called
    out = result.stdout + result.stderr
    assert "2" in result.stdout  # removed
    assert "3.0 MB" in result.stdout
    assert t("cli.task.orphans", dirs="/tmp/worktrees/wt_orphan") in out


def test_cleanup_without_id_sweeps_every_task(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.post(f"{BASE}/api/tasks/cleanup").mock(
        return_value=httpx.Response(200, json=cleanup_body(orphan_dirs=[]))
    )
    result = runner.invoke(app, ["task", "cleanup"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.called
    assert t("cli.task.orphans", dirs="x") not in result.stdout + result.stderr


def test_cleanup_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = cleanup_body()
    respx_mock.post(f"{BASE}/api/tasks/cleanup").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "cleanup", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ---------------------------------------------------------------- snapshot
def test_snapshot_sends_the_since_seq_and_renders_the_board(respx_mock, tmp_path: Path) -> None:
    body = {
        "tasks": [task()],
        "events": [{"seq": 8, "task_id": "tsk_abc123", "type": "task.updated"}],
        "latest_task_seq": 8,
    }
    route = respx_mock.get(f"{BASE}/api/tasks/snapshot").mock(
        return_value=httpx.Response(200, json=body)
    )
    result = runner.invoke(
        app, ["task", "snapshot", "--since-task-seq", "7"], env=env_for(tmp_path)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert dict(route.calls[-1].request.url.params) == {"since_task_seq": "7"}
    assert "1" in result.stdout  # one task
    assert t("cli.task.snapshot", tasks=1, events=1, seq=8) in result.stdout
    assert "tsk_abc123" in result.stdout


def test_snapshot_flags_resync_required(respx_mock, tmp_path: Path) -> None:
    body = {"tasks": [], "events": [], "latest_task_seq": 3, "resync_required": True}
    respx_mock.get(f"{BASE}/api/tasks/snapshot").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "snapshot"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.task.resyncRequired") in result.stdout + result.stderr


def test_snapshot_rejects_a_negative_seq(respx_mock, tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["task", "snapshot", "--since-task-seq", "-1"], env=env_for(tmp_path)
    )
    assert result.exit_code == 2
    assert t("cli.task.badSeq") in result.stdout + result.stderr
    assert not respx_mock.calls


def test_snapshot_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"tasks": [task()], "events": [], "latest_task_seq": 3, "extra": "kept"}
    respx_mock.get(f"{BASE}/api/tasks/snapshot").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "snapshot", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# ------------------------------------------------------------------- roles
def test_roles_renders_the_routing_table(respx_mock, tmp_path: Path) -> None:
    body = {
        "enabled": True,
        "roles": {
            "plan": "prov/strong",
            "execute": "prov/fast",
            "verify": None,
            "escalate": "prov/strong",
        },
    }
    respx_mock.get(f"{BASE}/api/roles/config").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "roles"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.task.rolesState", state=t("cli.task.rolesOn")) in result.stdout
    assert "prov/fast" in result.stdout
    assert "verify" in result.stdout


def test_roles_says_so_when_nothing_is_configured(respx_mock, tmp_path: Path) -> None:
    body = {"enabled": False, "roles": {}}
    respx_mock.get(f"{BASE}/api/roles/config").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "roles"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.task.rolesState", state=t("cli.task.rolesOff")) in result.stdout
    assert t("cli.task.noRoles") in result.stdout


def test_roles_json_passes_the_payload_through(respx_mock, tmp_path: Path) -> None:
    body = {"enabled": True, "roles": {"plan": "prov/strong"}, "redacted": True}
    respx_mock.get(f"{BASE}/api/roles/config").mock(return_value=httpx.Response(200, json=body))
    result = runner.invoke(app, ["task", "roles", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(result.stdout) == body


# --------------------------------------------------------------- transport
def test_a_401_names_the_token_instead_of_printing_an_http_dump(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/tasks").mock(
        return_value=httpx.Response(401, json={"detail": "unauthorized"})
    )
    result = runner.invoke(app, ["task", "ls"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.task.unauthorized") in result.stderr + result.stdout


def test_an_http_error_exits_one_with_the_detail(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/tasks/tsk_abc123/cancel").mock(
        return_value=httpx.Response(409, json={"detail": "invalid task transition"})
    )
    result = runner.invoke(app, ["task", "cancel", "tsk_abc123"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.task.failed", status=409, detail="invalid task transition") in (
        result.stderr + result.stdout
    )


def test_an_unreachable_daemon_exits_one_and_keeps_stdout_empty(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/tasks").mock(side_effect=httpx.ConnectError("nobody home"))
    result = runner.invoke(app, ["task", "ls", "--json"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert result.stdout.strip() == ""
