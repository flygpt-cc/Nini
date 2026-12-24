"""T1392: `events` maintenance config knobs — defaults, env > config.toml > defaults,
clamping and disable semantics."""

from __future__ import annotations

from pathlib import Path

import pytest
from nini_service.config import (
    DEFAULT_EVENTS_MAINTENANCE_DELAY_S,
    DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S,
    DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS,
    DEFAULT_EVENTS_PROTECT_SEQ,
    DEFAULT_EVENTS_PRUNE_BATCH,
    DEFAULT_EVENTS_RETENTION_DAYS,
    MAX_EVENTS_PRUNE_BATCH,
    MIN_EVENTS_PROTECT_SEQ,
    MIN_EVENTS_PRUNE_BATCH,
    Settings,
)

_EVENT_ENV = (
    "NINI_EVENTS_MAINTENANCE",
    "NINI_EVENTS_RETENTION_DAYS",
    "NINI_EVENTS_PART_UPDATED_RETENTION_DAYS",
    "NINI_EVENTS_PROTECT_SEQ",
    "NINI_EVENTS_PRUNE_BATCH",
    "NINI_EVENTS_MAINTENANCE_INTERVAL_S",
    "NINI_EVENTS_MAINTENANCE_DELAY_S",
)


@pytest.fixture(autouse=True)
def _clean_events_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in _EVENT_ENV:
        monkeypatch.delenv(name, raising=False)


def _from_env(home: Path, workspace: Path) -> Settings:
    return Settings.from_env(home=home, workspace=workspace, watch=False)


def test_defaults(tmp_path: Path) -> None:
    settings = Settings(home=tmp_path / "home", workspace=tmp_path)
    assert settings.events_maintenance is True
    assert settings.events_retention_days == DEFAULT_EVENTS_RETENTION_DAYS == 7
    assert settings.events_part_updated_retention_days == DEFAULT_EVENTS_PART_UPDATED_RETENTION_DAYS
    assert settings.events_part_updated_retention_days == 30
    assert settings.events_protect_seq == DEFAULT_EVENTS_PROTECT_SEQ == 100_000
    assert settings.events_prune_batch == DEFAULT_EVENTS_PRUNE_BATCH == 50_000
    assert settings.events_maintenance_interval_s == DEFAULT_EVENTS_MAINTENANCE_INTERVAL_S == 21_600
    assert settings.events_maintenance_delay_s == DEFAULT_EVENTS_MAINTENANCE_DELAY_S == 300
    assert settings.event_archive_dir == tmp_path / "home" / "archive"


def test_from_env_defaults(tmp_path: Path) -> None:
    settings = _from_env(tmp_path / "home", tmp_path)
    assert settings.events_maintenance is True
    assert settings.events_retention_days == 7
    assert settings.events_part_updated_retention_days == 30
    assert settings.events_protect_seq == 100_000
    assert settings.events_prune_batch == 50_000
    assert settings.events_maintenance_interval_s == 21_600.0
    assert settings.events_maintenance_delay_s == 300.0


def test_config_toml_then_env_precedence(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        "\n".join(
            (
                "[runtime]",
                "events_maintenance = false",
                "events_retention_days = 3",
                "events_part_updated_retention_days = 9",
                "events_protect_seq = 20000",
                "events_prune_batch = 500",
                "events_maintenance_interval_s = 120",
                "events_maintenance_delay_s = 0",
            )
        ),
        encoding="utf-8",
    )
    settings = _from_env(home, tmp_path)
    assert settings.events_maintenance is False
    assert settings.events_retention_days == 3
    assert settings.events_part_updated_retention_days == 9
    assert settings.events_protect_seq == 20_000
    assert settings.events_prune_batch == 500
    assert settings.events_maintenance_interval_s == 120.0
    assert settings.events_maintenance_delay_s == 0.0

    # Environment wins over [runtime] for the keys it sets.
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE", "1")
    monkeypatch.setenv("NINI_EVENTS_RETENTION_DAYS", "11")
    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "1234")
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE_DELAY_S", "5")
    settings = _from_env(home, tmp_path)
    assert settings.events_maintenance is True
    assert settings.events_retention_days == 11
    assert settings.events_prune_batch == 1234
    assert settings.events_maintenance_delay_s == 5.0
    # Untouched keys still come from config.toml.
    assert settings.events_part_updated_retention_days == 9
    assert settings.events_protect_seq == 20_000
    assert settings.events_maintenance_interval_s == 120.0


def test_invalid_values_warn_and_fall_back(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE", "maybe")
    monkeypatch.setenv("NINI_EVENTS_RETENTION_DAYS", "many")
    monkeypatch.setenv("NINI_EVENTS_PART_UPDATED_RETENTION_DAYS", "-3")
    monkeypatch.setenv("NINI_EVENTS_PROTECT_SEQ", "big")
    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "0.5")
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE_INTERVAL_S", "0")
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE_DELAY_S", "-1")
    with caplog.at_level("WARNING"):
        settings = _from_env(tmp_path / "home", tmp_path)
    assert settings.events_maintenance is True
    assert settings.events_retention_days == 7
    assert settings.events_part_updated_retention_days == 30
    assert settings.events_protect_seq == 100_000
    assert settings.events_prune_batch == 50_000
    assert settings.events_maintenance_interval_s == 21_600.0
    assert settings.events_maintenance_delay_s == 300.0
    for name in _EVENT_ENV:
        assert name in caplog.text


def test_clamping_and_disable(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("NINI_EVENTS_PROTECT_SEQ", "100")
    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "5")
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE_DELAY_S", "0")
    monkeypatch.setenv("NINI_EVENTS_RETENTION_DAYS", "0")
    monkeypatch.setenv("NINI_EVENTS_PART_UPDATED_RETENTION_DAYS", "0")
    settings = _from_env(tmp_path / "home", tmp_path)
    assert settings.events_protect_seq == MIN_EVENTS_PROTECT_SEQ == 5000
    assert settings.events_prune_batch == MIN_EVENTS_PRUNE_BATCH == 100
    assert settings.events_maintenance_delay_s == 0.0
    assert settings.events_retention_days == 0
    assert settings.events_part_updated_retention_days == 0

    monkeypatch.setenv("NINI_EVENTS_PRUNE_BATCH", "999999")
    monkeypatch.setenv("NINI_EVENTS_PROTECT_SEQ", "0")
    settings = _from_env(tmp_path / "home", tmp_path)
    assert settings.events_prune_batch == MAX_EVENTS_PRUNE_BATCH == 200_000
    assert settings.events_protect_seq == MIN_EVENTS_PROTECT_SEQ  # 0 clamps up


@pytest.mark.parametrize("raw", ["0", "false", "off", "no", "FALSE"])
def test_false_values_disable_maintenance(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("NINI_EVENTS_MAINTENANCE", raw)
    assert _from_env(tmp_path / "home", tmp_path).events_maintenance is False


def test_config_toml_only_disable(tmp_path: Path) -> None:
    home = tmp_path / "home"
    home.mkdir()
    (home / "config.toml").write_text(
        "[runtime]\nevents_maintenance = 0\nevents_retention_days = 0\n",
        encoding="utf-8",
    )
    settings = _from_env(home, tmp_path)
    assert settings.events_maintenance is False
    assert settings.events_retention_days == 0
