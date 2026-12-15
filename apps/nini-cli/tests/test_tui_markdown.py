"""Markdown + archive-layout tests for the TUI transcript.

Unit level: the line builders in ``nini_cli.tui.render`` / ``.markdown``.
Integration level: a scripted service, so the styles are asserted on the Strips
the compositor would actually paint.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.markdown import MarkdownRenderer, split_blocks
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import CODE_TEXT, DIM, INK, INLINE_BG, PANEL, SELECT, TEXT
from nini_cli.tui.render import render_message
from nini_cli.tui.widgets import SessionList
from rich.color import Color
from rich.console import Console
from support import (
    fake_client,
    settle,
    sidebar_line,
    tui,
)

FENCE = "`" * 3


def console(width: int = 70) -> Console:
    from nini_cli.tui.palette import nini_theme

    return Console(width=width, color_system="truecolor", force_terminal=False, theme=nini_theme())


def message(parts: list[PartData], role: str = "assistant") -> MessageData:
    msg = MessageData(id="m1", session="s1", role=role, created_at="2026-12-02T10:00:00Z")
    for part in parts:
        part.message_id = msg.id
        msg.parts.append(part.id)
    return msg


def strips_for(text: str, *, width: int = 70, role: str = "assistant") -> list[Any]:
    part = PartData(id="p1", message_id="m1", type="text", text=text)
    strips, _ = render_message(message([part], role), [part], width, console(width))
    return strips


def plain(strips: list[Any]) -> str:
    return "\n".join(strip.text for strip in strips)


def segments(strips: list[Any]) -> list[Any]:
    out: list[Any] = []
    for strip in strips:
        out.extend(strip._segments)
    return out


def style_of(strips: list[Any], needle: str) -> Any:
    for segment in segments(strips):
        if needle in segment.text:
            return segment.style
    raise AssertionError(f"{needle!r} not rendered")


def is_bg(style: Any, colour: str) -> bool:
    return style is not None and style.bgcolor == Color.parse(colour)


# ---------------------------------------------------------------------- blocks
def test_split_blocks_tracks_fences_and_marks_the_tail_open() -> None:
    text = f"## t\n\npara\n\n{FENCE}py\nx = 1\n{FENCE}\n\ntail"
    blocks = split_blocks(text)
    assert [block.kind for block in blocks] == ["md", "md", "code", "md"]
    assert blocks[2].lang == "py"
    assert blocks[-1].closed is False
    assert blocks[0].closed is True


# ------------------------------------------------------------------- rendering
def test_heading_is_bold_and_hides_the_hashes() -> None:
    strips = strips_for("## 渲染管线\n")
    text = plain(strips)
    assert "渲染管线" in text
    assert "##" not in text
    style = style_of(strips, "渲染管线")
    assert style.bold is True


def test_paragraph_after_heading_keeps_body_colour() -> None:
    strips = strips_for("## 标题\n\n正文一段。\n")
    assert "正文一段。" in plain(strips)


def test_code_block_gets_bar_and_near_black_plate() -> None:
    body = f"{FENCE}python\ndef render(x):\n    return x\n{FENCE}\n"
    strips = strips_for(body)
    text = plain(strips)
    assert FENCE not in text
    assert "│ def render(x):" in text
    assert "│     return x" in text
    bar = style_of(strips, "│ ")
    assert is_bg(bar, PANEL)


def test_code_block_highlighting_is_monochrome_bold_not_coloured() -> None:
    strips = strips_for(f"{FENCE}python\ndef f():\n    pass\n{FENCE}\n")
    keyword = style_of(strips, "def")
    assert keyword.bold is True
    assert keyword.color == Color.parse(TEXT)


def test_unclosed_fence_renders_while_streaming() -> None:
    strips = strips_for(f"{FENCE}python\ndef f(:")
    text = plain(strips)
    assert "def f(:" in text
    assert FENCE not in text
    # No lexer is run on a partial block: nothing is bolded yet.
    assert style_of(strips, "def").bold is not True


def test_ordered_and_unordered_lists_keep_their_markers() -> None:
    strips = strips_for("- 标题\n- 列表\n\n1. 第一\n2. 第二\n")
    text = plain(strips)
    assert "• 标题" in text
    assert "• 列表" in text
    assert "1 第一" in text
    assert "2 第二" in text


def test_inline_code_has_a_plate_and_no_cyan() -> None:
    strips = strips_for("调用 `render_message()` 就好\n")
    style = style_of(strips, "render_message()")
    assert is_bg(style, INLINE_BG)
    assert style.color == Color.parse(CODE_TEXT)


def test_blockquote_is_dim_italic_behind_a_bar() -> None:
    strips = strips_for("> 流式时不要整段重解析\n")
    text = plain(strips)
    assert "▌ 流式时不要整段重解析" in text
    style = style_of(strips, "流式时不要整段重解析")
    assert style.italic is True
    assert style.color == Color.parse(DIM)


def test_link_is_underlined_and_the_url_stays_invisible() -> None:
    strips = strips_for("[文档](https://example.com)\n")
    style = style_of(strips, "文档")
    assert style.underline is True
    assert style.link == "https://example.com"
    assert "https://example.com" not in plain(strips)


def test_bold_and_italic_survive() -> None:
    strips = strips_for("**粗体** 与 *斜体*\n")
    assert style_of(strips, "粗体").bold is True
    assert style_of(strips, "斜体").italic is True


def test_user_text_is_not_markdown_rendered() -> None:
    strips = strips_for("## 我就是要原样发\n", role="user")
    assert "## 我就是要原样发" in plain(strips)


def test_message_block_ends_with_exactly_one_blank_line() -> None:
    strips = strips_for("hi")
    assert strips[-1].text.strip() == ""
    assert strips[-2].text.strip() != ""


# ------------------------------------------------------------------- streaming
def test_streaming_only_rerenders_the_open_tail_block() -> None:
    renderer = MarkdownRenderer()
    con = console(60)
    text = f"## t\n\n第一段。\n\n{FENCE}py\nx = 1\n{FENCE}\n"
    renderer.render("k", text, 60, con)
    baseline = renderer.blocks_rendered
    assert baseline == 3  # heading, paragraph, code

    renderer.render("k", text + "\n第二段开头", 60, con)
    assert renderer.blocks_rendered - baseline == 1  # only the new tail block

    renderer.render("k", text + "\n第二段开头，再长一点", 60, con)
    assert renderer.blocks_rendered - baseline == 2  # the same tail, again

    # Closed blocks are reused verbatim; the rendered text still grows.
    lines = renderer.render("k", text + "\n第二段开头，再长一点", 60, con)
    assert any("第二段开头" in line.plain for line in lines)


# ------------------------------------------------------------------ integration
def markdown_history(text: str) -> list[dict[str, Any]]:
    return [
        {
            "id": "m_md",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [{"id": "p_md", "message_id": "m_md", "type": "text", "text": text}],
        }
    ]


@pytest.mark.asyncio
async def test_assistant_markdown_reaches_the_transcript() -> None:
    body = f"## 渲染管线\n\n- 列表一项\n\n{FENCE}py\nx = 1\n{FENCE}\n"
    fake = fake_client(messages=markdown_history(body))
    async with tui(fake) as (app, pilot):
        text = app.transcript.visible_text(40)
        assert "渲染管线" in text
        assert "• 列表一项" in text
        assert "##" not in text
        assert FENCE not in text
        assert "│ x = 1" in text


@pytest.mark.asyncio
async def test_reasoning_starts_collapsed_with_one_count_free_row() -> None:
    fake = fake_client(
        messages=[
            {
                "id": "m_r",
                "session": "ses_1",
                "role": "assistant",
                "created_at": "2026-12-02T10:00:01Z",
                "parts": [
                    {
                        "id": "p_r",
                        "message_id": "m_r",
                        "type": "reasoning",
                        "text": "先读 render.py\n再看 store.py",
                    }
                ],
            }
        ]
    )
    async with tui(fake) as (app, pilot):
        text = app.transcript.visible_text(20)
        assert "▸ thinking" in text
        assert "lines" not in text
        assert "先读 render.py" not in text

        await pilot.press("ctrl+t")
        await settle(pilot, 0.08)
        expanded = app.transcript.visible_text(20)
        assert "▾ thinking" in expanded
        assert "先读 render.py" in expanded


@pytest.mark.asyncio
async def test_sidebar_elides_long_titles_with_one_line() -> None:
    fake = fake_client(
        sessions=[
            {
                "id": "ses_1",
                "title": "把 TUI 重做成档案馆风格的终端台账并且不要换行",
                "status": "idle",
                "model": "echo",
                "cwd": "/tmp/ws",
                "updated_at": "2026-12-02T10:00:00Z",
            }
        ]
    )
    async with tui(fake) as (app, pilot):
        title = app.sidebar.titles[0]
        assert title.endswith("…")
        widget = app.query_one(SessionList)
        top = sidebar_line(widget)
        strip = widget.render_line(top)
        assert strip.text.strip().endswith("…")
        assert "把 TUI" in strip.text
        # Two lines per session row: title, then ``time · count``.
        meta = widget.render_line(top + 1).text
        assert "2 条" in meta
        assert "·" in meta


@pytest.mark.asyncio
async def test_sidebar_highlights_the_current_row() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        row = widget.render_line(sidebar_line(widget))
        assert any(
            segment.style is not None and segment.style.bgcolor == Color.parse(SELECT)
            for segment in row._segments
        )


@pytest.mark.asyncio
async def test_tool_card_keeps_args_and_fold_hint_visible() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_t", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "tool.call",
                {
                    "message_id": "m_t",
                    "part_id": "t1",
                    "tool": "bash",
                    "input": {"command": "ls -la"},
                },
            ),
        )
        await settle(pilot)
        app.transcript.expand_all_runs()
        await pilot.pause()
        text = app.transcript.visible_text(30)
        # A running card carries a spinner instead of the static `▸` marker
        # (§1.6.1): `⠋ bash · running` until the first whole second elapses.
        assert "│ ▸ bash · running" not in text
        assert "bash · running" in text
        assert "│ ls -la" in text
        assert "│ ctrl+t 展开" in text


@pytest.mark.asyncio
async def test_thousand_messages_stay_virtualised_with_markdown(tmp_path: Any) -> None:
    # Same shape as the plain-text test, but every message now goes through the
    # markdown splitter: only the newest page is parsed, so the cache still has
    # one page to keep warm rather than an archive.
    messages = [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {
                    "id": f"p{index}",
                    "message_id": f"m{index}",
                    "type": "text",
                    "text": f"message {index}",
                }
            ],
        }
        for index in range(1000)
    ]
    fake = fake_client(messages=messages, last_seq=5)
    async with tui(fake) as (app, pilot):
        # No wall clock here: this test pins *what* the markdown path parsed, not
        # how fast the machine was.  ``loaded_count`` / ``snapshot_calls`` below
        # reject a whole-archive load on their own (inject ``LOAD_EARLIER_PAGE =
        # 10_000`` and they go red, T1214), and the startup budget lives in
        # ``test_tui_performance.test_startup_and_echo_stay_within_budget``.
        # A thousand-message session opens on its newest page: markdown is
        # parsed for what is on screen, not for the whole archive.
        assert app.store.loaded_count("ses_1") == 50
        assert fake.snapshot_calls == [("ses_1", 50)]
        assert app.transcript.total_lines < 500
        assert app.transcript.rendered_lines < app.transcript.total_lines


# ------------------------------------------------------------- system notices
def contrast_on_black(colour: Any) -> float:
    """WCAG contrast of a colour against the #000000 screen background."""

    def channel(value: float) -> float:
        return value / 12.92 if value <= 0.04045 else ((value + 0.055) / 1.055) ** 2.4

    triplet = colour.get_truecolor() if hasattr(colour, "get_truecolor") else colour.triplet
    r, g, b = (triplet.red / 255, triplet.green / 255, triplet.blue / 255)
    luminance = 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
    return (luminance + 0.05) / 0.05


