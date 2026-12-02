"""MCP stdio client, tool bridge, manager and runtime wiring (real subprocesses)."""

from __future__ import annotations

import json
import sys
from contextlib import asynccontextmanager
from pathlib import Path

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.mcp import (
    McpServerConfig,
    McpServerCrashed,
    McpStdioClient,
    McpTimeout,
    McpTool,
    make_tool_name,
)
from nini_core.mcp.manager import STATE_ERROR, STATE_RUNNING, STATE_STOPPED, McpManager
from nini_core.permission import PermissionManager
from nini_core.tools import ToolContext, default_registry

pytestmark = pytest.mark.asyncio

FAKE_SERVER = Path(__file__).resolve().parent / "fixtures" / "fake_mcp_server.py"


def server_config(
    name: str = "fake",
    *,
    args: tuple[str, ...] = (),
    env: dict[str, str] | None = None,
    disabled: bool = False,
    auto_approve: bool = False,
) -> McpServerConfig:
    return McpServerConfig(
        name=name,
        command=sys.executable,
        args=(str(FAKE_SERVER), *args),
        env=dict(env or {}),
        disabled=disabled,
        auto_approve=auto_approve,
    )


def write_mcp_config(
    tmp_path: Path,
    *,
    name: str = "fake",
    args: tuple[str, ...] = (),
    env: dict[str, str] | None = None,
    auto_approve: bool = False,
    auto_tools: list[str] | None = None,
    disabled: bool = False,
) -> Path:
    entry: dict = {"command": sys.executable, "args": [str(FAKE_SERVER), *args]}
    if env:
        entry["env"] = env
    if auto_tools is not None:
        entry["autoApprove"] = auto_tools
    elif auto_approve:
        entry["autoApprove"] = True
    if disabled:
        entry["disabled"] = True
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"mcpServers": {name: entry}}), encoding="utf-8")
    return path


@asynccontextmanager
async def running_client(tmp_path: Path, **kwargs):
    timeout = kwargs.pop("timeout", 5.0)
    client = McpStdioClient(server_config(**kwargs), timeout=timeout)
    await client.start()
    try:
        yield client
    finally:
        await client.close()


def ctx(tmp_path: Path) -> ToolContext:
    workspace = tmp_path / "ws"
    workspace.mkdir(exist_ok=True)
    return ToolContext(workspace=workspace)


# ---------------------------------------------------------------------------
# handshake / discovery / calls
# ---------------------------------------------------------------------------


async def test_handshake_reports_server_info_and_initializes(tmp_path):
    init_file = tmp_path / "init.log"
    async with running_client(tmp_path, env={"FAKE_MCP_INIT_FILE": str(init_file)}) as client:
        assert client.server_info["name"] == "fake-mcp"
        assert client.negotiated_protocol == "2025-06-18"
        assert "tools" in client.capabilities
        assert client.is_running
        await wait_until(
            lambda: "initialized" in init_file.read_text(encoding="utf-8"), timeout=5.0
        )
        lines = init_file.read_text(encoding="utf-8").split()
        assert "initialize" in lines
        assert "initialized" in lines


async def test_tools_list_paginates_all_pages(tmp_path):
    async with running_client(tmp_path, args=("--page-size", "1")) as client:
        tools = await client.list_tools()
        assert [tool.name for tool in tools] == ["echo", "add", "sleep", "fail", "crash"]
        echo = next(tool for tool in tools)
        assert echo.input_schema["properties"]["text"]["type"] == "string"
        assert echo.input_schema["required"] == ["text"]


async def test_tools_call_returns_content_and_structured_content(tmp_path):
    async with running_client(tmp_path) as client:
        raw = await client.call_tool("echo", {"text": "hello"})
        assert raw["isError"] is False
        assert raw["content"] == [{"type": "text", "text": "hello"}]
        assert raw["structuredContent"] == {"echo": "hello"}
        added = await client.call_tool("add", {"a": 2, "b": 40})
        assert added["content"][0]["text"] == "42"


async def test_jsonrpc_error_becomes_remote_error(tmp_path):
    from nini_core.mcp import McpRemoteError

    async with running_client(tmp_path) as client:
        with pytest.raises(McpRemoteError) as info:
            await client.call_tool("add", {"a": "x", "b": 1})
        assert info.value.remote_code == -32602


