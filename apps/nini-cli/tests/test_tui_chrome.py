"""The quiet chrome: a one-column scrollbar and no decorative boxes.

The contract this file pins down:

* the bar is **1 column**, has no track of its own (it paints the page colour)
  and no arrow buttons; ``auto`` spends that column only while the content
  overflows, ``thin`` reserves it permanently, ``hidden`` paints nothing;
* the prompt is **one four-sided box** (2026-12-08: ``edge`` at rest, ``brand``
  on focus / while a turn runs, ``faint`` offline) with the ``›`` glyph inside
  it — no left rail, no extra hairline; the sidebar, approval bar, status bar,
  tool cards and code blocks have a single open edge at most — never a closed
  frame;
* both palettes carry the same structure, and the body colour still clears
  the 7:1 contrast gate on paper.

Colour assertions use explicit palettes (``conftest.py`` pins ``NINI_THEME``).
"""

from __future__ import annotations

import asyncio
import re
from pathlib import Path
from typing import Any

import nini_cli.tui.widgets as widgets
import pytest
from nini_cli.config import load_config
from nini_cli.tui import palette as pal
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.pointer import DEFAULT_SEQUENCE, POINTER_SEQUENCE, TEXT_SEQUENCE
from nini_cli.tui.render import render_message
from nini_cli.tui.widgets import CommandPaletteScreen, HelpScreen, SessionList
from rich.color import Color
from rich.console import Console
from test_tui_app import sidebar_line

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _restore_dark_palette() -> Any:
    yield
    pal.activate("dark")


class _Config:
    """The slice of :class:`nini_cli.config.Config` the TUI reads."""

    def __init__(self, scrollbar: str = "auto", theme: str = "dark") -> None:
        self.appearance_theme = theme
        self.appearance_scrollbar = scrollbar
        self.warnings: list[str] = []


def _text_part(index: int) -> dict[str, Any]:
    return {
        "id": f"p{index}",
        "message_id": f"m{index}",
        "type": "text",
        "text": f"line {index}: the ledger keeps only the lines on screen, so a "
        "thousand turns scroll like ten.",
    }


def _short_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_short",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [{"id": "p_short", "message_id": "m_short", "type": "text", "text": "ok"}],
        }
    ]


def _long_history(count: int = 36) -> list[dict[str, Any]]:
    return [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [_text_part(index)],
        }
        for index in range(count)
    ]


class _App:
    """Run the real app against a protocol double and open the one session."""

    def __init__(
        self,
        *,
        scrollbar: str = "auto",
        messages: list[dict[str, Any]] | None = None,
        sessions: list[dict[str, Any]] | None = None,
    ):
        from nini_cli.tui.app import NiniTUIApp
        from nini_cli.tui.keymap import Keymap
        from test_tui_app import FakeClient

        self.app = NiniTUIApp(
            client=FakeClient(
                sessions=sessions,
                messages=messages if messages is not None else _short_history(),
            ),
            config=_Config(scrollbar=scrollbar),
            keymap=Keymap.default(),
            reconnect_initial=0.05,
            flush_interval=0.02,
        )

    async def __aenter__(self) -> tuple[Any, Any]:
        self._ctx = self.app.run_test(size=(110, 34))
        pilot = await self._ctx.__aenter__()
        await self.app.wait_bootstrap()
        await pilot.pause()
        if self.app.store.session_order:
            await self.app.open_session(self.app.store.session_order[0])
            await self.app.wait_layout()
            await pilot.pause()
        return self.app, pilot

    async def __aexit__(self, *exc: Any) -> None:
        await self._ctx.__aexit__(*exc)


def _luminance(colour: str) -> float:
    value = colour.lstrip("#")
    channels = [int(value[index : index + 2], 16) / 255 for index in (0, 2, 4)]

    def linear(channel: float) -> float:
        return channel / 12.92 if channel <= 0.04045 else ((channel + 0.055) / 1.055) ** 2.4

    red, green, blue = (linear(channel) for channel in channels)
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue


def _contrast(foreground: str, background: str) -> float:
    lighter = max(_luminance(foreground), _luminance(background))
    darker = min(_luminance(foreground), _luminance(background))
    return (lighter + 0.05) / (darker + 0.05)


def _tui_css() -> str:
    import inspect

    path = Path(__file__).parents[1] / "nini_cli" / "tui" / "app.tcss"
    blocks = [path.read_text(encoding="utf-8")]
    blocks.extend(
        getattr(obj, "DEFAULT_CSS", "")
        for _, obj in inspect.getmembers(widgets, inspect.isclass)
        if obj.__module__ == widgets.__name__ and "DEFAULT_CSS" in obj.__dict__
    )
    return re.sub(r"/\*.*?\*/", "", "\n".join(blocks), flags=re.S)


