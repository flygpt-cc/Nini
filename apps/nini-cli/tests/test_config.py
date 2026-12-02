"""Config file + environment override precedence."""

from __future__ import annotations

from pathlib import Path

import pytest
from nini_cli.config import ConfigError, load_config


def test_defaults_when_file_missing(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_SERVICE_URL", raising=False)
    config = load_config()
    assert config.service_url == "http://127.0.0.1:4096"
    assert config.source is None


def test_reads_toml(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text(
        'service_url = "http://127.0.0.1:5000"\nrelay_url = "wss://relay.test"\n'
        'default_model = "m2"\ntheme = "light"\n',
        encoding="utf-8",
    )
    config = load_config()
    assert config.service_url == "http://127.0.0.1:5000"
    assert config.relay_url == "wss://relay.test"
    assert config.default_model == "m2"
    assert config.theme == "light"
    assert config.source == tmp_path / "config.toml"


def test_env_overrides_file(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text(
        'service_url = "http://127.0.0.1:5000"\n', encoding="utf-8"
    )
    monkeypatch.setenv("NINI_SERVICE_URL", "http://elsewhere:1234/")
    config = load_config()
    assert config.service_url == "http://elsewhere:1234"


def test_invalid_toml_raises(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("this is = = not toml", encoding="utf-8")
    with pytest.raises(ConfigError):
        load_config()


def test_wrong_type_raises(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("service_url = 42\n", encoding="utf-8")
    with pytest.raises(ConfigError):
        load_config()


def test_auto_start_defaults_true(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    assert load_config().auto_start is True


def test_auto_start_reads_toml_false(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("auto_start = false\n", encoding="utf-8")
    assert load_config().auto_start is False


def test_auto_start_rejects_non_bool(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text('auto_start = "nope"\n', encoding="utf-8")
    with pytest.raises(ConfigError):
        load_config()
