"""``nini mcp`` against the frozen ``/api/mcp/**`` contract, mocked with respx."""

from __future__ import annotations

import json
from pathlib import Path

import httpx
import pytest
from nini_cli.app import app
from nini_cli.i18n import t
from typer.testing import CliRunner

pytestmark = pytest.mark.respx(assert_all_called=False)

runner = CliRunner()
BASE = "https://svc.test"

CONFIG_DOC = {
    "mcpServers": {
        "filesystem": {
            "command": "npx",
            "args": ["-y", "@modelcontextprotocol/server-filesystem", "/tmp"],
            "disabled": False,
        }
    }
}


def snapshot(doc: dict | None = None, warnings: list[str] | None = None) -> dict:
    """The frozen `GET /api/mcp/config` shape: path + raw document + warnings."""
    body = CONFIG_DOC if doc is None else doc
    return {
        "path": "/tmp/nini/mcp.json",
        "raw": json.dumps(body, indent=2) + "\n",
        "warnings": list(warnings or []),
    }


def put_document(route) -> dict:
    payload = json.loads(route.calls[0].request.content)
    assert isinstance(payload["raw"], str)
    assert payload["raw"].endswith("\n")
    return json.loads(payload["raw"])

SERVERS = {
    "servers": [
        {"name": "filesystem", "state": "running", "tool_count": 3},
        {"name": "memory", "status": "error", "tools": [], "error": "spawn ENOENT"},
    ]
}


def env_for(tmp_path: Path, base: str = BASE, **extra: str) -> dict[str, str]:
    env = {
        "NINI_HOME": str(tmp_path),
        "NINI_TOKEN": "tok",
        "NO_COLOR": "1",
        "NINI_SERVICE_URL": base,
    }
    env.update(extra)
    return env


def invoke(tmp_path: Path, args: list[str], base: str = BASE):
    return runner.invoke(app, args, env=env_for(tmp_path, base))


# ------------------------------------------------------------------- basics


@pytest.mark.parametrize(
    "command",
    [
        "ls",
        "add",
        "rm",
        "enable",
        "disable",
        "start",
        "stop",
        "restart",
        "reload",
        "tools",
        "logs",
        "test",
    ],
)
def test_mcp_subcommand_help(tmp_path: Path, command: str) -> None:
    result = invoke(tmp_path, ["mcp", command, "--help"])
    assert result.exit_code == 0, result.stdout
    assert "Usage:" in result.stdout


def test_mcp_group_help(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["mcp", "--help"])
    assert result.exit_code == 0
    for command in ("ls", "add", "rm", "start", "stop", "restart", "tools", "logs", "test"):
        assert command in result.stdout


# ----------------------------------------------------------------------- ls