# ------------------------------------------------------------------ palette
async def test_scrollbar_palette_is_the_contracted_hairline_in_both_themes() -> None:
    assert (pal.DARK.SCROLL, pal.DARK.SCROLL_HOVER, pal.DARK.SCROLL_ACTIVE) == (
        "#262626",
        "#4A4A4A",
        "#8A8A8A",
    )
    assert (pal.LIGHT.SCROLL, pal.LIGHT.SCROLL_HOVER, pal.LIGHT.SCROLL_ACTIVE) == (
        "#D8D8D2",
        "#9A9A9A",
        "#5F5F5F",
    )
    for palette in (pal.DARK, pal.LIGHT):
        variables = palette.css_variables()
        assert variables["nini-scroll"] == palette.SCROLL
        assert variables["nini-scroll-hover"] == palette.SCROLL_HOVER
        assert variables["nini-scroll-active"] == palette.SCROLL_ACTIVE
        # The ledger plate is a shade off the page, never a second colour.
        assert variables["nini-sidebar"] == palette.SIDEBAR


async def test_sidebar_plate_stays_a_shade_off_the_page() -> None:
    assert pal.DARK.SIDEBAR == "#080808"
    assert pal.LIGHT.SIDEBAR == "#EFEFEA"
    # A shade, not a band: the plate never drops body text under 7:1.
    assert _contrast(pal.DARK.TEXT, pal.DARK.SIDEBAR) >= 7.0
    assert _contrast(pal.LIGHT.TEXT, pal.LIGHT.SIDEBAR) >= 7.0


# --------------------------------------------------------------------- css
async def test_scrollbar_css_is_one_column_arrow_free_and_trackless() -> None:
    transcript = widgets.TranscriptView.DEFAULT_CSS
    sidebar = widgets.SessionList.DEFAULT_CSS
    for css in (transcript, sidebar):
        assert "scrollbar-size-vertical: 1" in css
        assert "scrollbar-size-horizontal: 0" in css
        assert "$nini-scroll" in css
        assert "scrollbar-size-vertical: 2" not in css
        assert "scrollbar-background:" in css  # page colour: the track vanishes
    assert "scrollbar-background: $nini-ink" in transcript
    assert "scrollbar-background: $nini-sidebar" in sidebar
    # Textual 8 draws no arrow buttons at all; keep it that way and keep the
    # gutter contract in CSS rather than per-widget code.
    css = _tui_css()
    assert "scrollbar-size-vertical: 1" in css
    assert ".has-overflow" in css and "scrollbar-gutter: stable" in css
    assert ".scrollbar-hidden" in css and "scrollbar-size-vertical: 0" in css
    assert not re.search(r"scrollbar-(arrow|button)", css)


async def test_no_chrome_widget_declares_a_closed_box_except_the_prompt() -> None:
    chrome = [
        widgets.TranscriptView,
        widgets.SessionPanel,
        widgets.SessionList,
        widgets.ApprovalBar,
        widgets.StatusBar,
    ]
    for widget in chrome:
        css = widget.DEFAULT_CSS
        assert not re.search(r"border:\s*(solid|tall|round|double|heavy)", css), widget.__name__
    # The prompt is the one deliberate exception (2026-12-08): a floating
    # rounded card on the lifted `$nini-overlay` plate, the TUI's replacement
    # for the old bottom rule + left rail.  Pin its whole rule here; the shapes
    # around it (`double` / `heavy` / `tall`) stay banned.
    prompt_css = widgets.PromptArea.DEFAULT_CSS
    for rule in (
        "border: round $nini-edge",
        "background: $nini-overlay",
        "margin: 1 2 1 2",
        "padding: 0 1",
    ):
        assert rule in prompt_css, rule
    assert "border-bottom:" not in prompt_css
    all_css = _tui_css()
    assert not re.search(r"border:\s*(double|heavy)", all_css)
    assert "border: tall" not in all_css
    # `round` is used by the composer only — never a second rounded frame.
    for widget in chrome:
        assert "border: round" not in widget.DEFAULT_CSS, widget.__name__


