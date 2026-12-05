"""`/api/info.identity` reports the workspace identity files (docs/IDENTITY-FILES.md)."""

from __future__ import annotations

from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime import create_runtime


def _info(client: TestClient, app) -> dict:
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    response = client.get("/api/info")
    assert response.status_code == 200
    return response.json()


def test_no_identity_files_reports_an_empty_list(app) -> None:
    with TestClient(app) as client:
        info = _info(client, app)
    # Always an object: a client can render "no files" without null checks.
    assert info["identity"] == {"files": [], "chars": 0}
    # The identity files are informational only — no new capability bit.
    assert "identity" not in info["capabilities"]


def test_core_runtime_reports_the_files_it_loaded(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    (home / "IDENTITY.md").write_text("I am Nini.\n", encoding="utf-8")
    (home / "MEMORY.md").write_text("Durable conclusions live here.\n", encoding="utf-8")

    settings = Settings(home=home, workspace=workspace, e2e="off")
    runtime, source = create_runtime(settings)
    assert source == "nini_core", "the core runtime is what wires identity_home"
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        info = _info(client, app)

    identity = info["identity"]
    assert [item["name"] for item in identity["files"]] == [
        "IDENTITY.md",
        "SOUL.md",
        "USER.md",
        "MEMORY.md",
    ]
    by_name = {item["name"]: item for item in identity["files"]}
    assert by_name["IDENTITY.md"]["status"] == "loaded"
    assert by_name["MEMORY.md"]["status"] == "loaded"
    assert by_name["SOUL.md"]["status"] == "skipped_missing"
    assert identity["chars"] > 0
    # The same text the API describes is what the agent will send.
    assert "I am Nini." in runtime.agent.system_prompt
    assert "Durable conclusions live here." in runtime.agent.system_prompt
    # Contents are never exposed through the API — names/statuses only.
    assert "I am Nini." not in str(identity)
