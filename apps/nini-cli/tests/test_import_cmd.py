"""``nini import opencode`` + the doctor row, against the frozen import contract.

The service side owns the opencode parsing; these tests pin the client half:
what goes on the wire, what a missing route looks like, how progress is reported
(2 s on a TTY, 5 s when piped) and that ``--json`` is machine-readable.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from nini_cli import import_api, ui
from nini_cli.app import app
from nini_cli.commands import import_cmd
from nini_cli.i18n import t
from nini_protocol import PROTOCOL_VERSION
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"

SCAN = {
    "dry_run": True,
    "sessions_imported": 12,
    "sessions_updated": 3,
    "messages_imported": 4321,
    "parts_imported": 5000,
    "sessions_scanned": 15,
    "messages_scanned": 6000,
    "config": {
        "mcp_imported": ["mem0"],
        "mcp_skipped": ["github", "fetch"],
        "model": "volcano/doubao-seed",
        "warnings": ["provider volcano 使用自定义 baseURL，未写入 config.toml"],
    },
    "skipped": [{"session_id": "ses_bad", "reason": "corrupt message json"}],
    "elapsed_ms": 1234,
    "sessions": [
        {
            "id": "ses_abc123",
            "title": "Refactor the import engine",
            "directory": str(Path.home() / "nini"),
            "created_at": "2026-12-01T09:30:00Z",
            "message_count": 42,
            "imported": False,
        },
        {
            "id": "ses_def456",
            "title": "Long conversation",
            "directory": str(Path.home() / "work" / "example" / "cases" / "leno"),
            "created_at": "2026-11-20T08:00:00Z",
            "message_count": 900,
            "imported": True,
        },
    ],
}

REPORT = {
    "dry_run": False,
    "sessions_imported": 12,
    "sessions_updated": 3,
    "messages_imported": 4321,
    "parts_imported": 5000,
    "config": {"mcp_imported": ["mem0"], "mcp_skipped": [], "model": None, "warnings": []},
    "skipped": [],
    "elapsed_ms": 61000,
}

STATUS = {
    "last_run_at": "2026-12-02T10:00:00Z",
    "cursor": "ses_zzz",
    "counts": {"sessions": 655, "messages": 104000},
}


def env_for(tmp_path: Path, base: str = BASE, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
        # Mocked routes only; auto-start has its own module of tests.
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def invoke(tmp_path: Path, args: list[str], base: str = BASE, **extra: str):
    return runner.invoke(app, args, env=env_for(tmp_path, base, **extra))


def mock_scan(respx_mock, payload: dict | None = None):
    return respx_mock.post(f"{BASE}/api/import/opencode").mock(
        return_value=httpx.Response(200, json=payload if payload is not None else SCAN)
    )


def sent_body(route) -> dict:
    return json.loads(route.calls[0].request.content)


# ------------------------------------------------------------------- surface


def test_import_group_exposes_opencode(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["import", "--help"])
    assert result.exit_code == 0, result.stdout
    assert "opencode" in result.stdout


def test_opencode_help_lists_every_flag(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["import", "opencode", "--help"])
    assert result.exit_code == 0, result.stdout
    for flag in ("--dry-run", "--since", "--session", "--no-config", "--json"):
        assert flag in result.stdout


# ------------------------------------------------------------------- dry run


def test_dry_run_prints_counts_and_writes_nothing(respx_mock, tmp_path: Path) -> None:
    route = mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "扫描结果" in result.stdout
    assert "dry run" in result.stdout
    assert "12" in result.stdout and "4321" in result.stdout
    assert sent_body(route) == {"dry_run": True, "include_config": True}
    # Nothing but the one scan request: no status polling for a dry run.
    assert len(route.calls) == 1


def test_dry_run_lists_remote_mcp_and_manual_model_key(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run"])
    assert result.exit_code == 0, result.stdout
    assert "跳过的 MCP 连接器" in result.stdout
    assert "github" in result.stdout and "fetch" in result.stdout
    assert "stdio" in result.stdout
    assert "volcano/doubao-seed" in result.stdout
    assert "auth.json" in result.stdout  # the key is never migrated, only reported


def test_dry_run_prints_session_preview_with_paths(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run"])
    assert result.exit_code == 0, result.stdout
    assert "Refactor the import engine" in result.stdout
    assert "ses_abc123" in result.stdout
    assert "~/nini" in result.stdout  # home directory is shortened (§6 privacy)


def test_dry_run_renders_skipped_sessions(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run"])
    assert result.exit_code == 0, result.stdout
    assert "ses_bad" in result.stdout
    assert "corrupt message json" in result.stdout


def test_dry_run_json_is_structured(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run", "--json"])
    assert result.exit_code == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["dry_run"] is True
    assert payload["sessions_imported"] == 12
    assert payload["config"]["mcp_skipped"] == ["github", "fetch"]
    assert payload["sessions"][0]["id"] == "ses_abc123"
    assert payload["skipped"][0]["reason"] == "corrupt message json"


# ------------------------------------------------------------------- filters


def test_since_and_session_filters_are_forwarded(respx_mock, tmp_path: Path) -> None:
    route = mock_scan(respx_mock)
    result = invoke(
        tmp_path,
        [
            "import",
            "opencode",
            "--dry-run",
            "--since",
            "2026-11-01",
            "--session",
            "ses_a",
            "--session",
            "ses_b",
        ],
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert sent_body(route) == {
        "dry_run": True,
        "include_config": True,
        "since": "2026-11-01",
        "session_ids": ["ses_a", "ses_b"],
    }


def test_invalid_since_is_rejected_before_any_request(tmp_path: Path) -> None:
    # No route is mocked: reaching the network would raise, so exit 2 proves the
    # argument is validated locally.
    result = invoke(tmp_path, ["import", "opencode", "--dry-run", "--since", "11/01/2026"])
    assert result.exit_code == 2
    output = result.stdout + result.stderr
    assert "YYYY-MM-DD" in output


def test_no_config_disables_the_config_half(respx_mock, tmp_path: Path) -> None:
    route = mock_scan(respx_mock)
    result = invoke(tmp_path, ["import", "opencode", "--dry-run", "--no-config"])
    assert result.exit_code == 0, result.stdout
    assert sent_body(route)["include_config"] is False


def test_relink_sends_the_flag_and_renders_backfill_counts(
    respx_mock, tmp_path: Path
) -> None:
    payload = {
        "dry_run": False,
        "relink": True,
        "sessions_scanned": 766,
        "subagent_sessions": 646,
        "root_sessions": 107,
        "relinked": 646,
        "unchanged": 0,
        "matched": 753,
        "roots": 107,
        "unmatched": 13,
        "orphaned_parents": 0,
        "elapsed_ms": 160,
        "sessions": [],
    }
    route = respx_mock.post(f"{BASE}/api/import/opencode").mock(
        return_value=httpx.Response(200, json=payload)
    )
    result = invoke(tmp_path, ["import", "opencode", "--relink"])
    assert result.exit_code == 0, result.stdout + result.stderr
    body = sent_body(route)
    assert body["relink"] is True and body["dry_run"] is False
    output = result.stdout
    assert "646" in output and "107" in output and "13" in output


# --------------------------------------------------------------- unsupported


def test_missing_route_exits_2_with_upgrade_hint(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/import/opencode").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    result = invoke(tmp_path, ["import", "opencode"])
    assert result.exit_code == 2
    output = result.stdout + result.stderr
    assert "不支持导入" in output
    assert "升级" in output


def test_501_is_also_treated_as_unsupported(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/import/opencode").mock(
        return_value=httpx.Response(501, json={"detail": "not implemented"})
    )
    result = invoke(tmp_path, ["import", "opencode", "--dry-run"])
    assert result.exit_code == 2
    assert "不支持导入" in result.stdout + result.stderr


def test_service_unreachable_exits_1(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["import", "opencode"], base="http://127.0.0.1:1")
    assert result.exit_code == 1
    assert "nini serve" in result.stdout + result.stderr


def test_500_surfaces_the_service_message(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/import/opencode").mock(
        return_value=httpx.Response(500, json={"detail": "opencode.db is locked"})
    )
    result = invoke(tmp_path, ["import", "opencode"])
    assert result.exit_code == 1
    assert "opencode.db is locked" in result.stdout + result.stderr


# ------------------------------------------------------------------- import


def test_import_prints_report_table_and_ok_line(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock, REPORT)
    result = invoke(tmp_path, ["import", "opencode"])
    assert result.exit_code == 0, result.stdout + result.stderr
    for label in ("新增会话", "更新会话", "新增消息", "跳过会话", "耗时"):
        assert label in result.stdout
    assert (
        t(
            "cli.import.complete",
            sessions=12,
            updated=3,
            messages=4321,
            parts=5000,
            elapsed="1m01.0s",
        )
        in result.stdout
    )
    assert "1m01.0s" in result.stdout


def test_second_import_reports_zero_new_and_is_idempotent(respx_mock, tmp_path: Path) -> None:
    repeat = dict(
        REPORT, sessions_imported=0, sessions_updated=15, messages_imported=0, parts_imported=0
    )
    mock_scan(respx_mock, repeat)
    result = invoke(tmp_path, ["import", "opencode"])
    assert result.exit_code == 0, result.stdout
    assert "幂等" in result.stdout
    assert (
        t(
            "cli.import.complete",
            sessions=0,
            updated=15,
            messages=0,
            parts=0,
            elapsed="1m01.0s",
        )
        in result.stdout
    )


def test_import_json_is_a_single_document(respx_mock, tmp_path: Path) -> None:
    mock_scan(respx_mock, REPORT)
    result = invoke(tmp_path, ["import", "opencode", "--json"])
    assert result.exit_code == 0, result.stderr
    payload = json.loads(result.stdout)
    assert payload["sessions_imported"] == 12
    assert payload["elapsed_ms"] == 61000
    assert payload["config"]["mcp_imported"] == ["mem0"]


# ------------------------------------------------------------------ progress


def test_progress_interval_defaults_5s_when_piped(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.delenv(import_cmd.PROGRESS_INTERVAL_ENV, raising=False)
    monkeypatch.setattr(ui, "stdout_is_tty", lambda: False)
    assert import_cmd.progress_interval() == 5.0


def test_progress_interval_is_2s_on_a_tty(monkeypatch) -> None:
    monkeypatch.delenv(import_cmd.PROGRESS_INTERVAL_ENV, raising=False)
    monkeypatch.setattr(ui, "stdout_is_tty", lambda: True)
    assert import_cmd.progress_interval() == 2.0


def test_progress_interval_env_override(monkeypatch) -> None:
    monkeypatch.setenv(import_cmd.PROGRESS_INTERVAL_ENV, "0.05")
    assert import_cmd.progress_interval() == 0.05
    monkeypatch.setenv(import_cmd.PROGRESS_INTERVAL_ENV, "nonsense")
    monkeypatch.setattr(ui, "stdout_is_tty", lambda: False)
    assert import_cmd.progress_interval() == 5.0


def test_progress_ticks_are_printed_while_importing(respx_mock, tmp_path: Path) -> None:
    async def slow_import(request: httpx.Request) -> httpx.Response:
        await asyncio.sleep(0.15)
        return httpx.Response(200, json=REPORT)

    respx_mock.post(f"{BASE}/api/import/opencode").mock(side_effect=slow_import)
    respx_mock.get(f"{BASE}/api/import/opencode/status").mock(
        return_value=httpx.Response(200, json=STATUS)
    )
    result = invoke(
        tmp_path,
        ["import", "opencode"],
        **{import_cmd.PROGRESS_INTERVAL_ENV: "0.03"},
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "已处理 655 个会话" in result.stdout
    assert "104000 条消息" in result.stdout
    # Non-TTY: one appended line per tick, never an in-place rewrite.
    assert "\r" not in result.stdout
    assert t("import.done.title") in result.stdout


def test_progress_line_rewrites_on_a_tty() -> None:
    import io

    stream = io.StringIO()
    line = import_cmd.ProgressLine(stream, rewrite=True)
    line({"counts": {"sessions": 3, "messages": 120}})
    line({"counts": {"sessions": 9, "messages": 300}})
    line.finish()
    written = stream.getvalue()
    assert written.startswith("\r  已处理 3 个会话 · 120 条消息")
    assert written.count("\r") == 2
    assert written.endswith("\n")  # finish clears the line for the report table


def test_watch_progress_survives_a_failed_probe(monkeypatch) -> None:
    """A dead status route must not abort an import; ticks are best effort."""
    from nini_cli.config import Config

    async def fake_status(cfg, *, timeout=5.0):
        return None

    monkeypatch.setattr(import_api, "status", fake_status)

    async def _run() -> list[dict]:
        ticks: list[dict] = []
        stop = asyncio.Event()
        task = asyncio.ensure_future(
            import_api.watch_progress(
                Config(service_url=BASE), ticks.append, interval=0.01, stop=stop
            )
        )
        await asyncio.sleep(0.05)
        stop.set()
        await task
        return ticks

    assert asyncio.run(_run()) == []


# ------------------------------------------------------------- normalisation


def test_report_tolerates_a_minimal_payload() -> None:
    report = import_api.Report.from_payload({})
    assert report.sessions_imported == 0
    assert report.mcp_skipped == []
    assert report.to_json()["config"]["model"] is None


def test_report_accepts_mcp_entries_as_objects() -> None:
    report = import_api.Report.from_payload(
        {"config": {"mcp_imported": [{"name": "mem0"}], "mcp_skipped": [{"name": "github"}]}}
    )
    assert report.mcp_imported == ["mem0"]
    assert report.mcp_skipped == ["github"]


# -------------------------------------------------------------------- doctor


def _doctor_env(tmp_path: Path, db: Path) -> dict[str, str]:
    token_file = tmp_path / "token"
    token_file.write_text("secret\n", encoding="utf-8")
    token_file.chmod(0o600)
    return env_for(tmp_path, BASE, NINI_OPENCODE_DB=str(db))


def _mock_doctor(respx_mock) -> None:
    respx_mock.get(f"{BASE}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "1.0"}
        )
    )
    respx_mock.get(f"{BASE}/api/info").mock(
        return_value=httpx.Response(
            200, json={"protocol": PROTOCOL_VERSION, "workspace": "/tmp", "capabilities": []}
        )
    )
    respx_mock.get(f"{BASE}/api/relay/status").mock(
        return_value=httpx.Response(200, json={"enabled": False, "connected": False})
    )


def test_doctor_reports_last_import_time(respx_mock, tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    db.write_bytes(b"x" * 2048)
    _mock_doctor(respx_mock)
    respx_mock.get(f"{BASE}/api/import/opencode/status").mock(
        return_value=httpx.Response(200, json=STATUS)
    )
    result = runner.invoke(app, ["doctor"], env=_doctor_env(tmp_path, db))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "opencode import" in result.stdout
    assert "2 KiB" in result.stdout
    assert "655 会话" in result.stdout


def test_doctor_reports_missing_opencode_db_without_failing(respx_mock, tmp_path: Path) -> None:
    _mock_doctor(respx_mock)
    result = runner.invoke(app, ["doctor"], env=_doctor_env(tmp_path, tmp_path / "nope.db"))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "无历史可导入" in result.stdout


def test_doctor_marks_an_old_service_as_unsupported(respx_mock, tmp_path: Path) -> None:
    db = tmp_path / "opencode.db"
    db.write_bytes(b"x")
    _mock_doctor(respx_mock)
    respx_mock.get(f"{BASE}/api/import/opencode/status").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    result = runner.invoke(app, ["doctor"], env=_doctor_env(tmp_path, db))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "不支持导入" in result.stdout