# ------------------------------------------------------- composer margins
# docs/brand/COMPOSER.md ("margin around the input") in terminal terms: two
# blank columns on each side, one blank row above the frame, and the queue rows
# indented to the same two columns — at 80 columns and at 120.
async def test_composer_keeps_two_columns_of_paper_on_each_side() -> None:
    from test_tui_app import FakeClient, tui

    for size in ((80, 24), (120, 30)):
        async with tui(FakeClient(), size=size) as (app, pilot):
            app.prompt.focus()
            await pilot.pause()
            chat = app.query_one("#chat")
            prompt = app.prompt
            # Two blank columns left, two blank columns right: the input never
            # touches the terminal edge on either side.
            assert prompt.region.x - chat.region.x == 2, size
            assert chat.region.right - prompt.region.right == 2, size
            # One blank row between the transcript and the composer frame: the
            # thought is a card *inside* the transcript now, so nothing sits in
            # between and the gap is a single blank row at every size.
            assert prompt.region.y - app.transcript.region.bottom == 1, size
            # The card spans the chat column minus the two margins; inside it
            # the round border + 1 column of padding leaves a usable line on 80
            # columns: 80 → 46 chat → 42 card → 38 content (36 of text + glyph).
            assert prompt.region.width == chat.region.width - 4, size
            assert prompt.size.width >= 36, size
            # One editable row + a border row above and below: 3 rows, so the
            # rounded card never grows the composer just for chrome.
            assert prompt.region.height == 3, size
            assert "› " in prompt.render_line(0).text, size
            # The floating card adds a page row below (margin 1 2 1 2), so the
            # block under the transcript is blank + card + turn status + hint:
            # seven rows — the transcript loses exactly one row, nothing else.
            assert app.screen.size.height - app.transcript.region.bottom == 7, size


async def test_queue_rows_sit_inside_the_composer_indent() -> None:
    from test_tui_app import FakeClient, settle, tui

    fake = FakeClient(auto_reply=False)
    async with tui(fake, size=(120, 30)) as (app, pilot):
        app.submit_text("start a slow turn")
        await settle(pilot, 0.12)
        app.submit_text("queued behind it")
        await settle(pilot, 0.15)
        queue = app.queue_panel
        assert queue.visible
        # Same left edge, same right edge: the row can never outgrow the input.
        assert queue.region.x == app.prompt.region.x
        assert queue.region.right == app.prompt.region.right
        # Directly above the composer, one blank row under the transcript (the
        # reasoning card lives inside the transcript, not in this gap).
        assert queue.region.bottom == app.prompt.region.y - 1


# ------------------------------------------------------------------ config
async def test_config_parses_appearance_scrollbar(tmp_path: Path, monkeypatch: Any) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    path = tmp_path / "config.toml"

    path.write_text('[appearance]\nscrollbar = "thin"\n', encoding="utf-8")
    assert load_config().appearance_scrollbar == "thin"

    path.write_text('[appearance]\nscrollbar = "hidden"\n', encoding="utf-8")
    assert load_config().appearance_scrollbar == "hidden"

    path.write_text("[appearance]\n", encoding="utf-8")
    assert load_config().appearance_scrollbar == "auto"


async def test_bad_scrollbar_value_is_a_warning_not_a_crash(
    tmp_path: Path, monkeypatch: Any
) -> None:
    monkeypatch.setenv("NINI_HOME", str(tmp_path))
    (tmp_path / "config.toml").write_text('[appearance]\nscrollbar = "wide"\n', encoding="utf-8")
    config = load_config()
    assert config.appearance_scrollbar == "auto"
    assert config.warnings and "appearance.scrollbar" in config.warnings[0]


# -------------------------------------------------------------- auto / thin
async def test_auto_spends_the_column_only_while_the_content_overflows() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        transcript = app.transcript
        assert transcript._scrollbar_cols == 0
        assert not transcript.has_class("has-overflow")
        assert transcript._width() == transcript.size.width  # no reserved column

    async with _App(messages=_long_history()) as (app, pilot):
        transcript = app.transcript
        assert transcript.virtual_size.height > transcript.size.height
        assert transcript._scrollbar_cols == 1
        assert transcript.has_class("has-overflow")
        assert transcript.scrollbar_size_vertical == 1
        assert transcript._width() == transcript.size.width - 1
        # Overflowing twice must not re-wrap: the width is steady, so streaming
        # text never nudges the column left and right.
        width = transcript._width()
        transcript._reflow()
        assert transcript._width() == width