async def test_non_json_lines_are_ignored(tmp_path):
    async with running_client(tmp_path, env={"FAKE_MCP_BAD_JSON": "1"}) as client:
        tools = await client.list_tools()
        assert len(tools) == 5
        assert client.bad_line_count == 1
        assert "this is not json" in client.bad_lines[0]


async def test_stderr_ring_buffer_is_bounded_and_does_not_leak_into_stdout(tmp_path):
    async with running_client(tmp_path) as client:
        await client.call_tool("echo", {"text": "x"})
        text = client.stderr_text()
        assert "[fake-mcp] ready" in text
        assert "[fake-mcp] call echo" in text
        assert client.stderr_lines.maxlen == 100
        # stdout parsing was unaffected: a request/response round trip succeeded.
        assert client.bad_line_count == 0


# ---------------------------------------------------------------------------
# failures: timeout / crash / restart budget / shutdown
# ---------------------------------------------------------------------------


async def test_request_timeout(tmp_path):
    async with running_client(tmp_path, timeout=5.0) as client:
        with pytest.raises(McpTimeout) as info:
            await client.call_tool("sleep", {"seconds": 1.2}, timeout=0.2)
        assert "did not answer tools/call" in str(info.value)


async def test_crash_is_reported_and_server_restarts_on_next_request(tmp_path):
    start_log = tmp_path / "starts.jsonl"
    async with running_client(tmp_path, env={"FAKE_MCP_START_LOG": str(start_log)}) as client:
        with pytest.raises(McpServerCrashed):
            await client.call_tool("crash", {})
        await wait_until(lambda: not client.is_running, timeout=5.0)
        assert client.restarts == 0

        raw = await client.call_tool("echo", {"text": "after-crash"})
        assert raw["content"][0]["text"] == "after-crash"
        assert client.restarts == 1
        spawns = start_log.read_text(encoding="utf-8").strip().splitlines()
        assert len(spawns) == 2


async def test_restart_budget_is_enforced(tmp_path):
    cfg = server_config()
    client = McpStdioClient(cfg, timeout=5.0, max_restarts=1)
    await client.start()
    try:
        with pytest.raises(McpServerCrashed):
            await client.call_tool("crash", {})
        await client.call_tool("echo", {"text": "one-restart"})  # consumes the budget
        with pytest.raises(McpServerCrashed):
            await client.call_tool("crash", {})
        with pytest.raises(McpServerCrashed) as info:
            await client.call_tool("echo", {"text": "no-budget"})
        assert "giving up" in str(info.value)
    finally:
        await client.close()


async def test_close_sends_exit_notification_before_terminate(tmp_path):
    exit_file = tmp_path / "exit.log"
    client = McpStdioClient(server_config(env={"FAKE_MCP_EXIT_FILE": str(exit_file)}), timeout=5.0)
    await client.start()
    await client.close()
    assert exit_file.exists()
    assert exit_file.read_text(encoding="utf-8").strip() == "exit"
    assert client.returncode == 0
    assert client.is_running is False


async def test_tool_name_is_sanitized_and_bounded():
    assert make_tool_name("fake", "echo") == "mcp__fake__echo"
    assert make_tool_name("my server", "aws.s3:put") == "mcp__my_server__aws_s3_put"
    long_name = make_tool_name("server-" + "x" * 80, "tool-" + "y" * 80)
    assert len(long_name) <= 64
    assert long_name.startswith("mcp__")


# ---------------------------------------------------------------------------
# registry bridge: namespace, schema, results, permissions
# ---------------------------------------------------------------------------


async def test_manager_registers_namespaced_tools_without_touching_builtins(tmp_path):
    registry = default_registry()
    builtins = set(registry.names)
    permissions = PermissionManager()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path), registry=registry, permissions=permissions, timeout=5.0
    )
    try:
        states = await manager.start_all()
        assert states["fake"] == STATE_RUNNING
        names = manager.tool_names("fake")
        assert len(names) == 5
        assert all(name.startswith("mcp__fake__") for name in names)
        assert set(registry.names) == builtins | set(names)
        assert registry.get("read") is not None
        assert manager.status()[0]["toolCount"] == 5
        catalog = {row["remoteName"]: row for row in manager.tool_catalog("fake")}
        assert catalog["echo"]["readOnlyHint"] is True
        assert catalog["crash"]["readOnlyHint"] is False
        assert catalog["echo"]["name"] == "mcp__fake__echo"
    finally:
        await manager.stop_all()


