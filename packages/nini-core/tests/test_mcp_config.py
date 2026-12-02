"""MCP config loading: `~/.nini/mcp.json` compatibility, disabled, `${VAR}`."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from nini_core.mcp.config import McpConfigError, load_mcp_config


def write_config(tmp_path: Path, servers: dict) -> Path:
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"mcpServers": servers}), encoding="utf-8")
    return path


def test_loads_servers_and_skips_disabled(tmp_path):
    path = write_config(
        tmp_path,
        {
            "mem0": {"command": "npx", "args": ["-y", "mem0-mcp"]},
            "old": {"command": "legacy", "disabled": True},
        },
    )
    config = load_mcp_config(path, environ={})
    assert list(config.servers) == ["mem0", "old"]
    assert [server.name for server in config.enabled] == ["mem0"]
    mem0 = config.get("mem0")
    assert mem0 is not None
    assert mem0.command == "npx"
    assert mem0.args == ("-y", "mem0-mcp")
    assert config.get("old").disabled is True


def test_env_expansion_and_missing_variable_warning(tmp_path):
    path = write_config(
        tmp_path,
        {
            "svc": {
                "command": "run-svc",
                "args": ["--token=${API_TOKEN}", "--home=${NINI_HOME}"],
                "env": {"TOKEN": "${API_TOKEN}", "MISSING": "${NOT_SET}"},
            }
        },
    )
    config = load_mcp_config(path, environ={"API_TOKEN": "s3cret", "NINI_HOME": "/tmp/home"})
    server = config.get("svc")
    assert server is not None
    assert server.args == ("--token=s3cret", "--home=/tmp/home")
    assert server.env == {"TOKEN": "s3cret", "MISSING": ""}
    assert any("NOT_SET" in warning for warning in config.warnings)


def test_auto_approve_accepts_camel_and_snake_case(tmp_path):
    path = write_config(
        tmp_path,
        {
            "ro": {"command": "ro-server", "autoApprove": True},
            "rw": {"command": "rw-server", "auto_approve": True},
            "partial": {"command": "partial-server", "autoApprove": ["echo", "list"]},
            "strict": {"command": "strict-server"},
        },
    )
    config = load_mcp_config(path, environ={})
    assert config.get("ro").auto_approve is True
    assert config.get("rw").auto_approve is True
    assert config.get("partial").auto_approve is False
    assert config.get("partial").auto_approve_tools == ("echo", "list")
    assert config.get("strict").auto_approve is False


def test_missing_file_is_an_empty_config(tmp_path):
    config = load_mcp_config(tmp_path / "nope.json", environ={})
    assert config.servers == {}
    assert any("not found" in warning for warning in config.warnings)


def test_invalid_json_raises(tmp_path):
    path = tmp_path / "mcp.json"
    path.write_text("{not json", encoding="utf-8")
    with pytest.raises(McpConfigError):
        load_mcp_config(path, environ={})


def test_invalid_server_entry_is_skipped_unless_strict(tmp_path):
    path = write_config(
        tmp_path,
        {
            "good": {"command": "ok-server"},
            "no-command": {"args": ["x"]},
            "http": {"url": "https://example.test/mcp"},
            "bad-args": {"command": "srv", "args": "not-a-list"},
            "bad name!": {"command": "srv"},
            "double__underscore": {"command": "srv"},
        },
    )
    config = load_mcp_config(path, environ={})
    assert list(config.servers) == ["good"]
    joined = "\n".join(config.warnings)
    assert "no-command" in joined
    assert "HTTP/SSE" in joined
    assert "bad-args" in joined
    assert "bad name!" in joined
    assert "__" in joined

    with pytest.raises(McpConfigError):
        load_mcp_config(path, environ={}, strict=True)


def test_env_var_overrides_default_path(tmp_path, monkeypatch):
    path = write_config(tmp_path, {"svc": {"command": "srv"}})
    monkeypatch.setenv("NINI_MCP_CONFIG", str(path))
    config = load_mcp_config()
    assert config.path == path
    assert "svc" in config.servers


def test_top_level_map_without_mcpservers_is_tolerated(tmp_path):
    path = tmp_path / "mcp.json"
    path.write_text(json.dumps({"bare": {"command": "bare-server"}}), encoding="utf-8")
    config = load_mcp_config(path, environ={})
    assert "bare" in config.servers