def test_ls_renders_name_state_tools_and_error(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers").mock(
        return_value=httpx.Response(200, json=SERVERS)
    )
    result = invoke(tmp_path, ["mcp", "ls"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "filesystem" in result.stdout
    assert "running" in result.stdout
    assert "3" in result.stdout
    assert "memory" in result.stdout
    assert "spawn ENOENT" in result.stdout
    assert "2 connector(s)" in result.stdout


def test_ls_empty_config(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers").mock(
        return_value=httpx.Response(200, json={"servers": []})
    )
    result = invoke(tmp_path, ["mcp", "ls"])
    assert result.exit_code == 0
    assert "no MCP connectors" in result.stdout


def test_missing_mcp_routes_exit_2_with_upgrade_hint(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers").mock(
        return_value=httpx.Response(404, json={"detail": "Not Found"})
    )
    result = invoke(tmp_path, ["mcp", "ls"])
    assert result.exit_code == 2
    output = result.stdout + result.stderr
    assert "不支持 MCP" in output
    assert "升级" in output


def test_service_unreachable_exits_1(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["mcp", "ls"], base="http://127.0.0.1:1")
    assert result.exit_code == 1
    assert t("error.connect.title") in result.stdout + result.stderr
    assert t("error.connect.body") in result.stdout + result.stderr


# ---------------------------------------------------------------------- add


def test_add_merges_into_the_existing_config(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json=snapshot({**CONFIG_DOC, "version": 2}))
    )
    put = respx_mock.put(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )

    result = invoke(
        tmp_path,
        [
            "mcp",
            "add",
            "search",
            "--command",
            "uvx",
            "--args=mcp-server-brave",
            "--env",
            "BRAVE_API_KEY=k",
        ],
    )
    assert result.exit_code == 0, result.stdout + result.stderr
    assert put.called
    body = put_document(put)
    assert body["version"] == 2
    assert set(body["mcpServers"]) == {"filesystem", "search"}
    added = body["mcpServers"]["search"]
    assert added["command"] == "uvx"
    assert added["args"] == ["mcp-server-brave"]
    assert added["env"] == {"BRAVE_API_KEY": "k"}
    assert added["disabled"] is False
    # The untouched entry survives verbatim.
    assert body["mcpServers"]["filesystem"] == CONFIG_DOC["mcpServers"]["filesystem"]
    assert "nini mcp start search" in result.stdout


def test_add_refuses_a_duplicate_without_force(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json=snapshot())
    )
    result = invoke(tmp_path, ["mcp", "add", "filesystem", "--command", "node"])
    assert result.exit_code == 1
    assert "already exists" in result.stdout + result.stderr


def test_add_refuses_a_corrupt_config(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(
            200, json={"path": "/tmp/mcp.json", "raw": "{not json", "warnings": ["bad"]}
        )
    )
    result = invoke(tmp_path, ["mcp", "add", "x", "--command", "node"])
    assert result.exit_code == 1
    assert "not valid JSON" in result.stdout + result.stderr


def test_add_rejects_an_invalid_server_name(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["mcp", "add", "../evil", "--command", "node"])
    assert result.exit_code == 2
    assert "invalid server name" in result.stdout + result.stderr


def test_add_rejects_a_malformed_env(tmp_path: Path) -> None:
    result = invoke(tmp_path, ["mcp", "add", "x", "--command", "node", "--env", "NOEQUALS"])
    assert result.exit_code == 2
    assert "K=V" in result.stdout + result.stderr


# --------------------------------------------------------------- rm / toggle


