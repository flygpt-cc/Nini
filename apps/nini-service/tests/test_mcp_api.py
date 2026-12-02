"""MCP connector API: config file, server lifecycle, tools, logs, auth (real procs)."""

from __future__ import annotations

import contextlib
import json
import os
import stat
import sys
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime_stub import MemoryRuntime

REPO = Path(__file__).resolve().parents[3]
FAKE_SERVER = REPO / "packages" / "nini-core" / "tests" / "fixtures" / "fake_mcp_server.py"


def fake_entry(
    *, command: str | None = None, auto_approve: bool | None = True, **extra: Any
) -> dict:
    entry: dict[str, Any] = {
        "command": command or sys.executable,
        "args": [str(FAKE_SERVER)],
    }
    if auto_approve is not None:
        entry["autoApprove"] = auto_approve
    entry.update(extra)
    return entry


def config_text(name: str = "fake", **entry_kwargs: Any) -> str:
    return json.dumps({"mcpServers": {name: fake_entry(**entry_kwargs)}})


@contextlib.contextmanager
def service(
    tmp_path: Path, workspace: Path, raw: str | None = None
) -> Iterator[tuple[Any, TestClient]]:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    if raw is not None:
        (home / "mcp.json").write_text(raw, encoding="utf-8")
    settings = Settings(home=home, workspace=workspace, e2e="off", watch_files=False)
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=workspace))
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield app, client


@pytest.fixture
def ws(tmp_path: Path) -> Path:
    root = tmp_path / "workspace"
    root.mkdir()
    return root


# ---------------------------------------------------------------- auth / info


def test_mcp_endpoints_require_auth(tmp_path: Path, ws: Path) -> None:
    home = tmp_path / "home"
    settings = Settings(home=home, workspace=ws, e2e="off", watch_files=False)
    app = create_app(settings=settings, runtime=MemoryRuntime(workspace=ws))
    with TestClient(app) as client:
        assert client.get("/api/mcp/servers").status_code == 401
        assert client.get("/api/mcp/config").status_code == 401
        assert client.put("/api/mcp/config", json={"raw": "{}"}).status_code == 401


def test_info_reports_mcp_capability_and_broken_file(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw="{not json") as (_, client):
        info = client.get("/api/info").json()
        assert "mcp" in info["capabilities"]
        assert info["mcp_error"] and "invalid JSON" in info["mcp_error"]
        # A broken file must not take down the API (or the servers list).
        assert client.get("/api/mcp/servers").json() == {"items": []}


# ------------------------------------------------------------------- config


def test_missing_config_is_empty_not_an_error(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws) as (_, client):
        body = client.get("/api/mcp/config").json()
        assert body["path"].endswith("mcp.json")
        assert body["raw"] == ""
        assert any("not found" in warning for warning in body["warnings"])
        assert client.get("/api/mcp/servers").json() == {"items": []}


def test_config_roundtrip_returns_raw(tmp_path: Path, ws: Path) -> None:
    raw = config_text()
    with service(tmp_path, ws, raw=raw) as (_, client):
        body = client.get("/api/mcp/config").json()
        assert json.loads(body["raw"])["mcpServers"]["fake"]["command"] == sys.executable
        assert body["warnings"] == []


def test_put_config_writes_0600_and_starts_servers(tmp_path: Path, ws: Path) -> None:
    home = tmp_path / "home"
    with service(tmp_path, ws) as (_, client):
        response = client.put("/api/mcp/config", json={"raw": config_text()})
        assert response.status_code == 200, response.text
        body = response.json()
        assert body["path"] == str(home / "mcp.json")
        assert body["warnings"] == []
        assert set(body) == {"path", "warnings"}  # contract envelope

        target = home / "mcp.json"
        assert json.loads(target.read_text(encoding="utf-8"))["mcpServers"]["fake"]
        assert stat.S_IMODE(os.stat(target).st_mode) == 0o600

        rows = client.get("/api/mcp/servers").json()["items"]
        assert len(rows) == 1
        row = rows[0]
        assert row["name"] == "fake"
        assert row["state"] == "running"
        assert row["tool_count"] == 5
        assert row["auto_approve"] is True
        assert isinstance(row["pid"], int) and row["pid"] > 0
        assert row["restarts"] == 0


