"""``agents.manage`` — add and remove agents over HTTP.

Every test runs against a throw-away ``NINI_HOME`` and a **real** ``nini_core``
runtime (injected into ``create_app``), because the whole feature turns on
"this daemon reads its agents from a ``config.toml`` it can write". The CLI's
shared writer is exercised for real: assertions parse the resulting file with
``tomllib`` instead of trusting the response body.

The restart is a seam: :func:`nini_service.agents_api.schedule_restart` is
replaced with a recorder, so no test ever spawns a helper or stops pytest.
"""

from __future__ import annotations

import shutil
import textwrap
import time
import tomllib
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient
from nini_adapter.agents_config import list_presets, read_agents
from nini_service import agents_api
from nini_service.app import create_app
from nini_service.config import Settings


def _isolate_home(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the core runtime off the developer's real ~/.nini and providers."""
    monkeypatch.setenv("NINI_HOME", str(tmp_path / "home"))
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)


@pytest.fixture
def api(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> Iterator[tuple[TestClient, Any, Path, Any]]:
    core_api = pytest.importorskip("nini_core.api")
    _isolate_home(tmp_path, monkeypatch)
    home = tmp_path / "home"
    home.mkdir()
    runtime = core_api.SqliteRuntime(db_path=tmp_path / "core.db", workspace=workspace)
    settings = Settings(home=home, workspace=workspace, watch_files=False, e2e="off")
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        yield client, app, home, runtime


def _config(home: Path) -> Path:
    return home / "config.toml"


def _agents(home: Path) -> list[dict[str, Any]]:
    return read_agents(_config(home))


def _fake_workbuddy(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    """A product.json under a fake WorkBuddy.app, so the preset is available."""
    product = (
        tmp_path
        / "WorkBuddy.app"
        / "Contents"
        / "Resources"
        / "app.asar.unpacked"
        / "cli"
        / "product.json"
    )
    product.parent.mkdir(parents=True)
    product.write_text("{}", encoding="utf-8")
    monkeypatch.setenv("WORKBUDDY_PRODUCT_JSON", str(product))
    return product


# --------------------------------------------------------------------- presets


def test_presets_return_both_cards_from_the_shared_module(api, tmp_path, monkeypatch) -> None:
    """`available` / `detail` are the shared module's, not re-derived here."""
    client, app, home, _ = api
    # No WorkBuddy.app on this machine: the card must say so and be disabled.
    monkeypatch.setenv("WORKBUDDY_APP", str(tmp_path / "NoWorkBuddy.app"))
    monkeypatch.delenv("WORKBUDDY_PRODUCT_JSON", raising=False)

    response = client.get("/api/agents/presets")

    assert response.status_code == 200
    items = response.json()["items"]
    expected = list_presets(app.state.settings.home)
    assert [row["id"] for row in items] == ["workbuddy", "opencode"]
    assert [row["id"] for row in items] == [row["id"] for row in expected]
    for got, want in zip(items, expected, strict=True):
        assert got["preset"] is True
        assert got["available"] is want["available"]
        assert got["detail"] == want["detail"]
        assert got["how_to_fix"] == want["how_to_fix"]
    workbuddy = items[0]
    assert workbuddy["available"] is False
    assert "product.json" in workbuddy["detail"]


def test_presets_carry_a_pending_login_only_for_a_configured_agent(api) -> None:
    """`auth` is the `/api/agents` row's login, and it is per agent."""
    client, _, _, runtime = api

    def catalogue() -> dict[str, Any]:
        return {"items": [{"id": "workbuddy", "name": "WorkBuddy", "auth": None}]}

    def auth_pending(agent_id: str | None) -> dict[str, Any] | None:
        if agent_id != "workbuddy":
            return None
        return {
            "required": True,
            "url": "https://www.workbuddy.cn/login?state=abc",
            "method": "internal",
            "provider": "workbuddy",
        }

    runtime.agents = catalogue  # type: ignore[attr-defined]
    runtime.auth_pending = auth_pending  # type: ignore[attr-defined]

    items = {row["id"]: row for row in client.get("/api/agents/presets").json()["items"]}

    assert items["workbuddy"]["auth"] == {
        "required": True,
        "url": "https://www.workbuddy.cn/login?state=abc",
        "method": "internal",
        "provider": "workbuddy",
    }
    # Not configured → no pending login, even though the probe would answer.
    assert items["opencode"]["auth"] is None


# ------------------------------------------------------------------------- add


def test_add_workbuddy_preset_writes_a_parsable_block(api, tmp_path, monkeypatch) -> None:
    client, _, home, _ = api
    _fake_workbuddy(tmp_path, monkeypatch)

    response = client.post("/api/agents", json={"preset": "workbuddy"})

    assert response.status_code == 201, response.text
    body = response.json()
    assert body["agent"]["id"] == "workbuddy"
    assert body["agent"]["name"] == "WorkBuddy"
    assert body["restarting"] is False
    config = _config(home)
    assert config.is_file()
    with config.open("rb") as handle:
        parsed = tomllib.load(handle)
    # The built-in core engine is the product default; adding an ACP side-car
    # must not move it (ADR-0006: core is the primary engine).
    assert parsed["runtime"]["default"] == "nini"
    blocks = {row["id"]: row for row in parsed["runtime"]["agents"]}
    assert set(blocks) == {"nini", "workbuddy"}
    assert blocks["nini"]["transport"] == "core"
    block = blocks["workbuddy"]
    assert block["command"][0].endswith("nini-acp-bridge")
    assert "--acp-command" in block["command"]
    assert block["cwd"] == str(home.parent / "workspace")
    rows = {row["id"]: row for row in _agents(home)}
    assert rows["nini"]["core"] is True
    assert rows["nini"]["command"] == []
    assert rows["workbuddy"]["core"] is False


def test_add_opencode_preset_writes_the_http_command(
    api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The desktop API's OpenCode preset is the HTTP/SSE adapter (no ACP)."""
    client, _, home, _ = api
    bin_dir = tmp_path / "fakebin"
    bin_dir.mkdir()
    for name in ("opencode", "nini-opencode-http"):
        script = bin_dir / name
        script.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        script.chmod(0o755)
    real_which = shutil.which
    monkeypatch.setattr(
        shutil,
        "which",
        lambda name: (
            str(bin_dir / name) if name in {"opencode", "nini-opencode-http"} else real_which(name)
        ),
    )

    response = client.post("/api/agents", json={"preset": "opencode"})

    assert response.status_code == 201, response.text
    assert response.json()["agent"]["id"] == "opencode"
    with _config(home).open("rb") as handle:
        parsed = tomllib.load(handle)
    block = {row["id"]: row for row in parsed["runtime"]["agents"]}["opencode"]
    assert Path(block["command"][0]) == bin_dir / "nini-opencode-http"
    assert block["command"][1] == "--workspace"
    assert "--acp-command" not in block["command"]


def test_opencode_preset_auto_approve_is_opt_in_and_only_for_opencode(
    api, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """T1241: `--auto-approve` can be requested through the service preset API.

    Default stays off (T1210: ask by default). Only the opencode HTTP adapter
    defines the flag; asking for it on another preset / a custom command is a
    clear 422 instead of silently dropping it.
    """
    client, _, home, _ = api
    bin_dir = tmp_path / "fakebin"
    bin_dir.mkdir()
    for name in ("opencode", "nini-opencode-http", "nini-acp-bridge"):
        script = bin_dir / name
        script.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
        script.chmod(0o755)
    real_which = shutil.which
    monkeypatch.setattr(
        shutil,
        "which",
        lambda name: (
            str(bin_dir / name)
            if name in {"opencode", "nini-opencode-http", "nini-acp-bridge"}
            else real_which(name)
        ),
    )

    default = client.post("/api/agents", json={"preset": "opencode"})
    assert default.status_code == 201, default.text
    assert "--auto-approve" not in default.json()["agent"]["command"]

    opted = client.post("/api/agents", json={"preset": "opencode", "auto_approve": True})
    assert opted.status_code == 409, opted.text  # already exists; default is not overwritten

    replaced = client.post(
        "/api/agents", json={"preset": "opencode", "auto_approve": True, "force": True}
    )
    assert replaced.status_code == 201, replaced.text
    command = replaced.json()["agent"]["command"]
    assert command[-1] == "--auto-approve", command
    assert command[1] == "--workspace", command
    assert "--acp-command" not in command
    with _config(home).open("rb") as handle:
        block = {row["id"]: row for row in tomllib.load(handle)["runtime"]["agents"]}["opencode"]
    assert block["command"][-1] == "--auto-approve", block["command"]

    workbuddy = client.post("/api/agents", json={"preset": "workbuddy", "auto_approve": True})
    assert workbuddy.status_code == 422, workbuddy.text
    assert "auto_approve" in workbuddy.json()["message"], workbuddy.json()

    custom = client.post(
        "/api/agents",
        json={"id": "custom1", "command": "x --acp", "auto_approve": True},
    )
    assert custom.status_code == 422, custom.text
    assert "auto_approve" in custom.json()["message"], custom.json()


def test_duplicate_add_is_409_and_force_replaces_while_keeping_comments(api) -> None:
    client, _, home, _ = api
    config = _config(home)
    config.write_text('# keep this comment\n[runtime]\nkind = "adapter"\n', encoding="utf-8")
    body = {"id": "codebuddy", "name": "CodeBuddy", "command": "x --acp", "cwd": "/tmp"}

    assert client.post("/api/agents", json=body).status_code == 201
    duplicate = client.post("/api/agents", json=body)

    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "agent_exists"

    replaced = client.post("/api/agents", json={**body, "force": True})

    assert replaced.status_code == 201
    text = config.read_text(encoding="utf-8")
    assert "# keep this comment" in text
    assert text.count("[[runtime.agents]]") == 1
    assert {row["id"] for row in _agents(home)} == {"codebuddy"}


def test_custom_agent_with_a_string_command_is_written_as_an_array(api) -> None:
    client, _, home, _ = api

    response = client.post(
        "/api/agents",
        json={
            "id": "codebuddy",
            "name": "CodeBuddy",
            "command": "x --acp",
            "cwd": "/tmp",
        },
    )

    assert response.status_code == 201, response.text
    command = response.json()["agent"]["command"]
    assert command[1:] == ["--acp-command", "x --acp"]
    # A fresh config also carries the core profile, so look the row up by id.
    row = {agent["id"]: agent for agent in _agents(home)}["codebuddy"]
    assert isinstance(row["command"], list)
    assert row["command"][1:] == ["--acp-command", "x --acp"]
    assert row["command"][-1] == "x --acp"


@pytest.mark.parametrize(
    "body",
    [
        {"id": "nocmd", "name": "NoCommand", "cwd": "/tmp"},
        {"id": "bad id", "command": "x --acp", "cwd": "/tmp"},
        {"id": "bad/id", "command": "x --acp", "cwd": "/tmp"},
        {"id": "emptycmd", "command": "   ", "cwd": "/tmp"},
        {"id": "relative", "command": "x --acp", "cwd": "relative/dir"},
    ],
)
def test_bad_custom_agent_is_422_bad_request(api, body: dict[str, Any]) -> None:
    client, _, home, _ = api

    response = client.post("/api/agents", json=body)

    assert response.status_code == 422, response.text
    assert response.json()["code"] == "bad_request"
    assert not _config(home).exists()


# ---------------------------------------------------------------------- remove


def test_delete_removes_the_block_and_then_404s(api) -> None:
    client, _, home, _ = api
    client.post(
        "/api/agents",
        json={"id": "codebuddy", "name": "CodeBuddy", "command": "x --acp", "cwd": "/tmp"},
    )

    removed = client.delete("/api/agents/codebuddy")

    assert removed.status_code == 200
    assert removed.json() == {"removed": True, "restarting": False}
    # Only the ACP block goes: the core profile added with the fresh config stays.
    rows = _agents(home)
    assert [row["id"] for row in rows] == ["nini"]
    assert {row["id"]: row for row in rows}["nini"]["core"] is True
    text = _config(home).read_text(encoding="utf-8")
    assert text.count("[[runtime.agents]]") == 1
    assert 'id = "codebuddy"' not in text

    missing = client.delete("/api/agents/codebuddy")
    assert missing.status_code == 404
    assert missing.json()["code"] == "agent_not_found"


# --------------------------------------------------------------------- restart


def test_restart_true_schedules_asynchronously_and_answers_at_once(api, monkeypatch) -> None:
    client, app, _, _ = api
    calls: list[Any] = []

    def fake_schedule(settings: Any) -> dict[str, Any]:
        calls.append(settings)
        return {"restarting": True}

    monkeypatch.setattr(agents_api, "schedule_restart", fake_schedule)

    started = time.monotonic()
    response = client.post(
        "/api/agents",
        json={
            "id": "codebuddy",
            "name": "CodeBuddy",
            "command": "x --acp",
            "cwd": "/tmp",
            "restart": True,
        },
    )
    elapsed = time.monotonic() - started

    assert response.status_code == 201
    assert response.json()["restarting"] is True
    # Handed to the detached-helper path exactly once, and never waited on.
    assert calls == [app.state.settings]
    assert elapsed < 1.0


# ----------------------------------------------------------------- capability


def test_read_only_config_directory_is_501_and_hides_the_capability(api) -> None:
    client, _, home, _ = api
    # First /api/info creates the stable server_id; after that the daemon needs
    # no write for a read, so the only writable thing left is the config path.
    assert "agents.manage" in client.get("/api/info").json()["capabilities"]
    home.chmod(0o500)
    try:
        presets = client.get("/api/agents/presets")
        added = client.post(
            "/api/agents",
            json={"id": "codebuddy", "name": "CodeBuddy", "command": "x --acp", "cwd": "/tmp"},
        )
        removed = client.delete("/api/agents/codebuddy")
        info = client.get("/api/info")
    finally:
        home.chmod(0o700)

    assert presets.status_code == 501
    assert presets.json()["code"] == "agents_manage_unsupported"
    assert added.status_code == 501
    assert added.json()["code"] == "agents_manage_unsupported"
    assert removed.status_code == 501
    assert "agents.manage" not in info.json()["capabilities"]


def test_info_advertises_agents_manage_when_the_config_is_writable(api) -> None:
    client, _, _, _ = api

    capabilities = client.get("/api/info").json()["capabilities"]

    assert "agents.manage" in capabilities


def test_write_failure_is_500_and_leaves_the_file_untouched(api, monkeypatch) -> None:
    client, _, home, _ = api
    config = _config(home)
    original = textwrap.dedent(
        """\
        # untouched
        [runtime]
        kind = "adapter"
        """
    )
    config.write_text(original, encoding="utf-8")

    def explode(path: Path, preset: Any, *, force: bool = False) -> None:
        raise agents_api.AgentConfigError("disk_full", "no space left on device")

    monkeypatch.setattr(agents_api, "add_agent", explode)

    response = client.post(
        "/api/agents",
        json={"id": "codebuddy", "name": "CodeBuddy", "command": "x --acp", "cwd": "/tmp"},
    )

    assert response.status_code == 500
    assert response.json()["code"] == "config_write_failed"
    assert config.read_text(encoding="utf-8") == original


# ------------------------------------------------------- error mapping (4xx/5xx)


def test_adding_the_core_agent_is_422_not_500(api) -> None:
    """`nini` is the built-in engine's reserved id — a request error, not a fault."""
    client, _, home, _ = api

    response = client.post("/api/agents", json={"id": "nini", "command": "x"})

    assert response.status_code == 422, response.text
    body = response.json()
    assert body["code"] == "bad_request"
    assert "nini" in body["message"]
    assert "core" in body["message"]
    # The shared writer rejects the id before it touches the file.
    assert not _config(home).exists()


@pytest.mark.parametrize("code", ["disk_full", "write_failed", "backup_failed", "config_read_only"])
def test_only_io_failures_are_500(api, monkeypatch, code: str) -> None:
    """Disk/IO failures stay 5xx: a corrected request cannot fix them."""
    client, _, home, _ = api
    config = _config(home)
    original = "# untouched\n"
    config.write_text(original, encoding="utf-8")

    def explode(*args: Any, **kwargs: Any) -> None:
        raise agents_api.AgentConfigError(code, f"{code}: boom")

    monkeypatch.setattr(agents_api, "add_agent", explode)

    response = client.post(
        "/api/agents",
        json={"id": "codebuddy", "name": "CodeBuddy", "command": "x --acp", "cwd": "/tmp"},
    )

    assert response.status_code == 500, response.text
    assert response.json()["code"] == "config_write_failed"
    assert config.read_text(encoding="utf-8") == original
