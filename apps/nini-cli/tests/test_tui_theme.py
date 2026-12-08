"""Theme resolution + light-palette rendering tests.

The TUI follows the terminal by default (``theme = "auto"``), so every
colour assertion here is made against an explicit palette instead of the
developer's terminal: the suite sets ``NINI_THEME=dark`` in ``conftest.py`` and
these tests remove it when they exercise ``auto``.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

import pytest
from nini_cli.config import load_config
from nini_cli.tui import palette as pal
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.render import render_message
from rich.color import Color
from rich.console import Console

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _restore_dark_palette() -> Any:
    """Rendering tests share the process-wide active palette; put dark back."""

    yield
    pal.activate("dark")


def _luminance(colour: str) -> float:
    value = colour.lstrip("#")
    channels = [int(value[index : index + 2], 16) / 255 for index in (0, 2, 4)]

    def linear(channel: float) -> float:
        return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4

    red, green, blue = (linear(channel) for channel in channels)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def contrast_on(foreground: str, background: str) -> float:
    lighter = max(_luminance(foreground), _luminance(background))
    darker = min(_luminance(foreground), _luminance(background))
    return (lighter + 0.05) / (darker + 0.05)


def _console(width: int = 70) -> Console:
    return Console(
        width=width,
        color_system="truecolor",
        force_terminal=False,
        theme=pal.nini_theme(),
    )


def _message_parts() -> tuple[MessageData, list[PartData]]:
    message = MessageData(
        id="m1", session="s1", role="assistant", created_at="2026-12-02T10:00:00Z"
    )
    text = PartData(
        id="p1",
        message_id="m1",
        type="text",
        text="## 渲染\n\n正文与 `inline` 代码\n\n```py\nx = 1\n```\n",
    )
    tool = PartData(
        id="p2",
        message_id="m1",
        type="tool",
        tool_name="bash",
        tool_input={"command": "ls -la"},
        output="line one\nline two",
        status="completed",
        duration_ms=12,
    )
    for part in (text, tool):
        message.parts.append(part.id)
    return message, [text, tool]


# ---------------------------------------------------------------- resolution
async def test_env_beats_config_for_the_tui_theme() -> None:
    assert pal.resolve_theme("light", {"NINI_THEME": "dark"}) == ("dark", None)
    assert pal.resolve_theme("dark", {"NINI_THEME": "light"}) == ("light", None)


@pytest.mark.parametrize(
    ("colorfgbg", "expected"),
    [
        ("0;15", "light"),
        ("15;0", "dark"),
        ("0;7", "light"),
        ("0;0", "dark"),
        ("", "dark"),
        ("garbage", "dark"),
    ],
)
async def test_auto_reads_colorfgbg(colorfgbg: str, expected: str) -> None:
    env = {"COLORFGBG": colorfgbg} if colorfgbg else {}
    assert pal.resolve_theme("auto", env)[0] == expected
    assert pal.resolve_theme(None, env)[0] == expected


async def test_invalid_theme_falls_back_to_auto_with_a_warning() -> None:
    name, warning = pal.resolve_theme("neon", {"COLORFGBG": "0;15"})
    assert name == "light"
    assert warning is not None and "neon" in warning and "auto" in warning
    name, warning = pal.resolve_theme(None, {"NINI_THEME": "blue"})
    assert name == "dark"
    assert warning is not None and "NINI_THEME" in warning


# -------------------------------------------------------------------- config
async def test_config_reads_appearance_theme(tmp_path: Path, monkeypatch: Any) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text('[appearance]\ntheme = "light"\n', encoding="utf-8")
    config = load_config()
    assert config.appearance_theme == "light"
    assert config.warnings == []


async def test_config_bad_appearance_theme_is_a_warning_not_an_error(
    tmp_path: Path, monkeypatch: Any
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text("[appearance]\ntheme = 42\n", encoding="utf-8")
    config = load_config()
    assert config.appearance_theme == "auto"
    assert config.warnings and "appearance.theme" in config.warnings[0]


async def test_config_appearance_must_be_a_table(tmp_path: Path, monkeypatch: Any) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text('appearance = "light"\n', encoding="utf-8")
    config = load_config()
    assert config.appearance_theme == "auto"
    assert config.warnings


# ------------------------------------------------------------------ contrast
async def test_light_palette_meets_the_contrast_gates() -> None:
    light = pal.LIGHT
    assert contrast_on(light.TEXT, light.INK) >= 7.0  # body
    assert contrast_on(light.DIM, light.INK) >= 4.5  # secondary
    assert contrast_on(light.FAINT, light.INK) >= 4.5  # metadata
    assert contrast_on(light.WARN, light.INK) >= 4.5
    assert contrast_on(light.ERR, light.INK) >= 4.5
    assert contrast_on(light.CODE_TEXT, light.INLINE_BG) >= 7.0
    # The dark palette must stay exactly what it was.
    assert contrast_on(pal.DARK.TEXT, pal.DARK.INK) >= 7.0


# ------------------------------------------------------------- light renders
async def test_light_transcript_has_no_dark_background_leftovers() -> None:
    pal.activate("light")
    message, parts = _message_parts()
    strips, _ = render_message(message, parts, 70, _console(70))
    assert strips
    for strip in strips:
        for segment in strip:
            style = segment.style
            assert style is not None and style.bgcolor is not None, segment.text
            triplet = style.bgcolor.get_truecolor()
            assert triplet.red + triplet.green + triplet.blue > 480, (
                f"{segment.text!r} is painted on a dark background {triplet}"
            )
    # The code block keeps its own (white) plate.
    plate = next(s for strip in strips for s in strip if s.text.strip() == "x")
    assert plate.style is not None
    assert plate.style.bgcolor == Color.parse(pal.LIGHT.PANEL)


async def test_light_theme_survives_switching_back_to_dark() -> None:
    """The markdown cache must not pin one palette's colours for the other."""

    import nini_cli.tui.markdown as md

    renderer = md.MarkdownRenderer()
    text = "```py\nx = 1\n```\n"
    pal.activate("light")
    light_lines = renderer.render("k", text, 40, _console(40))

    def plates(lines: Any) -> set[tuple[int, int, int]]:
        out = set()
        for line in lines:
            for segment in line.render(_console(40)):
                if segment.style is not None and segment.style.bgcolor is not None:
                    triplet = segment.style.bgcolor.get_truecolor()
                    out.add((triplet.red, triplet.green, triplet.blue))
        return out

    assert (255, 255, 255) in plates(light_lines)
    pal.activate("dark")
    dark_lines = renderer.render("k", text, 40, _console(40))
    assert (10, 10, 10) in plates(dark_lines)


