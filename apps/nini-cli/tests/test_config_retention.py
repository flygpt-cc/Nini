"""``local_retention`` in ``~/.nini/config.toml`` and ``NINI_LOCAL_RETENTION``.

Precedence is the config-file convention: defaults < file < environment. A
value below the floor is rejected with the floor named — the effective value
stays the default, and it is never silently turned into 3.
"""

from __future__ import annotations

import stat
from pathlib import Path

from nini_cli.config import ConfigError, load_config, set_local_retention


def test_default_is_six_months_from_the_default_source(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    config = load_config()
    assert config.local_retention == 6
    assert config.local_retention_source == "default"


def test_file_value_is_read(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    (tmp_path / "config.toml").write_text("local_retention = 12\n", encoding="utf-8")
    config = load_config()
    assert config.local_retention == 12
    assert config.local_retention_source == str(tmp_path / "config.toml")


def test_file_permanent_is_read(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    (tmp_path / "config.toml").write_text('local_retention = "permanent"\n', encoding="utf-8")
    assert load_config().local_retention == "permanent"


def test_below_floor_warns_and_keeps_six_not_three(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    (tmp_path / "config.toml").write_text("local_retention = 2\n", encoding="utf-8")
    config = load_config()
    assert config.local_retention == 6, "a rejected value must not be clamped to 3"
    assert config.local_retention_source == "default"
    assert any("at least 3" in warning for warning in config.warnings), config.warnings
    assert any("not clamped" in warning for warning in config.warnings), config.warnings


def test_invalid_file_value_warns_and_uses_the_default(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    (tmp_path / "config.toml").write_text('local_retention = "soon"\n', encoding="utf-8")
    config = load_config()
    assert config.local_retention == 6
    assert any("permanent" in warning for warning in config.warnings), config.warnings


def test_environment_wins_over_the_file(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("local_retention = 12\n", encoding="utf-8")
    monkeypatch.setenv("NINI_LOCAL_RETENTION", "24")
    config = load_config()
    assert config.local_retention == 24
    assert config.local_retention_source == "env"


def test_rejected_environment_value_keeps_the_file_value(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("local_retention = 12\n", encoding="utf-8")
    monkeypatch.setenv("NINI_LOCAL_RETENTION", "1")
    config = load_config()
    assert config.local_retention == 12
    assert config.local_retention_source == str(tmp_path / "config.toml")
    assert any("env:" in warning for warning in config.warnings), config.warnings


def test_set_writes_a_new_file(tmp_path: Path) -> None:
    target = tmp_path / "config.toml"
    set_local_retention(9, target)
    assert target.read_text(encoding="utf-8") == "local_retention = 9\n"


def test_set_permanent_is_quoted_toml(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    target = tmp_path / "config.toml"
    set_local_retention("permanent", target)
    assert target.read_text(encoding="utf-8") == 'local_retention = "permanent"\n'
    assert load_config(target).local_retention == "permanent"


def test_set_preserves_comments_and_other_keys(tmp_path: Path) -> None:
    target = tmp_path / "config.toml"
    target.write_text(
        '# hand written\nservice_url = "http://x"\nlocal_retention = 6\n\n'
        '[appearance]\nlanguage = "zh"  # keep me\n',
        encoding="utf-8",
    )
    set_local_retention(18, target)
    text = target.read_text(encoding="utf-8")
    assert "# hand written" in text
    assert 'service_url = "http://x"' in text
    assert 'language = "zh"  # keep me' in text
    assert "local_retention = 18" in text
    assert text.count("local_retention") == 1


def test_set_inserts_above_the_first_section_without_breaking_it(
    tmp_path: Path, monkeypatch
) -> None:
    monkeypatch.delenv("NINI_LOCAL_RETENTION", raising=False)
    target = tmp_path / "config.toml"
    target.write_text('[appearance]\nlanguage = "en"\n', encoding="utf-8")
    set_local_retention(3, target)
    text = target.read_text(encoding="utf-8")
    assert text == 'local_retention = 3\n[appearance]\nlanguage = "en"\n'
    assert load_config(target).local_retention == 3


def test_set_below_the_floor_raises_and_writes_nothing(tmp_path: Path) -> None:
    target = tmp_path / "config.toml"
    target.write_text("local_retention = 12\n", encoding="utf-8")
    try:
        set_local_retention(2, target)
    except ValueError as exc:
        assert "at least 3 months" in str(exc)
    else:  # pragma: no cover - the reject is the point
        raise AssertionError("a below-floor value must be rejected")
    assert target.read_text(encoding="utf-8") == "local_retention = 12\n"


def test_set_keeps_the_file_mode(tmp_path: Path) -> None:
    target = tmp_path / "config.toml"
    target.write_text("theme = 'dark'\n", encoding="utf-8")
    target.chmod(0o600)
    set_local_retention(6, target)
    assert stat.S_IMODE(target.stat().st_mode) == 0o600


def test_set_reports_a_read_error(tmp_path: Path, monkeypatch) -> None:
    target = tmp_path / "config.toml"
    target.mkdir()  # a directory where a file is expected
    try:
        set_local_retention(6, target)
    except ConfigError:
        pass
    else:  # pragma: no cover
        raise AssertionError("an unreadable config must raise ConfigError")
