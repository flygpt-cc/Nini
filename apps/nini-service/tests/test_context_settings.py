"""Context-budget settings: env overrides, invalid fallback, /api/info passthrough."""

from __future__ import annotations

from fastapi.testclient import TestClient
from nini_service.config import (
    DEFAULT_CONTEXT_CHARS,
    DEFAULT_CONTEXT_MESSAGES,
    DEFAULT_TOOL_OUTPUT_CHARS,
    Settings,
)


def _settings(tmp_path) -> Settings:
    return Settings.from_env(home=tmp_path / "home", workspace=tmp_path, watch=False)


def test_context_budget_env_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_CONTEXT_MESSAGES", "12")
    monkeypatch.setenv("NINI_CONTEXT_CHARS", "5000")
    monkeypatch.setenv("NINI_TOOL_OUTPUT_CHARS", "321")
    settings = _settings(tmp_path)
    assert settings.context_messages == 12
    assert settings.context_chars == 5000
    assert settings.tool_output_chars == 321


def test_invalid_context_budget_env_falls_back(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("NINI_CONTEXT_MESSAGES", "many")
    monkeypatch.setenv("NINI_CONTEXT_CHARS", "0")
    monkeypatch.setenv("NINI_TOOL_OUTPUT_CHARS", "-1")
    with caplog.at_level("WARNING"):
        settings = _settings(tmp_path)
    assert settings.context_messages == DEFAULT_CONTEXT_MESSAGES
    assert settings.context_chars == DEFAULT_CONTEXT_CHARS
    assert settings.tool_output_chars == DEFAULT_TOOL_OUTPUT_CHARS
    assert "NINI_CONTEXT_CHARS" in caplog.text


def test_info_exposes_context_stats_from_the_runtime(app):
    with TestClient(app) as client:
        info = client.get(
            "/api/info", headers={"Authorization": f"Bearer {app.state.token}"}
        ).json()
    # The stub never calls a model, so the key is present but null.
    assert "context" in info
    assert info["context"] is None