async def test_thin_reserves_the_column_and_hidden_paints_nothing() -> None:
    async with _App(scrollbar="thin", messages=_short_history()) as (app, pilot):
        transcript = app.transcript
        assert transcript.has_class("scrollbar-thin")
        assert transcript._scrollbar_cols == 1
        assert transcript.scrollbar_size_vertical == 1
        assert transcript._width() == transcript.size.width - 1

    async with _App(scrollbar="hidden", messages=_long_history()) as (app, pilot):
        transcript = app.transcript
        assert transcript.has_class("scrollbar-hidden")
        assert transcript._scrollbar_cols == 0
        assert transcript.scrollbar_size_vertical == 0
        assert transcript._width() == transcript.size.width
        # No thumb, but the wheel / PgUp path still scrolls the ledger.
        assert transcript.max_scroll_y > 0
        transcript.scroll_to(y=0, animate=False)
        await pilot.pause()
        assert transcript.scroll_offset.y == 0


# ------------------------------------------------------------------ prompt
async def test_prompt_is_one_box_with_the_glyph_inside() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        prompt = app.prompt
        # One floating card: the same rounded border on all four sides (never
        # a bottom hairline, never a left rail column).
        for side in ("border_top", "border_left", "border_right", "border_bottom"):
            assert getattr(prompt.styles, side)[0] == "round", side

        prompt.load_text("hello ledger")
        await pilot.pause()
        first = prompt.render_line(0)
        assert first.text.startswith("› hello ledger"), repr(first.text)

        # Focus paints the whole card indigo; blur returns it to the quiet edge.
        assert prompt.has_focus
        for side in ("border_top", "border_left", "border_right", "border_bottom"):
            assert getattr(prompt.styles, side)[1].hex == pal.DARK.BRAND, side
        app.transcript.focus()
        await pilot.pause()
        assert not prompt.has_focus
        for side in ("border_top", "border_left", "border_right", "border_bottom"):
            assert getattr(prompt.styles, side)[1].hex == pal.DARK.EDGE, side


async def test_prompt_box_follows_running_and_offline_state() -> None:
    """The two states CSS cannot see: a live turn, and a dropped socket."""

    async with _App(messages=_short_history()) as (app, pilot):
        prompt = app.prompt
        # Move the caret off the prompt so only the classes decide the colour.
        app.transcript.focus()
        await pilot.pause()
        assert not prompt.has_focus
        # Off the caret, a running turn still keeps the card brand.
        prompt.set_chrome(running=True, offline=False)
        await pilot.pause()
        assert prompt.has_class("running")
        assert prompt.styles.border_left[1].hex == pal.DARK.BRAND
        # Offline dims it to faint — and that outranks a live turn / focus.
        prompt.set_chrome(running=True, offline=True)
        await pilot.pause()
        assert prompt.has_class("offline")
        assert prompt.styles.border_left[1].hex == pal.DARK.FAINT
        # Back to rest: no classes, the quiet edge.
        prompt.set_chrome(running=False, offline=False)
        await pilot.pause()
        assert not prompt.has_class("running")
        assert not prompt.has_class("offline")
        assert prompt.styles.border_left[1].hex == pal.DARK.EDGE
        # Focus alone lights the whole card brand.
        prompt.focus()
        await pilot.pause()
        assert prompt.styles.border_left[1].hex == pal.DARK.BRAND


async def test_prompt_has_no_plate_and_an_indigo_caret() -> None:
    """The TextArea's built-in theme would paint its own plate + grey cursor line."""

    async with _App(messages=_short_history()) as (app, pilot):
        prompt = app.prompt
        assert prompt.theme == "nini-quiet"
        # The card plate is the lifted overlay colour, not the page colour.
        assert prompt.styles.background.hex == pal.DARK.OVERLAY
        strip = prompt.render_line(0)
        # Glyph, then the caret on the first cell (indigo), then overlay-backed
        # text — no ``$panel`` strip from Textual's cursor-line theme.
        assert strip.text.startswith("› ")
        plate = Color.parse(pal.DARK.OVERLAY)
        caret = Color.parse(pal.DARK.BRAND)
        brand = [segment for segment in strip if segment.style and segment.style.bgcolor == caret]
        assert brand, "the caret must be indigo"
        for segment in strip:
            assert segment.style is not None
            assert segment.style.bgcolor in {plate, caret}


def _tcss_text() -> str:
    return (Path(__file__).parents[1] / "nini_cli" / "tui" / "app.tcss").read_text(encoding="utf-8")


async def test_prompt_card_css_is_a_floating_overlay_plate() -> None:
    """The prompt is a card, not a bottom rule glued to the page (2026-12-08)."""

    for css in (widgets.PromptArea.DEFAULT_CSS, _tcss_text()):
        block = css[css.index("PromptArea {") : css.index("PromptArea:focus")]
        assert "border: round $nini-edge;" in block
        assert "background: $nini-overlay;" in block
        assert "margin: 1 2 1 2;" in block
        assert "padding: 0 1;" in block
        # Height 3 = 1 border row + 1 text row + 1 border row; it still grows.
        assert "height: 3;" in block
        assert "max-height: 8;" in block