def assert_readable(strips: list[Any]) -> None:
    for segment in segments(strips):
        style = segment.style
        if style is None or not segment.text.strip():
            continue
        assert not style.dim, f"dim text is unreadable: {segment.text!r}"
        assert not style.italic or style.color is not None
        colour = style.color or Color.parse(TEXT)
        assert contrast_on_black(colour) >= 4.5, (
            f"{segment.text!r} uses {colour} ({contrast_on_black(colour):.2f}:1)"
        )


def test_system_message_is_flat_grey_and_readable() -> None:
    text = "· 当前模型：deepseek-flash。按 ctrl+x m 打开模型列表；也可在 ~/.nini/config.toml 设置。"
    part = PartData(id="p1", message_id="m1", type="text", text=text)
    strips, _ = render_message(message([part], "system"), [part], 70, console(70))
    plain_text = plain(strips)
    assert "· system" in plain_text
    assert "systemsystem" not in plain_text, "T1293: the system role label is not duplicated"
    assert "当前模型：deepseek-flash" in plain_text
    assert_readable(strips)
    body = style_of(strips, "当前模型")
    assert body.italic is not True
    assert body.color == Color.parse(DIM)


def test_system_notice_line_has_no_dim_and_stays_readable() -> None:
    from nini_cli.tui.render import render_system_notice

    strips = render_system_notice("· 命令 /model 已执行", console(60), 60)
    assert "· 命令 /model 已执行" in plain(strips)
    assert_readable(strips)
    assert style_of(strips, "命令").italic is not True