def test_put_invalid_json_is_422_and_keeps_old_file(tmp_path: Path, ws: Path) -> None:
    good = config_text()
    with service(tmp_path, ws, raw=good) as (_, client):
        response = client.put("/api/mcp/config", json={"raw": "{oops"})
        assert response.status_code == 422
        body = response.json()
        assert body["code"] == "mcp_config_invalid"
        assert "invalid JSON" in body["message"]
        assert body["warnings"] == []
        # The previously valid file was not clobbered.
        assert client.get("/api/mcp/config").json()["raw"] == good


def test_put_invalid_server_entry_is_422_with_warnings(tmp_path: Path, ws: Path) -> None:
    raw = json.dumps({"mcpServers": {"fake": {"args": []}}})  # no command
    with service(tmp_path, ws) as (_, client):
        response = client.put("/api/mcp/config", json={"raw": raw})
        assert response.status_code == 422
        body = response.json()
        assert body["code"] == "mcp_config_invalid"
        assert "invalid MCP server entry" in body["message"]
        assert any("missing non-empty 'command'" in warning for warning in body["warnings"])
        assert any("mcpServers.fake" in warning for warning in body["warnings"])


def test_put_non_object_is_422(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws) as (_, client):
        response = client.put("/api/mcp/config", json={"raw": "[1, 2]"})
        assert response.status_code == 422
        assert "JSON object" in response.json()["message"]


# -------------------------------------------------------------- unknown names