async def test_prompt_old_bottom_rule_is_gone_in_both_sources() -> None:
    for css in (widgets.PromptArea.DEFAULT_CSS, _tcss_text()):
        assert "border-bottom: solid $nini-edge" not in css
        assert "border-bottom: solid $nini-brand" not in css
        assert "border-bottom:" not in css


async def test_prompt_focus_is_a_round_brand_card() -> None:
    for css in (widgets.PromptArea.DEFAULT_CSS, _tcss_text()):
        assert re.search(r"PromptArea:focus \{\s*border: round \$nini-brand;\s*\}", css)
        # Running is the same static card — no breathing / blinking border.
        assert re.search(r"PromptArea\.running \{\s*border: round \$nini-brand;\s*\}", css)
        assert not re.search(r"PromptArea[^{]*\{[^}]*animation", css)


async def test_hint_padding_aligns_with_the_card_text() -> None:
    tcss = _tcss_text()
    hint = tcss[tcss.index("#hint {") : tcss.index("#hint {") + 220]
    # margin 2 + border 1 = 3 columns; the card adds its own 1-column padding.
    assert "padding: 0 3;" in hint
    assert "height: 1;" in hint


async def test_prompt_card_snapshot_dark_and_light(monkeypatch: Any) -> None:
    """Both themes: the rounded card corners reach the screen, 3 rows tall."""

    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from test_tui_app import FakeClient

    seen: dict[str, str] = {}
    for theme in ("dark", "light"):
        monkeypatch.setenv("NINI_THEME", theme)
        pal.activate(theme)
        app = NiniTUIApp(
            client=FakeClient(messages=_short_history()),
            config=_Config(theme=theme),
            keymap=Keymap.default(),
            reconnect_initial=0.05,
            flush_interval=0.02,
        )
        async with app.run_test(size=(100, 30)) as pilot:
            await app.wait_bootstrap()
            await app.open_session("ses_1")
            await app.wait_layout()
            await pilot.pause()
            prompt = app.prompt
            assert prompt.region.height == 3, theme
            assert prompt.styles.background.hex == getattr(pal, theme.upper()).OVERLAY
            svg = app.export_screenshot()
            # The rounded frame is really on screen (top-left + bottom-right).
            assert "╭" in svg and "╯" in svg, theme
            seen[theme] = prompt.styles.background.hex
    assert seen["dark"] == pal.DARK.OVERLAY
    assert seen["light"] == pal.LIGHT.OVERLAY
    assert seen["dark"] != seen["light"]


async def test_chrome_has_open_edges_and_dim_text() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        sidebar = app.sidebar
        assert sidebar.styles.border_right[0] == ""
        assert sidebar.styles.border_left[0] == ""
        assert sidebar.styles.background.hex == pal.DARK.SIDEBAR

        approval = app.approval
        assert approval.styles.border_top[0] == ""
        assert approval.styles.border_right[0] == ""
        assert approval.styles.border_bottom[0] == ""
        assert approval.styles.border_left[0] == "solid"
        assert approval.styles.border_left[1].hex == pal.DARK.WARN

        status = app.status_bar
        for side in ("border_top", "border_right", "border_bottom", "border_left"):
            assert getattr(status.styles, side)[0] == ""
        assert status.styles.color.hex == pal.DARK.DIM


# --------------------------------------------------------------- tool card
def _console(width: int = 70) -> Console:
    return Console(
        width=width,
        color_system="truecolor",
        force_terminal=False,
        theme=pal.nini_theme(),
    )


async def test_tool_card_is_a_left_bar_not_a_frame() -> None:
    message = MessageData(
        id="m1", session="s1", role="assistant", created_at="2026-12-02T10:00:00Z"
    )
    tool = PartData(
        id="p1",
        message_id="m1",
        type="tool",
        tool_name="bash",
        tool_input={"command": "ls -la"},
        output="line one\nline two",
        status="completed",
        duration_ms=12,
    )
    strips, cards = render_message(message, [tool], 70, _console(70))
    text = ["".join(segment.text for segment in strip) for strip in strips]
    joined = "\n".join(text)
    assert "╭" not in joined and "╰" not in joined
    tool_rows = [line for line in text if "bash" in line or "ls -la" in line]
    assert tool_rows
    for line in tool_rows:
        assert line.startswith("  │ "), repr(line)
    assert cards  # the card is still clickable