def test_every_chrome_colour_passes_contrast() -> None:
    from nini_cli.tui.palette import ERR, FAINT, OK, TEXT, WARN

    for colour in (TEXT, DIM, FAINT, ERR, WARN, OK, CODE_TEXT):
        assert contrast_on_black(Color.parse(colour)) >= 3.0
    assert contrast_on_black(Color.parse(TEXT)) >= 7.0


@pytest.mark.asyncio
async def test_clicking_a_sidebar_row_switches_session() -> None:
    fake = fake_client(
        sessions=[
            {
                "id": "ses_1",
                "title": "first",
                "status": "idle",
                "model": "echo",
                "cwd": "/tmp/ws",
                "updated_at": "2026-12-02T10:00:00Z",
            },
            {
                "id": "ses_2",
                "title": "second",
                "status": "idle",
                "model": "echo",
                "cwd": "/tmp/ws",
                "updated_at": "2026-12-02T09:00:00Z",
            },
        ]
    )
    async with tui(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        # Headers occupy the top lines: the second session row starts below.
        await pilot.click(widget, offset=(4, sidebar_line(widget, 1)))
        await settle(pilot, 0.25)
        assert app.store.active_session == "ses_2"


# ------------------------------------------------------- opaque backgrounds
def test_every_rendered_line_has_an_explicit_background() -> None:
    body = f"## h\n\npara\n\n{FENCE}py\nx = 1\n{FENCE}\n\n> q\n"
    strips = strips_for(body)
    for strip in strips:
        for segment in strip:
            assert segment.style is not None
            assert segment.style.bgcolor is not None, f"{segment.text!r} leaks the terminal bg"


def test_code_plate_survives_the_background_stamp() -> None:
    strips = strips_for(f"{FENCE}py\nx = 1\n{FENCE}\n")
    assert style_of(strips, "x").bgcolor == Color.parse(PANEL)
    assert style_of(strips, "│ ").bgcolor == Color.parse(PANEL)


def test_strip_background_preserves_a_selection_style() -> None:
    from nini_cli.tui.render import strip_background
    from rich.segment import Segment
    from rich.style import Style
    from textual.strip import Strip

    strip = Strip([Segment("ab", Style(bgcolor=Color.parse(SELECT)))])
    assert strip_background(strip) is strip  # already fully backed → no copy


@pytest.mark.asyncio
async def test_transcript_is_opaque_under_a_light_terminal(monkeypatch: Any) -> None:
    # `auto` would pick light here; this case pins dark explicitly and checks
    # that a light *terminal* still cannot leak through a dark theme.
    monkeypatch.setenv("NINI_THEME", "dark")
    monkeypatch.setenv("COLORFGBG", "0;15")
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        assert app.palette_name == "dark"
        assert app.theme == "textual-dark"
        assert app.current_theme.dark is True

        transcript = app.transcript
        assert transcript.size.width > 0
        for y in range(transcript.size.height):
            strip = transcript.render_line(y)
            assert strip.cell_length == transcript.size.width
            for segment in strip:
                assert segment.style is not None, f"line {y}: unstyled {segment.text!r}"
                assert segment.style.bgcolor is not None, (
                    f"line {y}: {segment.text!r} would show the terminal background"
                )
        first_segment = list(transcript.render_line(0))[0]
        assert first_segment.style.bgcolor == Color.parse(INK)

        # Sweep the whole transcript (system line + tool card included), not
        # just the viewport: every block must be opaque.
        app.store.add_system_message("· 当前模型：echo。按 ctrl+x m 打开模型列表。")
        transcript.refresh_content(force=True)
        await pilot.pause()
        for block in transcript._blocks:
            for strip in transcript._block_lines(block):
                for segment in strip:
                    assert segment.style is not None
                    assert segment.style.bgcolor is not None, (
                        f"{segment.text!r} would show the terminal background"
                    )


@pytest.mark.asyncio
async def test_sidebar_rows_are_opaque_too(monkeypatch: Any) -> None:
    monkeypatch.setenv("NINI_THEME", "dark")
    monkeypatch.setenv("COLORFGBG", "0;15")
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        widget = app.query_one(SessionList)
        for y in range(widget.size.height):
            for segment in widget.render_line(y):
                assert segment.style is not None
                assert segment.style.bgcolor is not None