def test_rm_stops_then_deletes_from_the_config(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json=snapshot())
    )
    respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/stop").mock(
        return_value=httpx.Response(200, json={"state": "stopped"})
    )
    put = respx_mock.put(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json={"ok": True})
    )
    result = invoke(tmp_path, ["mcp", "rm", "filesystem"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert put_document(put)["mcpServers"] == {}


def test_rm_unknown_server_exits_1(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json=snapshot())
    )
    result = invoke(tmp_path, ["mcp", "rm", "ghost"])
    assert result.exit_code == 1
    assert "not in the config" in result.stdout + result.stderr


@pytest.mark.parametrize(("command", "flag"), [("disable", True), ("enable", False)])
def test_enable_disable_flips_the_disabled_flag(
    respx_mock, tmp_path: Path, command: str, flag: bool
) -> None:
    respx_mock.get(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json=snapshot())
    )
    put = respx_mock.put(f"{BASE}/api/mcp/config").mock(
        return_value=httpx.Response(200, json={"path": "/tmp/mcp.json", "warnings": []})
    )
    result = invoke(tmp_path, ["mcp", command, "filesystem"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert put_document(put)["mcpServers"]["filesystem"]["disabled"] is flag


# ------------------------------------------------------------------ lifecycle


@pytest.mark.parametrize("action", ["start", "stop", "restart"])
def test_lifecycle_hits_the_right_route(respx_mock, tmp_path: Path, action: str) -> None:
    route = respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/{action}").mock(
        return_value=httpx.Response(200, json={"state": "running"})
    )
    result = invoke(tmp_path, ["mcp", action, "filesystem"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert route.called
    assert f"filesystem: {action} ok" in result.stdout
    assert "running" in result.stdout


def test_reload_calls_the_reload_route(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/mcp/reload").mock(
        return_value=httpx.Response(200, json={"ok": True, "items": SERVERS["servers"]})
    )
    result = invoke(tmp_path, ["mcp", "reload"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "reloaded" in result.stdout
    assert "2 connector(s)" in result.stdout


# -------------------------------------------------------------------- inspect


def test_tools_renders_name_and_description(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers/filesystem/tools").mock(
        return_value=httpx.Response(
            200, json={"items": [{"name": "read_file", "description": "Read a file"}]}
        )
    )
    result = invoke(tmp_path, ["mcp", "tools", "filesystem"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "read_file" in result.stdout
    assert "Read a file" in result.stdout
    assert "1 tool(s)" in result.stdout


def test_unknown_server_on_a_per_server_route_exits_1(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers/ghost/tools").mock(
        return_value=httpx.Response(
            404, json={"code": "mcp_server_not_found", "message": "unknown MCP server: ghost"}
        )
    )
    result = invoke(tmp_path, ["mcp", "tools", "ghost"])
    assert result.exit_code == 1
    assert "unknown MCP server" in result.stdout + result.stderr


def test_logs_prints_lines(respx_mock, tmp_path: Path) -> None:
    route = respx_mock.get(f"{BASE}/api/mcp/servers/filesystem/logs").mock(
        return_value=httpx.Response(200, json={"lines": ["boot ok", "ready"]})
    )
    result = invoke(tmp_path, ["mcp", "logs", "filesystem", "--limit", "50"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert "boot ok" in result.stdout
    assert "ready" in result.stdout
    assert route.calls[0].request.url.params["limit"] == "50"


def test_logs_empty_and_plain_text(respx_mock, tmp_path: Path) -> None:
    respx_mock.get(f"{BASE}/api/mcp/servers/filesystem/logs").mock(
        return_value=httpx.Response(200, text="plain line\n")
    )
    result = invoke(tmp_path, ["mcp", "logs", "filesystem"])
    assert result.exit_code == 0
    assert "plain line" in result.stdout


# ----------------------------------------------------------------------- test


def test_test_round_trip_starts_tools_then_stops(respx_mock, tmp_path: Path) -> None:
    start = respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/start").mock(
        return_value=httpx.Response(200, json={"state": "running"})
    )
    tools = respx_mock.get(f"{BASE}/api/mcp/servers/filesystem/tools").mock(
        return_value=httpx.Response(
            200,
            json={
                "items": [
                    {"name": "read_file", "description": "Read"},
                    {"name": "write_file", "description": "Write"},
                ]
            },
        )
    )
    stop = respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/stop").mock(
        return_value=httpx.Response(200, json={"state": "stopped"})
    )
    result = invoke(tmp_path, ["mcp", "test", "filesystem"])
    assert result.exit_code == 0, result.stdout + result.stderr
    assert start.called and tools.called and stop.called
    assert "2 tool(s)" in result.stdout
    assert "start → tools → stop" in result.stdout


def test_test_stops_on_tool_failure(respx_mock, tmp_path: Path) -> None:
    respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/start").mock(
        return_value=httpx.Response(200, json={"state": "running"})
    )
    respx_mock.get(f"{BASE}/api/mcp/servers/filesystem/tools").mock(
        return_value=httpx.Response(500, json={"code": "boom", "message": "boom"})
    )
    stop = respx_mock.post(f"{BASE}/api/mcp/servers/filesystem/stop").mock(
        return_value=httpx.Response(200, json={"state": "stopped"})
    )
    result = invoke(tmp_path, ["mcp", "test", "filesystem"])
    assert result.exit_code == 1
    assert "boom" in result.stdout + result.stderr
    assert stop.called, "the connector must be stopped even when tools failed"