# ------------------------------------------------------------------- light
async def test_light_chrome_is_paper_with_readable_body(
    monkeypatch: Any,
) -> None:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap
    from test_tui_app import FakeClient

    monkeypatch.setenv("NINI_THEME", "light")
    app = NiniTUIApp(
        client=FakeClient(messages=_short_history()),
        config=_Config(),
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await app.open_session("ses_1")
        await app.wait_layout()
        await pilot.pause()
        assert app.sidebar.styles.background.hex == pal.LIGHT.SIDEBAR
        assert app.status_bar.styles.color.hex == pal.LIGHT.DIM
        assert app.prompt.styles.border_bottom[1].hex in {pal.LIGHT.BRAND, pal.LIGHT.EDGE}
        assert _contrast(pal.LIGHT.TEXT, pal.LIGHT.INK) >= 7.0
        assert _contrast(pal.LIGHT.TEXT, pal.LIGHT.SIDEBAR) >= 7.0


# --------------------------------------------------------------- focus / hover
def _second_session() -> dict[str, Any]:
    return {
        "id": "ses_2",
        "title": "Second",
        "status": "idle",
        "model": "echo",
        "cwd": "/tmp/nini-ws",
        "created_at": "2026-12-02T09:00:00Z",
        "updated_at": "2026-12-02T10:00:00Z",
    }


def _tool_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_plain",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {"id": "p_plain", "message_id": "m_plain", "type": "text", "text": "plain prose"}
            ],
        },
        {
            "id": "m_tool",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [
                {
                    "id": "t_tool",
                    "message_id": "m_tool",
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "ls -la"},
                        "output": "a\nb",
                        "duration_ms": 12,
                    },
                }
            ],
        },
    ]


async def test_status_bar_names_where_typing_goes() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        assert "▸ 输入" in app.status_bar.plain_text
        app.transcript.focus()
        await pilot.pause()
        assert "▸ 对话" in app.status_bar.plain_text
        app.query_one(SessionList).focus()
        await pilot.pause()
        assert "▸ 会话" in app.status_bar.plain_text


async def test_clicking_a_panel_focuses_it_and_typing_comes_back_with_the_char() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        await pilot.click(app.transcript, offset=(5, 1))
        await pilot.pause()
        assert type(app.focused).__name__ == "TranscriptView"
        assert "▸ 对话" in app.status_bar.plain_text

        await pilot.press("a")
        await pilot.pause()
        assert app.prompt.text == "a"
        assert type(app.focused).__name__ == "PromptArea"

        list_view = app.query_one(SessionList)
        await pilot.click(list_view, offset=(2, 0))
        await pilot.pause()
        assert type(app.focused).__name__ == "SessionList"
        assert "▸ 会话" in app.status_bar.plain_text

        await pilot.press("b")
        await pilot.pause()
        assert app.prompt.text == "ab"  # nothing lost on the way back
        assert type(app.focused).__name__ == "PromptArea"


async def test_space_in_a_focused_panel_is_prose_not_a_card_toggle() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        app.transcript.focus()
        await pilot.pause()
        await pilot.press("space")
        await pilot.pause()
        assert app.prompt.text == " "
        assert type(app.focused).__name__ == "PromptArea"


async def test_session_row_hover_writes_pointer_once_and_restores_on_leave() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        list_view = app.query_one(SessionList)
        assert await pilot.hover(list_view, offset=(2, sidebar_line(list_view)))
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert app.pointer.on is True
        assert "点击打开" in app.status_bar._hover_hint

        # Sliding inside the same row: no second OSC 22, no extra repaint.
        repaints = list_view.hover_repaints
        await pilot.hover(list_view, offset=(6, sidebar_line(list_view) + 1))
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert list_view.hover_repaints == repaints

        await pilot.hover(app.transcript, offset=(5, 0))
        assert app.pointer.writes == [POINTER_SEQUENCE, DEFAULT_SEQUENCE]
        assert app.pointer.on is False
        assert app.status_bar._hover_hint == ""


async def test_plain_text_hover_is_an_i_beam_and_repaints_nothing() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        transcript = app.transcript
        before = transcript.hover_repaints
        await pilot.hover(transcript, offset=(3, 1))
        await pilot.hover(transcript, offset=(6, 1))
        # Prose is selectable text: one I-beam for the whole region, no repaint
        # and no per-line write (Web: `cursor: text` over a paragraph).
        assert app.pointer.writes == [TEXT_SEQUENCE]
        assert app.pointer.shape == "text"
        assert transcript.hover_repaints == before
        assert transcript._hover is None