async def test_manager_stop_unregisters_tools_and_stops_process(tmp_path):
    exit_file = tmp_path / "exit.log"
    registry = default_registry()
    permissions = PermissionManager()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path, env={"FAKE_MCP_EXIT_FILE": str(exit_file)}),
        registry=registry,
        permissions=permissions,
        timeout=5.0,
    )
    await manager.start_all()
    client = manager._clients["fake"]
    assert client.pid is not None
    await manager.stop_all()
    assert exit_file.exists()
    assert manager.status()[0]["state"] == STATE_STOPPED
    assert "mcp__fake__echo" not in registry
    assert manager.tool_names("fake") == []


async def test_schema_passthrough_and_lenient_argument_validation(tmp_path):
    call_log = tmp_path / "calls.jsonl"
    registry = default_registry()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path, env={"FAKE_MCP_CALL_LOG": str(call_log)}),
        registry=registry,
        timeout=5.0,
    )
    workspace_ctx = ctx(tmp_path)
    await manager.start_all()
    try:
        tool = registry.get("mcp__fake__echo")
        assert isinstance(tool, McpTool)
        assert tool.schema["properties"]["text"]["description"] == "Text to echo."
        assert tool.description.startswith("[MCP:fake]")

        bad = await registry.execute("mcp__fake__echo", {"text": 123}, workspace_ctx)
        assert bad.ok is False and bad.code == "bad_arguments"
        missing = await registry.execute("mcp__fake__add", {"a": 1}, workspace_ctx)
        assert missing.ok is False and missing.code == "bad_arguments"

        # Unknown fields are preserved and forwarded to the server.
        ok = await registry.execute(
            "mcp__fake__echo", {"text": "hi", "extra": {"nested": True}}, workspace_ctx
        )
        assert ok.ok and ok.output == "hi"
        logged = json.loads(call_log.read_text(encoding="utf-8").splitlines()[-1])
        assert logged["args"]["extra"] == {"nested": True}

        failure = await registry.execute("mcp__fake__fail", {}, workspace_ctx)
        assert failure.ok is False
        assert failure.code == "mcp_tool_error"
        assert "boom" in (failure.error or "")
    finally:
        await manager.stop_all()


async def test_mcp_tools_require_approval_by_default_and_auto_approve_opt_in(tmp_path):
    registry = default_registry()
    permissions = PermissionManager()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path), registry=registry, permissions=permissions, timeout=5.0
    )
    await manager.start_all()
    try:
        tool = registry.get("mcp__fake__echo")
        assert isinstance(tool, McpTool)
        assert permissions.needs_approval(tool.name) is True
        label = tool.approval_label()
        assert "fake" in label and "echo" in label
        assert tool.name not in permissions.auto_allow
    finally:
        await manager.stop_all()


async def test_auto_approve_from_config_skips_the_dialog(tmp_path):
    registry = default_registry()
    permissions = PermissionManager()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path, auto_approve=True),
        registry=registry,
        permissions=permissions,
        timeout=5.0,
    )
    await manager.start_all()
    try:
        assert permissions.needs_approval("mcp__fake__echo") is False
    finally:
        await manager.stop_all()
    assert permissions.needs_approval("mcp__fake__echo") is True


async def test_auto_approve_tool_list_only_covers_named_tools(tmp_path):
    registry = default_registry()
    permissions = PermissionManager()
    manager = McpManager.from_file(
        write_mcp_config(tmp_path, auto_tools=["echo"]),
        registry=registry,
        permissions=permissions,
        timeout=5.0,
    )
    await manager.start_all()
    try:
        assert permissions.needs_approval("mcp__fake__echo") is False
        assert permissions.needs_approval("mcp__fake__add") is True
    finally:
        await manager.stop_all()
    assert permissions.needs_approval("mcp__fake__echo") is True


