"""Runtime theme switching: ``/theme dark|light|auto`` in the TUI (T419).

The switch has to be **immediate** (a repaint, not a restart), must keep the
transcript / draft / scroll position, and must persist ``[appearance] theme``
without destroying the rest of the hand-written config file.  A failed write
keeps the repaint and says so — it never rolls the palette back.

Every case pins the environment itself (``NINI_THEME`` / ``COLORFGBG``), because
``tests/conftest.py`` sets ``NINI_THEME=dark`` for the hex assertions elsewhere.
"""

from __future__ import annotations

import tomllib
from pathlib import Path
from typing import Any

import pytest
from nini_cli.tui import palette as pal
from nini_cli.tui.widgets import COMMANDS
from rich.color import Color
from test_tui_app import FakeClient, settle, tui
from test_tui_performance import long_history

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _isolated_home(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Any:
    """``$NINI_HOME`` off the real home and the dark palette put back after each case."""

    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    yield
    pal.activate("dark")


async def _run_command(app: Any, pilot: Any, line: str) -> None:
    app.prompt.focus()
    app.prompt.load_text(line)
    await pilot.press("enter")
    await settle(pilot, 0.2)
    await pilot.pause()


def _config_text(tmp_path: Path) -> str:
    return (tmp_path / "config.toml").read_text(encoding="utf-8")


# --------------------------------------------------------------- /theme (bare)
async def test_theme_without_argument_names_the_current_theme_and_values(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("NINI_THEME", "dark")
    async with tui(FakeClient(messages=[])) as (app, pilot):
        assert app.palette_name == "dark"
        await _run_command(app, pilot, "/theme")
        text = app.transcript.visible_text(20)
        assert "深色" in text  # current theme, localized
        assert "/theme dark" in text and "/theme auto" in text


# ------------------------------------------------------- /theme light (repaint)
async def test_theme_switches_to_light_without_losing_transcript_draft_or_scroll(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_THEME", "dark")
    (tmp_path / "config.toml").write_text(
        "# my notes stay here\n"
        "[appearance]\n"
        'language = "zh"  # keep this comment\n'
        'scrollbar = "thin"\n',
        encoding="utf-8",
    )
    async with tui(FakeClient(messages=long_history(60))) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        transcript.scroll_to(y=max(1, transcript.max_scroll_y // 2), animate=False)
        await pilot.pause()
        assert transcript.scroll_offset.y > 0
        offset = transcript.scroll_offset.y
        from_bottom = int(transcript.max_scroll_y - offset)
        viewport = transcript.visible_text(6)

        await _run_command(app, pilot, "/theme light")
        await app.wait_layout()
        await pilot.pause()

        # -- the repaint is real, not a config edit for the next launch ------
        assert app.palette_name == "light"
        assert app.theme == "textual-light"
        assert app.current_theme.dark is False
        assert app.screen.styles.background.hex == pal.LIGHT.INK
        assert app.status_bar.styles.background.hex == pal.LIGHT.INK
        first = list(transcript.render_line(0))[0]
        assert first.style is not None
        assert first.style.bgcolor == Color.parse(pal.LIGHT.INK)

        # -- nothing the user was holding is gone ---------------------------
        assert transcript.visible_text(6) == viewport
        # The notice for the switch itself appends a row at the tail (offset
        # stays put because the reader is not following); what must not move is
        # the line the cursor is on.
        assert transcript.scroll_offset.y == offset
        assert int(transcript.max_scroll_y) >= from_bottom + offset

        # A draft surviving the repaint: switch straight from the handler (the
        # `/theme` line itself is the draft when it goes through the prompt).
        app.prompt.focus()
        app.prompt.load_text("a draft in progress")
        await app._set_interface_theme("dark")
        await pilot.pause()
        assert app.prompt.text == "a draft in progress"
        assert app.palette_name == "dark"

        # -- and the file keeps its comments, order and sibling keys --------
        data = tomllib.loads(_config_text(tmp_path))
        assert data["appearance"]["theme"] == "dark"
        assert data["appearance"]["language"] == "zh"
        assert data["appearance"]["scrollbar"] == "thin"
        assert "# my notes stay here" in _config_text(tmp_path)
        # Back to light so the tree was exercised both ways on the same file.
        await app._set_interface_theme("light")
        await pilot.pause()
        assert tomllib.loads(_config_text(tmp_path))["appearance"]["theme"] == "light"


async def test_theme_switches_back_to_dark(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    monkeypatch.setenv("NINI_THEME", "light")
    (tmp_path / "config.toml").write_text('[appearance]\ntheme = "light"\n', encoding="utf-8")
    async with tui(FakeClient(messages=[])) as (app, pilot):
        assert app.palette_name == "light"
        await _run_command(app, pilot, "/theme dark")
        await pilot.pause()
        assert app.palette_name == "dark"
        assert app.theme == "textual-dark"
        assert app.screen.styles.background.hex == pal.DARK.INK
    assert tomllib.loads(_config_text(tmp_path))["appearance"]["theme"] == "dark"


# ---------------------------------------------------------------- /theme auto
async def test_theme_auto_resolves_the_terminal_and_says_what_landed(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.setenv("COLORFGBG", "0;15")  # light terminal
    (tmp_path / "config.toml").write_text('[appearance]\ntheme = "dark"\n', encoding="utf-8")
    async with tui(FakeClient(messages=[])) as (app, pilot):
        assert app.palette_name == "light"  # auto already resolves light here
        await _run_command(app, pilot, "/theme auto")
        await pilot.pause()
        assert app.palette_name == "light"
        text = app.transcript.visible_text(20)
        # The user typed `auto`; the notice names what it landed on.
        assert "浅色" in text
    assert tomllib.loads(_config_text(tmp_path))["appearance"]["theme"] == "auto"


async def test_theme_auto_resolves_dark_on_a_dark_terminal(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.delenv("COLORFGBG", raising=False)
    async with tui(FakeClient(messages=[])) as (app, pilot):
        await _run_command(app, pilot, "/theme auto")
        await pilot.pause()
        assert app.palette_name == "dark"
        assert "深色" in app.transcript.visible_text(20)


# ------------------------------------------------------------- /theme <bad>
async def test_theme_rejects_an_unknown_value_without_touching_the_config(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_THEME", "dark")
    original = '# pinned by hand\n[appearance]\ntheme = "dark"\n'
    (tmp_path / "config.toml").write_text(original, encoding="utf-8")
    async with tui(FakeClient(messages=[])) as (app, pilot):
        await _run_command(app, pilot, "/theme violet")
        assert app.palette_name == "dark"
        assert app.prompt_notice.visible
        notice = str(app.prompt_notice.render())
        assert "未知主题" in notice or "Unknown theme" in notice
    assert _config_text(tmp_path) == original


# ------------------------------------------------------- write failure is loud
async def test_theme_write_failure_keeps_the_switch_and_says_unsaved(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("NINI_THEME", "dark")
    # `config.toml` as a directory: reading it raises OSError → ConfigError.
    (tmp_path / "config.toml").mkdir()
    async with tui(FakeClient(messages=[])) as (app, pilot):
        await _run_command(app, pilot, "/theme light")
        await pilot.pause()
        # The repaint happened anyway…
        assert app.palette_name == "light"
        assert app.screen.styles.background.hex == pal.LIGHT.INK
        # …and the failure is visible, not swallowed.
        assert app.prompt_notice.visible
        notice = str(app.prompt_notice.render())
        assert "未写入" in notice or "not saved" in notice


# ------------------------------------------------------------------ command menu
async def test_theme_is_offered_next_to_lang() -> None:
    async with tui(FakeClient(messages=[])) as (app, pilot):
        names = [command.name for command in COMMANDS]
        assert "theme" in names
        descriptions = {command.name: command.description for command in COMMANDS}
        assert "主题" in descriptions["theme"] or "theme" in descriptions["theme"]

        app.prompt.focus()
        await pilot.press("/", "t", "h", "e")
        await settle(pilot, 0.2)
        assert app.file_complete.visible
        assert app.file_complete.mode == "command"
        options = app.file_complete.query_one("#file-complete-list").options
        labels = [str(option.prompt.plain) for option in options if not option.disabled]
        assert any(label.startswith("/theme") for label in labels)