async def test_tool_card_hover_marks_the_card_clickable() -> None:
    async with _App(messages=_tool_history()) as (app, pilot):
        transcript = app.transcript
        # The tool-only message folds into a run: open it so the card (local 1,
        # under the header) is the clickable object this case is about.
        transcript.expand_all_runs()
        await pilot.pause()
        index = next(i for i, block in enumerate(transcript._blocks) if block.cards)
        start = transcript._starts[index]
        transcript.scroll_to(y=max(0, start - 1), animate=False)
        await pilot.pause()
        # local 0 is the role header; the card starts on local 1.
        y = start + 1 - int(transcript.scroll_offset.y) + int(transcript.styles.padding.top)
        assert 0 <= y < transcript.size.height
        await pilot.hover(transcript, offset=(4, y))
        assert transcript._hover is not None
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert "展开" in app.status_bar._hover_hint

        transcript.scroll_to(y=0, animate=False)
        await pilot.pause()
        await pilot.hover(transcript, offset=(4, 1))
        # Off the card, onto prose: the hand becomes the I-beam (not the arrow) —
        # the prose is selectable, exactly like Web's paragraph cursor.
        assert app.pointer.writes[-1] == TEXT_SEQUENCE
        assert transcript._hover is None


async def test_approval_bar_is_a_pointer_target() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        from test_tui_app import FakeClient

        request = {
            "id": "perm_1",
            "session": "ses_1",
            "tool": "bash",
            "payload": {"command": "ls"},
        }
        fake = app._client
        assert isinstance(fake, FakeClient)
        fake.push(fake.make("permission.requested", {"request": request}))
        await asyncio.sleep(0.05)
        await pilot.pause()
        assert app.approval.display is True

        await pilot.hover(app.approval, offset=(2, 0))
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert "聚焦" in app.status_bar._hover_hint
        assert app.approval.has_class("hovered")

        await pilot.hover(app.prompt, offset=(2, 0))
        # An input is an I-beam, not the hand that opened the approval bar.
        # Leaving the bar first restores `default`, then the input asks for `text`.
        assert app.pointer.writes[-1] == TEXT_SEQUENCE
        assert app.pointer.shape == "text"
        assert not app.approval.has_class("hovered")


async def test_panel_rows_make_the_pointer_a_hand_and_dismiss_restores_it() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        app.push_screen(CommandPaletteScreen())
        await pilot.pause()
        options = app.screen.query_one("#palette-options")
        await pilot.hover(options, offset=(4, 1))
        assert app.pointer.writes == [POINTER_SEQUENCE]
        await pilot.press("escape")
        await pilot.pause()
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE
        assert app.pointer.on is False


async def test_opening_a_modal_or_leaving_restores_the_default_cursor() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(2, sidebar_line(view)))
        assert app.pointer.on is True
        app.push_screen(HelpScreen())
        await pilot.pause()
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE
    assert app.pointer.writes[-1] == DEFAULT_SEQUENCE


async def test_hover_row_uses_a_visible_plate_and_a_brand_tick() -> None:
    sessions = [
        {
            "id": "ses_1",
            "title": "Today",
            "status": "idle",
            "model": "echo",
            "cwd": "/tmp/nini-ws",
            "created_at": "2026-12-02T09:00:00Z",
            "updated_at": "2026-12-02T10:00:00Z",
        },
        _second_session(),
    ]
    async with _App(messages=_short_history(), sessions=sessions) as (app, pilot):
        list_view = app.query_one(SessionList)
        second = sidebar_line(list_view, 1)
        index = next(
            i
            for i, row in enumerate(list_view._rows)
            if row.kind == "session" and list_view.line_offset(i) == second
        )
        list_view._hover_index = index  # second session, not the active one
        strip = list_view.render_line(second)
        assert strip.text.startswith("▏")
        backgrounds = {
            segment.style.bgcolor
            for segment in strip
            if segment.style is not None and segment.style.bgcolor is not None
        }
        assert Color.parse(pal.DARK.HOVER) in backgrounds
        list_view._hover_index = None
        plain = list_view.render_line(second)
        assert all(
            segment.style is None or segment.style.bgcolor != Color.parse(pal.DARK.HOVER)
            for segment in plain
        )


