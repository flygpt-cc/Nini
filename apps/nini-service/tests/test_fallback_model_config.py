"""2026-12-31 stop-loss: `fallback_model` config plumbing.

* ``Settings`` parses ``NINI_FALLBACK_MODEL`` > ``config.toml``
  ``[runtime] fallback_model`` > ``""`` (blank / non-string falls back to ``""``);
* ``_instantiate`` forwards the value to the core runtime (and its Agent);
* ``/api/info`` exposes the configured reference additively.
"""

from __future__ import annotations

import pytest
from nini_service.config import Settings
from nini_service.runtime import _instantiate


def _settings(tmp_path) -> Settings:
    return Settings.from_env(home=tmp_path / "home", workspace=tmp_path, watch=False)


def _write_runtime_config(tmp_path, body: str) -> None:
    home = tmp_path / "home"
    home.mkdir(parents=True, exist_ok=True)
    (home / "config.toml").write_text(body, encoding="utf-8")


def test_fallback_model_defaults_to_empty(tmp_path, monkeypatch):
    monkeypatch.delenv("NINI_FALLBACK_MODEL", raising=False)
    assert _settings(tmp_path).fallback_model == ""


def test_fallback_model_env_wins(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "  fb/alt  ")
    _write_runtime_config(tmp_path, '[runtime]\nfallback_model = "toml/model"\n')
    assert _settings(tmp_path).fallback_model == "fb/alt"


def test_fallback_model_from_config_toml(tmp_path, monkeypatch):
    monkeypatch.delenv("NINI_FALLBACK_MODEL", raising=False)
    _write_runtime_config(tmp_path, '[runtime]\nkind = "core"\nfallback_model = "fb/alt"\n')
    assert _settings(tmp_path).fallback_model == "fb/alt"


def test_fallback_model_blank_and_non_string_fall_back(tmp_path, monkeypatch, caplog):
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "   ")
    _write_runtime_config(tmp_path, '[runtime]\nfallback_model = "fb/toml"\n')
    # A blank env is treated as absent → the config.toml value applies.
    assert _settings(tmp_path).fallback_model == "fb/toml"

    monkeypatch.delenv("NINI_FALLBACK_MODEL", raising=False)
    _write_runtime_config(tmp_path, "[runtime]\nfallback_model = 123\n")
    with caplog.at_level("WARNING", logger="nini_service.config"):
        settings = _settings(tmp_path)
    assert settings.fallback_model == ""
    assert "fallback_model" in caplog.text

    _write_runtime_config(tmp_path, '[runtime]\nfallback_model = "   "\n')
    assert _settings(tmp_path).fallback_model == ""


def test_instantiate_forwards_fallback_model(tmp_path):
    class Accepting:
        def __init__(self, workspace=None, **kwargs):
            self.received = kwargs

    settings = Settings(
        home=tmp_path / "home",
        workspace=tmp_path,
        watch_files=False,
        fallback_model="fb/alt",
    )
    runtime = _instantiate(Accepting, settings)
    assert runtime is not None
    assert runtime.received["fallback_model"] == "fb/alt"


def test_core_runtime_receives_the_fallback_model(tmp_path, monkeypatch):
    core_api = pytest.importorskip("nini_core.api")
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "fb/alt")
    settings = _settings(tmp_path)
    runtime = _instantiate(core_api.SqliteRuntime, settings)
    assert runtime is not None
    assert runtime.fallback_model == "fb/alt"
    assert runtime.agent.fallback_model == "fb/alt"
    assert runtime.info()["fallback_model"] == "fb/alt"


def test_info_exposes_fallback_model_null_for_stub(client):
    info = client.get("/api/info").json()
    assert info["fallback_model"] is None
