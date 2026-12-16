"""`/api/info.prompt`: prompt-engineering metadata, never the prompt text."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from nini_core.autocompact import COMPACTION_PROMPT_VERSION
from nini_core.prompts import PROMPT_VERSION
from nini_service.app import create_app
from nini_service.config import Settings
from nini_service.runtime import create_runtime


def _info(client: TestClient, app) -> dict:
    client.headers["Authorization"] = f"Bearer {app.state.token}"
    response = client.get("/api/info")
    assert response.status_code == 200
    return response.json()


def test_stub_runtime_reports_a_null_prompt_block(app) -> None:
    with TestClient(app) as client:
        info = _info(client, app)
    # Always present (clients can key off it without null checks on the key).
    assert "prompt" in info
    assert info["prompt"] is None


def test_core_runtime_reports_prompt_metadata_without_leaking_the_prompt(
    workspace: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("NINI_RUNTIME", raising=False)
    for key in ("NINI_BASE_URL", "NINI_API_KEY", "NINI_MODEL"):
        monkeypatch.delenv(key, raising=False)
    home = tmp_path / "home"
    home.mkdir()
    monkeypatch.setenv("NINI_HOME", str(home))
    secret = "SECRET-IDENTITY-TEXT-T1324"
    (home / "IDENTITY.md").write_text(secret + "\n", encoding="utf-8")

    settings = Settings(home=home, workspace=workspace, e2e="off")
    runtime, source = create_runtime(settings)
    assert source == "nini_core"
    app = create_app(settings=settings, runtime=runtime)
    with TestClient(app) as client:
        info = _info(client, app)

    prompt = info["prompt"]
    assert isinstance(prompt, dict)
    assert prompt["prompt_version"] == PROMPT_VERSION
    assert isinstance(prompt["prompt_version"], int)
    assert prompt["profile"] == "default"
    assert prompt["base_chars"] > 400
    assert prompt["tool_guidance_chars"] > 0
    assert prompt["environment_chars"] > 0
    assert prompt["compaction_prompt_version"] == COMPACTION_PROMPT_VERSION
    assert prompt["auto"] is True
    # Existing fields stay intact.
    assert info["context"] is not None
    assert info["identity"]["chars"] > 0
    assert "instructions" in info and "identity" in info
    # Metadata only: never the prompt text or identity file contents.
    dumped = json.dumps(info, ensure_ascii=False)
    assert "You are Nini" not in dumped
    assert "# Tool guidance" not in dumped
    assert secret not in dumped
