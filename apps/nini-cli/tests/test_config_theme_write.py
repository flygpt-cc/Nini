"""Writing ``[appearance] theme`` to the hand-written ``config.toml`` (T419).

The TUI's ``/theme`` reuses this writer, so the guarantees live here: comments
and key order survive, the file is created when missing, the mode is kept
(0600 stays 0600) and an unknown value is rejected *before* the file is touched.
"""

from __future__ import annotations

import os
import stat
import tomllib
from pathlib import Path

import pytest
from nini_cli.config import (
    THEME_MODES,
    ConfigError,
    load_config,
    set_appearance_theme,
)
from nini_cli.tui import palette as pal


def test_set_appearance_theme_keeps_comments_and_key_order(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text(
        "# top note\n"
        'default_model = "m"\n'
        "\n"
        "[appearance]\n"
        "# palette\n"
        'scrollbar = "thin"\n'
        'theme = "dark"  # inline comment is not preserved (documented)\n'
        'language = "en"\n',
        encoding="utf-8",
    )
    set_appearance_theme("light", path)
    lines = path.read_text(encoding="utf-8").splitlines()
    assert lines[0] == "# top note"
    assert lines[1] == 'default_model = "m"'
    assert "# palette" in lines
    assert lines.index('scrollbar = "thin"') < lines.index('theme = "light"')
    assert lines.index('theme = "light"') < lines.index('language = "en"')
    assert tomllib.loads("\n".join(lines))["appearance"]["theme"] == "light"


def test_set_appearance_theme_creates_the_section_when_missing(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text('service_url = "http://127.0.0.1:4096"\n', encoding="utf-8")
    set_appearance_theme("auto", path)
    data = tomllib.loads(path.read_text(encoding="utf-8"))
    assert data["appearance"]["theme"] == "auto"
    assert data["service_url"] == "http://127.0.0.1:4096"
    assert load_config(path).appearance_theme == "auto"


def test_set_appearance_theme_keeps_the_file_mode(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    path.write_text("[appearance]\n", encoding="utf-8")
    os.chmod(path, 0o600)
    set_appearance_theme("dark", path)
    assert stat.S_IMODE(path.stat().st_mode) == 0o600


def test_set_appearance_theme_rejects_an_unknown_value_before_writing(tmp_path: Path) -> None:
    path = tmp_path / "config.toml"
    original = '[appearance]\ntheme = "dark"\n'
    path.write_text(original, encoding="utf-8")
    with pytest.raises(ValueError):
        set_appearance_theme("neon", path)
    assert path.read_text(encoding="utf-8") == original
    assert set(THEME_MODES) == {"auto", "dark", "light"}


def test_set_appearance_theme_reports_an_unreadable_path(tmp_path: Path) -> None:
    unreadable = tmp_path / "config.toml"
    unreadable.mkdir()
    with pytest.raises(ConfigError):
        set_appearance_theme("light", unreadable)


def test_requested_theme_reports_the_mode_before_resolution(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("NINI_THEME", raising=False)
    assert pal.requested_theme("auto") == ("auto", None)
    assert pal.requested_theme("light")[0] == "light"
    assert pal.requested_theme("neon")[0] == "auto"
    assert pal.requested_theme("neon")[1] is not None
    monkeypatch.setenv("NINI_THEME", "dark")
    assert pal.requested_theme("light")[0] == "dark"
