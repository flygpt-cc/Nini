"""CLI behaviour: REST via respx, events via a fake WS server."""

from __future__ import annotations

import json
import socket
import stat
from importlib.metadata import version as metadata_version
from pathlib import Path
from typing import Any

import httpx
import nini_cli
import pytest
from nini_cli import ui
from nini_cli.app import app
from nini_cli.config import DEFAULT_RELAY_URL
from nini_cli.i18n import t
from nini_protocol import PROTOCOL_VERSION
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()

SESSION: dict[str, Any] = {
    "id": "ses_1",
    "title": "hello",
    "cwd": "/w",
    "model": "m1",
    "status": "idle",
    "created_at": "2026-12-02T04:00:00.000Z",
    "updated_at": "2026-12-02T04:01:00.000Z",
}


def env_for(tmp_path: Path, base: str = "https://svc.test", **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
        # These tests pin the HTTP contract against mocked routes; auto-start
        # itself is covered in tests/test_service_boot.py, never by spawning a
        # real daemon from here.
        "NINI_NO_AUTO_START": "1",
    }
    env.update(extra)
    return env


def event(
    seq: int,
    type_: str,
    session: str | None = "ses_1",
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    return {
        "v": 1,
        "seq": seq,
        "ts": "2026-12-02T04:00:00.000Z",
        "type": type_,
        "session": session,
        "data": data or {},
    }


def turn_events(text: str = "nini stub: hello", permission: bool = False) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []

    def add(type_: str, data: dict[str, Any]) -> None:
        events.append(event(len(events) + 1, type_, data=data))

    add("message.created", {"message": {"id": "msg_user", "session": "ses_1", "role": "user"}})
    # The service echoes the user's part; the CLI must not print it a second time.
    add(
        "part.updated",
        {
            "message_id": "msg_user",
            "part": {"id": "prt_user", "message_id": "msg_user", "type": "text", "text": "hi"},
        },
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "running"}})
    add("message.created", {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}})
    if permission:
        add(
            "permission.requested",
            {
                "request": {
                    "id": "perm_1",
                    "session": "ses_1",
                    "message_id": "msg_a",
                    "tool": "bash",
                    "title": "ls -la",
                    "payload": {"cmd": "ls -la"},
                }
            },
        )
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": text[:6]})
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": text[6:]})
    add(
        "message.completed",
        {"message_id": "msg_a", "usage": {"input_tokens": 5, "output_tokens": 7}},
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "idle"}})
    return events


def mock_status(respx_mock, base: str) -> None:
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={
                "server_id": "srv_1",
                "name": "nini-service",
                "version": "0.1.0",
                "protocol": PROTOCOL_VERSION,
                "workspace": "/w",
                "capabilities": ["sessions"],
            },
        )
    )


def mock_relay_status(respx_mock, base: str, **fields: Any) -> None:
    payload = {
        "enabled": False,
        "connected": False,
        "relay_url": None,
        "machine_id": "mac-1",
        "paired_clients": 0,
    }
    payload.update(fields)
    respx_mock.get(f"{base}/api/relay/status").mock(return_value=httpx.Response(200, json=payload))


def mock_session_run(respx_mock, base: str, prompt_id: str = "msg_user") -> None:
    respx_mock.get(f"{base}/api/sessions/ses_1").mock(
        return_value=httpx.Response(200, json=SESSION)
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 40})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": prompt_id})
    )