async def test_selected_row_rail_is_not_clipped() -> None:
    async with _App(messages=_short_history()) as (app, pilot):
        list_view = app.query_one(SessionList)
        strip = list_view.render_line(sidebar_line(list_view))
        assert strip.cell_length == list_view.size.width
        first = list(strip)[0]
        assert first.text == " "
        assert first.style is not None
        assert first.style.bgcolor == Color.parse(pal.DARK.BRAND)
        # rail + space + dot + space → the title starts on cell 4, never cut.
        assert strip.text.index("Today") == 4


# ------------------------------------------------------------ opening a session
class _SlowClient:
    """Snapshot double: per-session delay, so A→B clicks can overtake."""

    def __init__(self, texts: dict[str, str], delays: dict[str, float]) -> None:
        self.texts = texts
        self.delays = delays
        self.calls: list[str] = []

    async def info(self) -> dict[str, Any]:
        return {"workspace": "/tmp/nini-ws", "protocol": 1, "version": "test"}

    async def list_sessions(self, limit: int = 50) -> list[dict[str, Any]]:
        return [
            {
                "id": sid,
                "title": sid.upper(),
                "status": "idle",
                "model": "echo",
                "cwd": "/tmp/nini-ws",
                "created_at": "2026-12-02T09:00:00Z",
                "updated_at": "2026-12-02T10:00:00Z",
            }
            for sid in self.texts
        ]

    async def relay_status(self) -> dict[str, Any]:
        return {"paired_clients": 0}

    async def events(self, since: int = 0, reconnect: bool = False) -> Any:
        while True:
            await asyncio.sleep(3600)
            yield {}

    async def aclose(self) -> None:
        return None

    async def snapshot_page(self, session_id: str, limit: int = 50) -> dict[str, Any]:
        self.calls.append(session_id)
        await asyncio.sleep(self.delays.get(session_id, 0.0))
        return {
            "session": {
                "id": session_id,
                "title": session_id.upper(),
                "status": "idle",
                "model": "echo",
                "cwd": "/tmp/nini-ws",
            },
            "messages": [
                {
                    "id": f"m_{session_id}",
                    "session": session_id,
                    "role": "assistant",
                    "created_at": "2026-12-02T10:00:00Z",
                    "parts": [
                        {
                            "id": f"p_{session_id}",
                            "message_id": f"m_{session_id}",
                            "type": "text",
                            "text": self.texts[session_id],
                        }
                    ],
                }
            ],
            "last_seq": 1,
            "has_more": False,
            "oldest_seq": None,
        }


async def _run_slow(client: _SlowClient) -> Any:
    from nini_cli.tui.app import NiniTUIApp
    from nini_cli.tui.keymap import Keymap

    return NiniTUIApp(
        client=client,
        keymap=Keymap.default(),
        reconnect_initial=0.05,
        flush_interval=0.02,
    )


async def test_a_slow_snapshot_still_moves_the_highlight_and_shows_loading() -> None:
    client = _SlowClient({"ses_a": "alpha text"}, {"ses_a": 0.25})
    app = await _run_slow(client)
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        task = asyncio.create_task(app.open_session("ses_a"))
        await asyncio.sleep(0.05)
        await pilot.pause()
        # Highlight is already on A while its snapshot is still in flight.
        assert app.store.active_session == "ses_a"
        list_view = app.query_one(SessionList)
        index = list_view.row_index("ses_a")
        assert index is not None and list_view._rows[index].active is True
        assert "正在打开" in app.transcript.visible_text(10)
        # The prompt keeps working during the wait.
        assert app.prompt.has_focus
        await pilot.press("h")
        await pilot.pause()
        assert app.prompt.text == "h"
        await task
        await app.wait_layout()
        await pilot.pause()
        assert "alpha text" in app.transcript.visible_text(10)
        assert app.opening_session is None


async def test_a_late_snapshot_from_an_older_click_cannot_overwrite_the_newer() -> None:
    client = _SlowClient(
        {"ses_a": "alpha text", "ses_b": "beta text"},
        {"ses_a": 0.25, "ses_b": 0.01},
    )
    app = await _run_slow(client)
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        first = asyncio.create_task(app.open_session("ses_a"))
        await asyncio.sleep(0.03)
        second = asyncio.create_task(app.open_session("ses_b"))
        await asyncio.sleep(0.1)
        await second
        await app.wait_layout()
        await pilot.pause()
        assert app.store.active_session == "ses_b"
        assert "beta text" in app.transcript.visible_text(10)
        await first  # the stale page must be dropped
        await pilot.pause()
        assert app.store.active_session == "ses_b"
        assert "beta text" in app.transcript.visible_text(10)
        assert "alpha text" not in app.transcript.visible_text(10)
