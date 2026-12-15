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


def test_t829_delete_identity_refreshes_the_runtime_and_leaves_user_id_alone(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The real core runtime's `/api/info.identity` updates at once.

    Correction to the T829 card's expectation: deleting the four workspace
    files must NOT change `/api/info.user_id` — that is the machine identity
    (host + OS account fingerprint, docs/IDENTITY.md), stable by design. What
    changes immediately is `/api/info.identity` (all files `skipped_missing`,
    `chars: 0`) and the agent system prompt.
    """
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    home = tmp_path / "home"
    home.mkdir()
    (home / "IDENTITY.md").write_text("I am Nini.\n", encoding="utf-8")
    (home / "SOUL.md").write_text("calm\n", encoding="utf-8")
    settings = Settings(home=home, workspace=workspace, e2e="off")
    runtime, source = create_runtime(settings)
    assert source == "nini_core"
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        client.headers["Authorization"] = f"Bearer {app.state.token}"
        before = _info(client, app)
        assert before["identity"]["chars"] > 0
        assert "I am Nini." in runtime.agent.system_prompt
        user_id_before = before["user_id"]

        deleted = client.delete("/api/identity")
        assert deleted.status_code == 200, deleted.text
        assert deleted.json()["removed"] == 2
        after = _info(client, app)
        assert after["identity"]["chars"] == 0
        assert {item["status"] for item in after["identity"]["files"]} == {"skipped_missing"}
        assert "I am Nini." not in runtime.agent.system_prompt
        assert after["user_id"] == user_id_before, "machine identity is stable by design"