def permission_late_events(
    requests: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """The real agent order: the message completes, *then* the tool asks for approval.

    Every permission request is followed by a ``$gate`` so the tail of the turn
    is only sent once the CLI actually POSTed a decision.
    """
    requests = requests or [
        {
            "id": "perm_1",
            "tool": "write",
            "title": "write: hello.txt",
            "payload": {"path": "hello.txt", "content": "hi"},
        }
    ]
    events: list[dict[str, Any]] = []

    def add(type_: str, data: dict[str, Any]) -> None:
        events.append(event(len(events) + 1, type_, data=data))

    add("message.created", {"message": {"id": "msg_a", "session": "ses_1", "role": "assistant"}})
    add("part.delta", {"message_id": "msg_a", "part_id": "prt_1", "delta": "working"})
    add(
        "message.completed",
        {"message_id": "msg_a", "usage": {"input_tokens": 3, "output_tokens": 4}},
    )
    for request in requests:
        payload = {"request": {"session": "ses_1", "message_id": "msg_a", **request}}
        add("permission.requested", payload)
        events.append({"$gate": True})
    add("tool.result", {"message_id": "msg_a", "part_id": "prt_tool", "status": "completed"})
    add("message.created", {"message": {"id": "msg_b", "session": "ses_1", "role": "assistant"}})
    add("part.delta", {"message_id": "msg_b", "part_id": "prt_2", "delta": "done"})
    add(
        "message.completed",
        {"message_id": "msg_b", "usage": {"input_tokens": 3, "output_tokens": 9}},
    )
    add("session.updated", {"session": {"id": "ses_1", "status": "idle"}})
    return events


def mock_permissions(respx_mock, base: str, server, decisions: list[str], ids=None) -> None:
    """Record each decision and release the WS script past its gate."""

    def handler(request: httpx.Request) -> httpx.Response:
        decisions.append(json.loads(request.content)["decision"])
        server.release()
        return httpx.Response(200, json={"ok": True})

    for request_id in ids or ["perm_1"]:
        respx_mock.post(f"{base}/api/permissions/{request_id}").mock(side_effect=handler)


# --------------------------------------------------------------------- basics
def test_version() -> None:
    result = runner.invoke(app, ["--version"])
    assert result.exit_code == 0
    assert result.stdout.strip() == nini_cli.__version__


def test_version_matches_packaging_metadata() -> None:
    """``--version`` and the wheel must not drift when the version is bumped."""

    assert nini_cli.__version__ == metadata_version("nini-cli")


@pytest.mark.parametrize(
    "command",
    [
        "serve",
        "restart",
        "upgrade",
        "status",
        "ls",
        "new",
        "run",
        "attach",
        "token",
        "pair",
        "doctor",
        "config",
    ],
)
def test_subcommand_help(command: str) -> None:
    result = runner.invoke(app, [command, "--help"])
    assert result.exit_code == 0, result.stdout
    assert "Usage:" in result.stdout


def test_module_entrypoint_version() -> None:
    import subprocess
    import sys

    result = subprocess.run(
        [sys.executable, "-m", "nini_cli", "--version"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0
    assert result.stdout.strip() == nini_cli.__version__


# --------------------------------------------------------------------- status
def test_status_shows_service_info(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [SESSION]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 42})
    )
    mock_relay_status(
        respx_mock,
        base,
        enabled=True,
        connected=True,
        relay_url="wss://relay.test/v1/agent",
        paired_clients=2,
    )

    result = runner.invoke(app, ["status"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert "nini-service 0.1.0" in result.stdout
    assert "relay" in result.stdout
    assert (
        t(
            "cli.status.relayConnected",
            machine="mac-1",
            suffix=t("cli.doctor.relayClients", n=2),
        )
        in result.stdout
    )
    assert "mac-1" in result.stdout
    assert "v1" in result.stdout
    assert "/w" in result.stdout
    assert "42" in result.stdout
    assert "srv_1" in result.stdout
    assert "token" in result.stdout


def test_status_shows_the_turn_budgets(respx_mock, tmp_path: Path) -> None:
    """Contract §34: `nini status` answers "why did the turn stop" from one screen."""
    base = "https://svc.test"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={
                "server_id": "srv_1",
                "name": "nini-service",
                "version": "0.1.0",
                "protocol": PROTOCOL_VERSION,
                "workspace": "/w",
                "capabilities": ["sessions"],
                "max_iterations": 32,
                "max_auto_continues": 3,
                "turn_budget_seconds": 1800.0,
                "turn_budget_tokens": 400_000,
            },
        )
    )
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    mock_relay_status(respx_mock, base)

    result = runner.invoke(app, ["status"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert "turn" in result.stdout
    assert t("cli.status.turnSteps", steps=32) in result.stdout
    assert t("cli.status.turnContinues", count=3) in result.stdout
    assert t("cli.status.turnTokens", tokens="400,000") in result.stdout
    assert t("cli.status.turnSeconds", minutes=30) in result.stdout


def test_status_reports_rejected_token(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "0.1.0"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(401, json={"detail": "bad token"})
    )
    respx_mock.get(f"{base}/api/relay/status").mock(
        return_value=httpx.Response(401, json={"detail": "bad token"})
    )

    result = runner.invoke(app, ["status"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    assert t("error.unauthorized.title") in result.stdout + result.stderr
    assert "– 未启用" in result.stdout


def test_status_relay_unavailable_is_disabled(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    respx_mock.get(f"{base}/api/relay/status").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )

    result = runner.invoke(app, ["status"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert "– 未启用" in result.stdout


def test_status_shows_the_default_relay_url(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    mock_relay_status(
        respx_mock,
        base,
        enabled=True,
        connected=False,
        relay_url="wss://relay.flygpt.cc/v1/agent",
        source="default",
        default_url=True,
    )

    result = runner.invoke(app, ["status"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert t("cli.status.relayWaiting") in result.stdout
    assert "wss://relay.flygpt.cc/v1/agent (default)" in result.stdout


def test_status_service_down(tmp_path: Path) -> None:
    result = runner.invoke(app, ["status"], env=env_for(tmp_path, "http://127.0.0.1:1"))
    assert result.exit_code == 1
    assert t("error.connect.title") in result.stdout + result.stderr


# --------------------------------------------------------------------- sessions
def test_ls_lists_sessions_with_message_counts(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(
            200,
            json={
                "items": [
                    SESSION,
                    {
                        **SESSION,
                        "id": "ses_2",
                        "title": "second",
                        "status": "running",
                    },
                ]
            },
        )
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/messages").mock(
        return_value=httpx.Response(200, json={"items": [{"id": "m1"}, {"id": "m2"}]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_2/messages").mock(
        return_value=httpx.Response(200, json={"items": [{"id": "m3"}]})
    )

    result = runner.invoke(app, ["ls"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert "hello" in result.stdout
    assert "second" in result.stdout
    assert "ses_1" in result.stdout
    assert "running" in result.stdout


def test_ls_empty(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": []})
    )
    result = runner.invoke(app, ["ls"], env=env_for(tmp_path, base))
    assert result.exit_code == 0
    assert t("cli.sessions.empty") in result.stdout


def test_new_prints_id(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    route = respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(201, json={**SESSION, "title": "my title"})
    )
    result = runner.invoke(app, ["new", "my title"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout
    assert result.stdout.strip() == "ses_1"
    assert json.loads(route.calls[0].request.content)["title"] == "my title"


# --------------------------------------------------------------------- run
def test_run_streams_text_and_usage(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert result.stdout.count("nini stub: hello") == 1
    assert "tokens in 5 / out 7" in result.stdout
    assert "\x1b[" not in result.stdout


def test_run_creates_session_when_none_given(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    create = respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(201, json=SESSION)
    )
    mock_session_run(respx_mock, base)

    result = runner.invoke(app, ["run", "hello there"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(create.calls[0].request.content)["title"] == "hello there"


def test_run_denies_permission_without_tty(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(turn_events(permission=True))
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    permission = respx_mock.post(f"{base}/api/permissions/perm_1").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert permission.called
    assert json.loads(permission.calls[0].request.content)["decision"] == "deny"
    assert "deny (auto)" in result.stdout


def test_run_asks_permission_on_tty(respx_mock, ws_server, tmp_path: Path, monkeypatch) -> None:
    server = ws_server(turn_events(permission=True))
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    permission = respx_mock.post(f"{base}/api/permissions/perm_1").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    monkeypatch.setattr("nini_cli.commands.run._stdin_is_tty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "y")

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(permission.calls[0].request.content)["decision"] == "allow"
    assert "allow (you)" in result.stdout


def test_run_answers_permission_that_arrives_after_the_message(
    respx_mock, ws_server, tmp_path: Path, monkeypatch
) -> None:
    """The agent completes the message *then* asks; the CLI must still answer it."""
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)
    monkeypatch.setattr("nini_cli.commands.run._stdin_is_tty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "y")

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["allow"]  # POSTed even though message.completed came first
    assert "allow (you)" in result.stdout
    assert "done" in result.stdout  # the turn ran to its idle end
    assert "hello.txt" in result.stdout  # tool + params were shown before asking


def test_run_denies_permission_that_arrives_after_the_message(
    respx_mock, ws_server, tmp_path: Path, monkeypatch
) -> None:
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)
    monkeypatch.setattr("nini_cli.commands.run._stdin_is_tty", lambda: True)
    monkeypatch.setattr("builtins.input", lambda prompt="": "n")

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert decisions == ["deny"]
    assert "deny (you)" in result.stdout
    assert result.exit_code == 4  # you refused → documented exit code


def test_run_non_tty_skips_late_permission(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)

    result = runner.invoke(app, ["run", "hi", "--session", "ses_1"], env=env_for(tmp_path, base))
    assert decisions == ["deny"]
    assert "skipped permission perm_1 (non-interactive)" in result.stdout
    assert "deny (auto)" in result.stdout
    assert result.exit_code == 0


def test_run_no_input_never_prompts(respx_mock, ws_server, tmp_path: Path, monkeypatch) -> None:
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)

    def explode(prompt: str = "") -> str:  # pragma: no cover - must never be called
        raise AssertionError("--no-input must not read stdin")

    monkeypatch.setattr("nini_cli.commands.run._stdin_is_tty", lambda: True)
    monkeypatch.setattr("builtins.input", explode)

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--no-input"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["deny"]
    assert "skipped permission perm_1 (non-interactive)" in result.stdout


def test_run_yes_allows_everything(respx_mock, ws_server, tmp_path: Path) -> None:
    requests = [
        {"id": "perm_1", "tool": "write", "title": "write: a.txt", "payload": {"path": "a.txt"}},
        {"id": "perm_2", "tool": "bash", "title": "bash: ls", "payload": {"cmd": "ls"}},
    ]
    server = ws_server(permission_late_events(requests))
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions, ids=["perm_1", "perm_2"])

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--yes"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["allow", "allow"]
    assert "allow (yes)" in result.stdout


def test_run_permission_timeout_denies(respx_mock, ws_server, tmp_path: Path, monkeypatch) -> None:
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)
    monkeypatch.setattr("nini_cli.commands.run._stdin_is_tty", lambda: True)

    async def never_answered(prompt: str, timeout: float) -> str | None:
        import asyncio

        await asyncio.sleep(5)
        return "y"

    monkeypatch.setattr("nini_cli.permissions.read_answer", never_answered)

    result = runner.invoke(
        app,
        ["run", "hi", "--session", "ses_1", "--permission-timeout", "0.05"],
        env=env_for(tmp_path, base),
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["deny"]
    assert t("cli.permission.timeout", seconds="0.05", tool="write") in result.stdout
    assert "deny (timeout)" in result.stdout


def test_run_json_auto_denies_and_emits_permission_record(
    respx_mock, ws_server, tmp_path: Path
) -> None:
    server = ws_server(permission_late_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions)

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--json"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["deny"]
    records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    record = next(r for r in records if r["type"] == "nini.permission")
    assert record["data"]["request_id"] == "perm_1"
    assert record["data"]["decision"] == "deny"
    assert record["data"]["source"] == "auto"
    assert record["data"]["auto"] is True
    assert "skipped permission" not in result.stdout  # stdout stays pure NDJSON
    summary = next(r for r in records if r["type"] == "nini.run.summary")
    assert summary["data"]["status"] == "done"


def test_run_yes_and_no_input_conflict(tmp_path: Path) -> None:
    result = runner.invoke(
        app, ["run", "hi", "--yes", "--no-input"], env=env_for(tmp_path, "http://127.0.0.1:1")
    )
    assert result.exit_code == 2
    assert "contradict" in result.stdout + result.stderr


def test_run_json_emits_ndjson(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    mock_session_run(respx_mock, base)

    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_1", "--json"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    records = [json.loads(line) for line in result.stdout.splitlines() if line.strip()]
    types = [record["type"] for record in records]
    assert "part.delta" in types
    assert "nini.run.summary" in types
    summary = next(record for record in records if record["type"] == "nini.run.summary")
    assert summary["data"]["status"] == "done"
    assert summary["data"]["usage"]["output_tokens"] == 7
    assert "\x1b[" not in result.stdout


def test_run_unknown_session_exits_3(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.get(f"{base}/api/sessions/ses_missing").mock(
        return_value=httpx.Response(404, json={"detail": "unknown session"})
    )
    result = runner.invoke(
        app, ["run", "hi", "--session", "ses_missing"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 3
    assert "unknown session" in result.stdout + result.stderr


# --------------------------------------------------------------------- attach
def mock_attach_open(respx_mock, base: str) -> None:
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [SESSION]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 7})
    )


def test_attach_exit(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_attach_open(respx_mock, base)
    result = runner.invoke(app, ["attach"], input="/exit\n", env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "nini> " in result.stdout
    assert t("cli.attach.header", session="ses_1", title="hello", model="m1") in result.stdout


def test_attach_stop_aborts_turn(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_attach_open(respx_mock, base)
    abort = respx_mock.post(f"{base}/api/sessions/ses_1/abort").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    result = runner.invoke(app, ["attach"], input="/stop\n/exit\n", env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert abort.called
    assert "aborted" in result.stdout


def test_attach_new_session_and_files(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_attach_open(respx_mock, base)
    created = respx_mock.post(f"{base}/api/sessions").mock(
        return_value=httpx.Response(201, json={**SESSION, "id": "ses_9", "title": "second"})
    )
    respx_mock.get(f"{base}/api/files/tree").mock(
        return_value=httpx.Response(
            200, json={"path": ".", "children": [{"name": "src", "path": "src", "type": "dir"}]}
        )
    )
    result = runner.invoke(
        app, ["attach"], input="/new second\n/files\n/exit\n", env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert created.called
    assert "ses_9" in result.stdout
    assert "d src" in result.stdout


def test_attach_prompts_and_streams(respx_mock, ws_server, tmp_path: Path) -> None:
    server = ws_server(turn_events())
    base = f"http://127.0.0.1:{server.port}"
    respx_mock.get(f"{base}/api/sessions").mock(
        return_value=httpx.Response(200, json={"items": [SESSION]})
    )
    respx_mock.get(f"{base}/api/sessions/ses_1/snapshot").mock(
        return_value=httpx.Response(200, json={"session": SESSION, "messages": [], "last_seq": 1})
    )
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    result = runner.invoke(app, ["attach"], input="hi\n/exit\n", env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "nini stub: hello" in result.stdout
    assert "tokens in 5 / out 7" in result.stdout


def test_attach_always_allows_only_the_same_tool(respx_mock, ws_server, tmp_path: Path) -> None:
    """``a`` answers "always" for one tool; other tools still ask, denials keep the REPL."""
    requests = [
        {"id": "perm_1", "tool": "write", "title": "write: a.txt", "payload": {"path": "a.txt"}},
        {"id": "perm_2", "tool": "write", "title": "write: b.txt", "payload": {"path": "b.txt"}},
        {"id": "perm_3", "tool": "bash", "title": "bash: ls", "payload": {"cmd": "ls"}},
    ]
    server = ws_server(permission_late_events(requests))
    base = f"http://127.0.0.1:{server.port}"
    mock_attach_open(respx_mock, base)
    respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(200, json={"session": "ses_1", "message_id": "msg_user"})
    )
    decisions: list[str] = []
    mock_permissions(respx_mock, base, server, decisions, ids=["perm_1", "perm_2", "perm_3"])

    result = runner.invoke(app, ["attach"], input="hi\na\nn\n/exit\n", env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert decisions == ["allow", "allow", "deny"]
    # the second write reused "always": only the first one asked
    write_prompt = t("cli.permission.prompt", tool="write", choices="\0").split("\0")[0]
    assert result.stdout.count(write_prompt) == 1
    # a different tool asks again
    bash_prompt = t("cli.permission.prompt", tool="bash", choices="\0").split("\0")[0]
    assert result.stdout.count(bash_prompt) == 1
    assert "allow (always)" in result.stdout
    assert "deny (you)" in result.stdout


# --------------------------------------------------------------------- token
def test_token_show(tmp_path: Path) -> None:
    token_file = tmp_path / "token"
    token_file.write_text("abcdef0123456789\n", encoding="utf-8")
    token_file.chmod(0o600)
    result = runner.invoke(app, ["token"], env=env_for(tmp_path))
    assert result.exit_code == 0, result.stdout
    assert "abcdef…" in result.stdout
    assert "600" in result.stdout


def test_token_rotate_writes_new_secret(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    token_file = tmp_path / "token"
    token_file.write_text("old-token\n", encoding="utf-8")
    token_file.chmod(0o600)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(200, json={"protocol": 1, "capabilities": []})
    )
    result = runner.invoke(app, ["token", "--rotate"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    new_value = token_file.read_text(encoding="utf-8").strip()
    assert new_value and new_value != "old-token"
    assert stat.S_IMODE(token_file.stat().st_mode) == 0o600
    assert "no restart needed" in result.stdout


def test_token_missing_file(tmp_path: Path) -> None:
    result = runner.invoke(app, ["token"], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert "no token file" in result.stdout + result.stderr


# --------------------------------------------------------------------- pair
def test_pair_new_endpoint_success(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    route = respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(
            200,
            json={
                "code": "654321",
                "expires_at": "2026-12-02T06:00:00.000Z",
                "relay_url": "wss://relay.test/v1/agent",
                "machine_id": "mac-1",
            },
        )
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.called
    assert t("cli.pair.code", code="654321") in result.stdout
    assert t("cli.pair.expiresAt", when=ui.fmt_ts("2026-12-02T06:00:00.000Z")) in result.stdout
    assert t("cli.pair.codeHint") in result.stdout
    assert "wss://relay.test/v1/agent" in result.stdout
    assert "mac-1" in result.stdout


def test_pair_relay_offline_hint(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(
            503, json={"code": "relay_offline", "message": "relay is not connected"}
        )
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 2
    output = result.stdout + result.stderr
    assert t("error.relayOffline.title") in output
    assert "relay.flygpt.cc" in output
    assert "relay.url default" in output


def test_pair_falls_back_to_legacy(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    legacy = respx_mock.post(f"{base}/api/pair").mock(
        return_value=httpx.Response(
            200, json={"code": "123456", "expires_in": 300, "machine": "mch_1"}
        )
    )
    result = runner.invoke(
        app, ["pair", "--relay", "wss://relay.test"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert legacy.called
    assert json.loads(legacy.calls[0].request.content)["relay_url"] == "wss://relay.test"
    assert "123456" in result.stdout
    assert "300" in result.stdout


def test_pair_not_found_body_falls_back(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(200, json={"detail": "Not Found"})
    )
    respx_mock.post(f"{base}/api/pair").mock(
        return_value=httpx.Response(200, json={"code": "999000", "expires_in": 300})
    )
    result = runner.invoke(
        app, ["pair", "--relay", "wss://relay.test"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "999000" in result.stdout


def test_pair_both_endpoints_missing(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(405, json={"detail": "Method Not Allowed"})
    )
    respx_mock.post(f"{base}/api/pair").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    result = runner.invoke(
        app, ["pair", "--relay", "wss://relay.test"], env=env_for(tmp_path, base)
    )
    assert result.exit_code == 2
    assert "尚未支持 relay" in result.stdout + result.stderr


def test_pair_legacy_falls_back_with_the_official_default(respx_mock, tmp_path: Path) -> None:
    """No relay configured client-side ⇒ the official relay, not an error."""
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    legacy = respx_mock.post(f"{base}/api/pair").mock(
        return_value=httpx.Response(200, json={"code": "999000", "expires_in": 300})
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert json.loads(legacy.calls[0].request.content)["relay_url"] == DEFAULT_RELAY_URL
    assert "999000" in result.stdout


def test_pair_legacy_fallback_needs_relay_url_when_off(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base, NINI_RELAY_URL="off"))
    assert result.exit_code == 2
    assert t("cli.pair.noRelay") in result.stdout + result.stderr


def test_pair_service_unreachable(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(side_effect=httpx.ConnectError("boom"))
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    output = result.stdout + result.stderr
    assert output.count(t("error.connect.title")) == 1


def test_pair_relay_error_passthrough(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    respx_mock.post(f"{base}/api/relay/pair").mock(
        return_value=httpx.Response(502, json={"code": "relay_error", "message": "relay exploded"})
    )
    result = runner.invoke(app, ["pair"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    assert "relay exploded" in result.stdout + result.stderr


# --------------------------------------------------------------------- doctor
def test_doctor_all_green(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    token_file = tmp_path / "token"
    token_file.write_text("secret\n", encoding="utf-8")
    token_file.chmod(0o600)
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={"protocol": PROTOCOL_VERSION, "workspace": str(tmp_path), "capabilities": []},
        )
    )
    mock_relay_status(respx_mock, base)
    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "✓" in result.stdout
    assert t("cli.doctor.skipped", n=1) in result.stdout


def test_doctor_fails_without_token(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={"protocol": PROTOCOL_VERSION, "workspace": str(tmp_path), "capabilities": []},
        )
    )
    mock_relay_status(respx_mock, base)
    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    assert "✗" in result.stdout
    assert "token file" in result.stdout
    assert t("cli.doctor.failed", n=1) in result.stdout + result.stderr


def test_doctor_flags_protocol_mismatch(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    token_file = tmp_path / "token"
    token_file.write_text("secret\n", encoding="utf-8")
    token_file.chmod(0o600)
    respx_mock.get(f"{base}/health").mock(
        return_value=httpx.Response(
            200, json={"ok": True, "name": "nini-service", "version": "9.9"}
        )
    )
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200, json={"protocol": 2, "workspace": str(tmp_path), "capabilities": []}
        )
    )
    mock_relay_status(respx_mock, base)
    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    assert t("cli.doctor.protocolMismatch", got=2, want=PROTOCOL_VERSION) in result.stdout


def test_doctor_relay_connected(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    token_file = tmp_path / "token"
    token_file.write_text("secret\n", encoding="utf-8")
    token_file.chmod(0o600)
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={"protocol": PROTOCOL_VERSION, "workspace": str(tmp_path), "capabilities": []},
        )
    )
    mock_relay_status(
        respx_mock,
        base,
        enabled=True,
        connected=True,
        relay_url="wss://relay.test/v1/agent",
        machine_id="mac-1",
        paired_clients=1,
    )
    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "wss://relay.test/v1/agent" in result.stdout
    assert "0 skipped" not in result.stdout  # summary omits the skipped clause entirely
    # language / token / service / protocol / relay / workspace / opencode
    assert t("cli.doctor.summary", ok=7) in result.stdout


def test_doctor_relay_not_connected(respx_mock, tmp_path: Path) -> None:
    base = "https://svc.test"
    token_file = tmp_path / "token"
    token_file.write_text("secret\n", encoding="utf-8")
    token_file.chmod(0o600)
    mock_status(respx_mock, base)
    respx_mock.get(f"{base}/api/info").mock(
        return_value=httpx.Response(
            200,
            json={"protocol": PROTOCOL_VERSION, "workspace": str(tmp_path), "capabilities": []},
        )
    )
    mock_relay_status(
        respx_mock, base, enabled=True, connected=False, relay_url="wss://relay.test/v1/agent"
    )
    result = runner.invoke(app, ["doctor"], env=env_for(tmp_path, base))
    assert result.exit_code == 1
    assert t("error.relayOffline.body") in result.stdout
    assert t("cli.doctor.failed", n=1) in result.stdout + result.stderr


# --------------------------------------------------------------------- serve
def test_serve_reports_port_in_use(tmp_path: Path) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        sock.listen(1)
        port = sock.getsockname()[1]
        result = runner.invoke(app, ["serve", "--port", str(port)], env=env_for(tmp_path))
    assert result.exit_code == 1
    assert t("cli.serve.portInUse", port=port, host="127.0.0.1") in result.stdout + result.stderr
    assert "already running" not in result.stdout  # parse-stable marker stays English


def test_attach_ctrl_c_at_prompt_does_not_exit(respx_mock, tmp_path: Path, monkeypatch) -> None:
    base = "https://svc.test"
    mock_attach_open(respx_mock, base)
    answers = iter([KeyboardInterrupt, "/exit"])

    def fake_input(prompt: str = "") -> str:
        value = next(answers)
        if value is KeyboardInterrupt:
            raise KeyboardInterrupt
        return value

    monkeypatch.setattr("builtins.input", fake_input)
    result = runner.invoke(app, ["attach"], env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert t("cli.attach.header", session="ses_1", title="hello", model="m1") in result.stdout


def test_attach_continues_after_interrupted_turn(respx_mock, tmp_path: Path, monkeypatch) -> None:
    base = "https://svc.test"
    mock_attach_open(respx_mock, base)
    turns: list[str] = []

    def fake_turn(cfg, sid, text):  # noqa: ANN001 - mirrors _turn's signature
        turns.append(text)

    monkeypatch.setattr("nini_cli.commands.attach._turn", fake_turn)
    result = runner.invoke(app, ["attach"], input="hi\n/exit\n", env=env_for(tmp_path, base))
    assert result.exit_code == 0, result.stdout + result.stderr
    assert turns == ["hi"]