def test_unknown_server_is_404_mcp_server_not_found(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        for method, path in [
            ("post", "/api/mcp/servers/ghost/start"),
            ("post", "/api/mcp/servers/ghost/stop"),
            ("post", "/api/mcp/servers/ghost/restart"),
            ("get", "/api/mcp/servers/ghost/tools"),
            ("get", "/api/mcp/servers/ghost/logs"),
        ]:
            response = getattr(client, method)(path)
            assert response.status_code == 404, (method, path, response.text)
            assert response.json()["code"] == "mcp_server_not_found"


# --------------------------------------------------------------- lifecycle


def test_stop_start_roundtrip(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        assert client.get("/api/mcp/servers").json()["items"][0]["state"] == "running"

        stopped = client.post("/api/mcp/servers/fake/stop")
        assert stopped.status_code == 200
        assert stopped.json() == {"ok": True, "state": "stopped"}
        row = client.get("/api/mcp/servers").json()["items"][0]
        assert row["state"] == "stopped"
        assert row["pid"] is None
        assert client.get("/api/mcp/servers/fake/tools").json() == {"items": []}

        started = client.post("/api/mcp/servers/fake/start")
        assert started.status_code == 200
        assert started.json() == {"ok": True, "state": "running"}
        assert client.get("/api/mcp/servers").json()["items"][0]["pid"]


def test_restart_returns_running(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        before = client.get("/api/mcp/servers").json()["items"][0]
        response = client.post("/api/mcp/servers/fake/restart")
        assert response.status_code == 200
        assert response.json() == {"ok": True, "state": "running"}
        after = client.get("/api/mcp/servers").json()["items"][0]
        assert after["state"] == "running"
        assert after["tool_count"] == 5
        assert before["pid"] != after["pid"]  # a genuinely new process


def test_start_failure_is_502(tmp_path: Path, ws: Path) -> None:
    raw = config_text(command="definitely-not-a-real-mcp-binary-xyz")
    with service(tmp_path, ws, raw=raw) as (_, client):
        # Auto-start at boot fails, but the API stays up and reports the error.
        row = client.get("/api/mcp/servers").json()["items"][0]
        assert row["state"] == "error"
        assert row["error"]
        response = client.post("/api/mcp/servers/fake/start")
        assert response.status_code == 502
        assert response.json()["code"] == "mcp_start_failed"


def test_auto_approve_tool_list_counts_as_enabled(tmp_path: Path, ws: Path) -> None:
    raw = json.dumps({"mcpServers": {"fake": fake_entry(auto_approve=["echo", "add"])}})
    with service(tmp_path, ws, raw=raw) as (_, client):
        row = client.get("/api/mcp/servers").json()["items"][0]
        assert row["auto_approve"] is True


def test_core_runtime_gets_connector_tools(
    tmp_path: Path, ws: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A real `nini_core` runtime owns the manager, so agents see the tools."""
    core_api = pytest.importorskip("nini_core.api")
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL", "NINI_MCP_CONFIG"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    home.mkdir()
    (home / "mcp.json").write_text(config_text(), encoding="utf-8")
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=ws)
    app = create_app(
        settings=Settings(home=home, workspace=ws, e2e="off", watch_files=False),
        runtime=runtime,
    )
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        # The facade reused (did not duplicate) the runtime's manager.
        assert app.state.mcp.manager is runtime.mcp
        assert "mcp__fake__echo" in runtime.tools
        row = client.get("/api/mcp/servers").json()["items"][0]
        assert row["state"] == "running"
        assert row["tool_count"] == 5


def test_nini_mcp_config_env_overrides_home(
    tmp_path: Path, ws: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    custom = tmp_path / "elsewhere" / "connectors.json"
    custom.parent.mkdir(parents=True)
    custom.write_text(config_text(), encoding="utf-8")
    monkeypatch.setenv("NINI_MCP_CONFIG", str(custom))
    with service(tmp_path, ws) as (_, client):
        body = client.get("/api/mcp/config").json()
        assert body["path"] == str(custom)
        assert json.loads(body["raw"])["mcpServers"]["fake"]
        assert client.get("/api/mcp/servers").json()["items"][0]["state"] == "running"


def test_disabled_server_is_reported_disabled(tmp_path: Path, ws: Path) -> None:
    raw = json.dumps({"mcpServers": {"fake": fake_entry(disabled=True)}})
    with service(tmp_path, ws, raw=raw) as (_, client):
        row = client.get("/api/mcp/servers").json()["items"][0]
        assert row["state"] == "disabled"
        assert row["tool_count"] == 0
        # Starting a disabled server is a start failure, not a silent success.
        assert client.post("/api/mcp/servers/fake/start").status_code == 502


# ------------------------------------------------------------------ reload


def test_reload_picks_up_new_servers(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (app, client):
        home = app.state.settings.home
        raw = json.dumps(
            {
                "mcpServers": {
                    "fake": fake_entry(),
                    "second": fake_entry(auto_approve=False),
                }
            }
        )
        (home / "mcp.json").write_text(raw, encoding="utf-8")
        response = client.post("/api/mcp/reload")
        assert response.status_code == 200
        body = response.json()
        assert body["ok"] is True
        names = {item["name"] for item in body["items"]}
        assert names == {"fake", "second"}
        rows = client.get("/api/mcp/servers").json()["items"]
        assert len(rows) == 2
        assert all(row["state"] == "running" for row in rows)
        second = next(row for row in rows if row["name"] == "second")
        assert second["auto_approve"] is False


# ------------------------------------------------------------------- tools


def test_tools_expose_remote_names_and_read_only_hint(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        items = client.get("/api/mcp/servers/fake/tools").json()["items"]
        by_remote = {item["remote_name"]: item for item in items}
        assert set(by_remote) == {"echo", "add", "sleep", "fail", "crash"}
        echo = by_remote["echo"]
        assert echo["name"] == "mcp__fake__echo"
        assert echo["description"].endswith("Echo the given text back.")
        assert echo["read_only_hint"] is True
        # `sleep` declares no annotations -> not read-only.
        assert by_remote["sleep"]["read_only_hint"] is False


# -------------------------------------------------------------------- logs


def test_logs_return_server_stderr(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        # Trigger one call so the fake server writes its stderr line.
        tools = client.get("/api/mcp/servers/fake/tools").json()["items"]
        assert tools
        body = client.get("/api/mcp/servers/fake/logs?limit=20").json()
        lines = body["lines"]
        assert isinstance(lines, list)
        assert any("[fake-mcp] ready" in line for line in lines)
        assert len(lines) <= 20


def test_logs_limit_is_clamped(tmp_path: Path, ws: Path) -> None:
    with service(tmp_path, ws, raw=config_text()) as (_, client):
        assert client.get("/api/mcp/servers/fake/logs?limit=0").status_code == 200
        assert client.get("/api/mcp/servers/fake/logs?limit=9999").status_code == 200