async def test_manager_reload_picks_up_config_changes(tmp_path):
    path = write_mcp_config(tmp_path)
    registry = default_registry()
    permissions = PermissionManager()
    manager = McpManager.from_file(path, registry=registry, permissions=permissions, timeout=5.0)
    await manager.start_all()
    try:
        assert permissions.needs_approval("mcp__fake__echo") is True
        # The desktop app writes mcp.json, then asks the manager to reload.
        write_mcp_config(tmp_path, auto_approve=True)
        states = await manager.reload()
        assert states["fake"] == STATE_RUNNING
        assert permissions.needs_approval("mcp__fake__echo") is False
        assert manager.status()[0]["toolCount"] == 5
    finally:
        await manager.stop_all()


async def test_manager_records_start_failure_without_raising(tmp_path):
    config = write_mcp_config(tmp_path)
    registry = default_registry()
    manager = McpManager.from_file(config, registry=registry, timeout=5.0)
    manager.config.servers["fake"].command = str(tmp_path / "does-not-exist")
    states = await manager.start_all()
    assert states["fake"] == STATE_ERROR
    assert manager.status()[0]["error"]
    assert manager.tool_names("fake") == []


# ---------------------------------------------------------------------------
# runtime integration: approval title, denial blocks the call, end-to-end
# ---------------------------------------------------------------------------


async def test_runtime_survives_a_corrupt_mcp_config(tmp_path):
    path = tmp_path / "mcp.json"
    path.write_text("{broken", encoding="utf-8")
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider([text_turn("hi")]),
        mcp_config_path=path,
    )
    await runtime.start()
    try:
        assert runtime.mcp is None
        assert runtime.mcp_error and "invalid JSON" in runtime.mcp_error
        assert "read" in runtime.tools
    finally:
        await runtime.stop()


async def test_runtime_requires_approval_with_server_and_tool_in_title(tmp_path):
    call_log = tmp_path / "calls.jsonl"
    provider = EchoProvider(
        [
            tool_turn(call("mcp__fake__echo", {"text": "hi"})),
            text_turn("done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        mcp_config_path=write_mcp_config(tmp_path, env={"FAKE_MCP_CALL_LOG": str(call_log)}),
    )
    await runtime.start()
    try:
        assert "mcp__fake__echo" in runtime.tools
        assert runtime.permissions.needs_approval("mcp__fake__echo")
        session = await runtime.create_session("mcp approval")
        await runtime.prompt(session.id, "use the connector")

        await wait_until(lambda: len(runtime.permissions.pending_ids) == 1, timeout=10.0)
        rows = await runtime.pending_permissions(session.id)
        assert rows, "permission row should be persisted"
        title = rows[0]["title"]
        assert "MCP server 'fake'" in title
        assert "echo" in title

        await runtime.resolve_permission(runtime.permissions.pending_ids[0], "deny", "cli")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=10.0)

        # Denied means the MCP server never saw a tools/call.
        assert not call_log.exists() or call_log.read_text(encoding="utf-8").strip() == ""
        events = await runtime.replay(0)
        results = [event_data(item) for item in events if event_type(item) == "tool.result"]
        assert results[-1]["status"] == "denied"
    finally:
        await runtime.stop()


async def test_runtime_auto_approved_connector_call_end_to_end(tmp_path):
    call_log = tmp_path / "calls.jsonl"
    exit_file = tmp_path / "exit.log"
    provider = EchoProvider(
        [
            tool_turn(call("mcp__fake__echo", {"text": "from-connector"})),
            text_turn("all done"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        mcp_config_path=write_mcp_config(
            tmp_path,
            auto_approve=True,
            env={"FAKE_MCP_CALL_LOG": str(call_log), "FAKE_MCP_EXIT_FILE": str(exit_file)},
        ),
    )
    await runtime.start()
    try:
        session = await runtime.create_session("mcp e2e")
        await runtime.prompt(session.id, "call the connector")
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=15.0)

        events = await runtime.replay(0)
        results = [event_data(item) for item in events if event_type(item) == "tool.result"]
        assert results[-1]["status"] == "completed"
        assert results[-1]["output"] == "from-connector"
        logged = json.loads(call_log.read_text(encoding="utf-8").splitlines()[-1])
        assert logged == {"tool": "echo", "args": {"text": "from-connector"}}
        assert not runtime.permissions.pending_ids
    finally:
        await runtime.stop()
    assert exit_file.exists()
    assert "mcp__fake__echo" not in runtime.tools