# --------------------------------------------------------------- app wiring
async def test_app_pins_textual_light_and_light_chrome(monkeypatch: Any) -> None:
    from test_tui_app import FakeClient

    monkeypatch.setenv("NINI_THEME", "light")
    app = NiniTUIApp(client=FakeClient(), reconnect_initial=0.05, flush_interval=0.02)
    assert app.palette_name == "light"
    assert app.theme == "textual-light"

    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        assert app.current_theme.dark is False
        assert app.screen.styles.background.hex == pal.LIGHT.INK
        assert app.status_bar.styles.background.hex == pal.LIGHT.INK
        assert app.status_bar.styles.color.hex == pal.LIGHT.DIM
        # The prompt is a floating card: a rounded border on all four sides over
        # the lifted `$nini-overlay` plate (not the page colour).
        for side in ("border_top", "border_left", "border_right", "border_bottom"):
            assert getattr(app.prompt.styles, side)[0] == "round", side
            assert getattr(app.prompt.styles, side)[1].hex in {pal.LIGHT.EDGE, pal.LIGHT.BRAND}
        assert app.prompt.styles.background.hex == pal.LIGHT.OVERLAY
        first = list(app.transcript.render_line(0))[0]
        assert first.style is not None
        assert first.style.bgcolor == Color.parse(pal.LIGHT.INK)


async def test_auto_picks_light_on_a_light_terminal(monkeypatch: Any) -> None:
    from test_tui_app import FakeClient

    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.setenv("COLORFGBG", "0;15")
    app = NiniTUIApp(client=FakeClient(), reconnect_initial=0.05, flush_interval=0.02)
    assert app.palette_name == "light"
    async with app.run_test(size=(80, 24)) as pilot:
        await pilot.pause()
        assert app.theme == "textual-light"


async def test_config_theme_is_used_when_env_is_absent(monkeypatch: Any) -> None:
    from test_tui_app import FakeClient

    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.delenv("COLORFGBG", raising=False)

    class Config:
        appearance_theme = "light"

    app = NiniTUIApp(
        client=FakeClient(), config=Config(), reconnect_initial=0.05, flush_interval=0.02
    )
    assert app.palette_name == "light"
    assert app.theme_warning is None


async def test_invalid_config_theme_raises_a_visible_warning(monkeypatch: Any) -> None:
    from test_tui_app import FakeClient

    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.delenv("COLORFGBG", raising=False)

    class Config:
        appearance_theme = "neon"

    app = NiniTUIApp(
        client=FakeClient(), config=Config(), reconnect_initial=0.05, flush_interval=0.02
    )
    assert app.palette_name == "dark"
    assert app.theme_warning is not None
    async with app.run_test(size=(80, 24)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        # No transcript is open at startup, so chrome lines live in the welcome
        # pane until a session is opened.
        text = "\n".join([app.transcript.visible_text(20), *app.store.pending_notices])
        assert "neon" in text


async def test_config_warnings_are_announced_after_bootstrap(monkeypatch: Any) -> None:
    from test_tui_app import FakeClient

    monkeypatch.delenv("NINI_THEME", raising=False)
    monkeypatch.delenv("COLORFGBG", raising=False)

    class Config:
        appearance_theme = "auto"
        warnings = ["config.toml: appearance must be a table — using auto"]

    app = NiniTUIApp(
        client=FakeClient(), config=Config(), reconnect_initial=0.05, flush_interval=0.02
    )
    async with app.run_test(size=(80, 24)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        text = "\n".join([app.transcript.visible_text(20), *app.store.pending_notices])
        assert "appearance must be a table" in text


# --------------------------------------------------------------- css contract
def _all_tui_css() -> str:
    import inspect
    import re

    import nini_cli.tui.widgets as widgets

    path = Path(__file__).parents[1] / "nini_cli" / "tui" / "app.tcss"
    blocks = [path.read_text(encoding="utf-8")]
    blocks.extend(
        getattr(obj, "DEFAULT_CSS", "")
        for _, obj in inspect.getmembers(widgets, inspect.isclass)
        if obj.__module__ == widgets.__name__ and "DEFAULT_CSS" in obj.__dict__
    )
    css = "\n".join(blocks)
    return re.sub(r"/\*.*?\*/", "", css, flags=re.S)


async def test_css_has_no_hard_coded_colours() -> None:
    import re

    assert re.findall(r"#[0-9A-Fa-f]{3,8}\b", _all_tui_css()) == []


async def test_every_css_variable_comes_from_the_palette() -> None:
    import re

    used = set(re.findall(r"\$([a-z0-9-]+)", _all_tui_css()))
    defined = set(pal.DARK.css_variables()) | set(pal.LIGHT.css_variables())
    assert used
    assert used <= defined, f"undefined CSS variables: {sorted(used - defined)}"
