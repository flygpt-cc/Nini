"""Performance and pointer-behaviour contracts for the TUI.

These tests pin the four things the "TUI is slow / the wheel does nothing /
the mouse state is weird" reports came down to:

* ``render_line`` has to honour the scroll offset (otherwise the scrollbar moves
  and the text does not);
* ``_follow`` has to follow the *offset* (otherwise a wheel tick is undone by the
  next streamed delta);
* a delta may only invalidate the block it touched, and opening a long session
  may only measure what is on screen;
* the pointer may not steal the prompt's focus nor repaint on every mouse move.

They also assert the budgets the benchmark script reports (startup / echo), with
generous limits: this suite runs on CI machines and under a debugger, while
``apps/nini-cli/scripts/tui_bench.py`` measures the real pty end to end.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest
from nini_cli.tui.app import NiniTUIApp
from nini_cli.tui.keymap import Keymap
from nini_cli.tui.models import Change, MessageData, PartData
from nini_cli.tui.palette import HOVER, LIGHT
from nini_cli.tui.render import render_message
from nini_cli.tui.stream import EventPump
from nini_cli.tui.widgets import PromptArea, TranscriptView
from rich.color import Color
from rich.console import Console
from test_tui_app import FakeClient, text_part, tui
from textual import events
from textual.geometry import Region

pytestmark = pytest.mark.asyncio


# --------------------------------------------------------------------- helpers
def long_history(count: int = 200) -> list[dict[str, Any]]:
    return [
        {
            "id": f"m{index}",
            "session": "ses_1",
            "role": "user" if index % 2 == 0 else "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [text_part(f"p{index}", f"m{index}", f"line {index} of the transcript")],
        }
        for index in range(count)
    ]


def wheel(widget: Any, *, up: bool, x: int = 6, y: int = 6) -> events.MouseScrollUp:
    cls = events.MouseScrollUp if up else events.MouseScrollDown
    return cls(
        widget=widget,
        x=x,
        y=y,
        delta_x=0,
        delta_y=0,
        button=0,
        shift=False,
        meta=False,
        ctrl=False,
        screen_x=40 + x,
        screen_y=4 + y,
    )


def move(widget: Any, *, x: int, y: int) -> events.MouseMove:
    return events.MouseMove(
        widget=widget,
        x=x,
        y=y,
        delta_x=0,
        delta_y=0,
        button=0,
        shift=False,
        meta=False,
        ctrl=False,
        screen_x=40 + x,
        screen_y=4 + y,
    )


def viewport_text(transcript: TranscriptView, lines: int = 4) -> list[str]:
    """What the compositor paints, i.e. the rows the user is looking at."""

    crop = transcript.render_lines(Region(0, 0, transcript.size.width, lines))
    return [strip.text.rstrip() for strip in crop]


def tool_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_tool",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:01Z",
            "parts": [
                {
                    "id": "t_card",
                    "message_id": "m_tool",
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "ls -la"},
                        "output": "a\nb\nc",
                        "duration_ms": 12,
                    },
                }
            ],
        }
    ]


# ------------------------------------------------------------------ scrolling
async def test_render_line_honours_the_scroll_offset() -> None:
    """The bug the user reported as 「滚不动」: the offset moved, the text did not."""

    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()
        before = viewport_text(transcript)
        transcript.scroll_to(y=max(1, transcript.max_scroll_y // 2), animate=False)
        await pilot.pause()
        after = viewport_text(transcript)
        assert transcript.scroll_offset.y > 0
        assert before != after, "the viewport did not move although the offset did"


async def test_wheel_scrolls_up_and_stays_where_the_user_left_it() -> None:
    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()
        start = transcript.scroll_offset.y
        assert start > 0

        transcript.post_message(wheel(transcript, up=True))
        await pilot.pause()
        scrolled = transcript.scroll_offset.y
        assert scrolled < start

        # A streamed delta must not snap the view back to the bottom.
        app.store.parts["p198"].text += " and more"
        app.transcript.refresh_content({"m198"})
        await pilot.pause()
        assert transcript.scroll_offset.y == scrolled
        assert transcript._follow is False

        # Neither may a *structural* append (a new message / system notice):
        # that path re-runs the block layout and used to re-pin the bottom.
        app.store.add_system_message("· a notice arrived while you were reading")
        app._refresh_views(Change(structural=True))
        await pilot.pause()
        await app.wait_layout()
        assert transcript.scroll_offset.y == scrolled
        assert transcript._follow is False

        # …and scrolling back down to the bottom resumes following.
        transcript.go_bottom()
        await pilot.pause()
        assert transcript._follow is True


async def test_page_keys_scroll_while_the_prompt_has_focus() -> None:
    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()
        app.prompt.focus()
        await pilot.pause()
        assert app.focused is app.prompt
        start = transcript.scroll_offset.y

        await pilot.press("pageup")
        await pilot.pause()
        paged_up = transcript.scroll_offset.y
        assert paged_up < start

        await pilot.press("pagedown")
        await pilot.pause()
        assert transcript.scroll_offset.y > paged_up


async def test_scrolling_works_in_the_light_theme() -> None:
    fake = FakeClient(messages=long_history())
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.02)
    app._theme_name, _ = "light", None  # noqa: SLF001 — pin the palette under test
    from nini_cli.tui import palette as pal

    pal.activate("light")
    try:
        async with app.run_test(size=(110, 34)) as pilot:
            await app.wait_bootstrap()
            transcript = app.transcript
            await app.wait_layout()
            transcript.scroll_to(y=max(1, transcript.max_scroll_y // 2), animate=False)
            await pilot.pause()
            strip = transcript.render_line(0)
            assert strip.cell_length == transcript.size.width
            for segment in strip:
                assert segment.style is not None
                assert segment.style.bgcolor == Color.parse(LIGHT.INK)
    finally:
        pal.activate("dark")


async def test_sidebar_list_scrolls_with_the_wheel_too() -> None:
    """Same viewport-vs-content bug lived in ``SessionList.render_line``."""

    sessions = [
        {
            "id": f"ses_{index}",
            "title": f"session {index}",
            "status": "idle",
            "model": "echo",
            "cwd": "/tmp/ws",
            "updated_at": f"2026-12-02T{index % 24:02d}:00:00Z",
        }
        for index in range(40)
    ]
    async with tui(FakeClient(sessions=sessions)) as (app, pilot):
        widget = app.query_one("SessionList")
        await pilot.pause()
        top = widget.render_lines(Region(0, 0, widget.size.width, 2))[0].text
        widget.post_message(wheel(widget, up=False))  # wheel down the session list
        await pilot.pause()
        assert widget.scroll_offset.y > 0
        scrolled = widget.render_lines(Region(0, 0, widget.size.width, 2))[0].text
        assert top != scrolled


# -------------------------------------------------------------------- laziness
async def test_cold_layout_measures_only_the_tail_then_completes() -> None:
    async with tui(FakeClient(messages=long_history(1000))) as (app, pilot):
        transcript = app.transcript
        # The *first frame* measured a screenful, not the page (the fixture's
        # `pilot.pause()` may already have let the background worker finish).
        assert 0 < transcript.first_frame_blocks < 100
        # Only the newest page of 50 messages is laid out at all.
        assert app.store.loaded_count("ses_1") == 50

        await app.wait_layout()
        assert transcript.layout_complete is True
        assert transcript.total_lines > 40
        # 50 messages + the earlier row, plus at most one screenful re-measured
        # when the 1-column scrollbar gutter appears (``auto`` starts without it
        # so a short transcript never pays for a column it does not use).
        assert transcript.blocks_measured <= 55 + transcript.MEASURE_BATCH


async def test_a_delta_measures_one_block_not_the_history() -> None:
    async with tui(FakeClient(messages=long_history(300))) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        measured = transcript.blocks_measured
        reflows = transcript.reflows

        app.store.parts["p298"].text += " (streamed)"
        transcript.refresh_content({"m298"})
        await pilot.pause()

        assert transcript.blocks_measured == measured + 1
        assert transcript.reflows == reflows + 1
        assert transcript.layout_complete is True


async def test_open_tail_delta_reuses_the_markdown_cache() -> None:
    from nini_cli.tui.markdown import RENDERER

    async with tui(FakeClient(messages=long_history(40))) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        before = RENDERER.blocks_rendered
        # A pure repaint (no content change) must not re-parse anything.
        transcript.refresh_content({"m38"})
        await pilot.pause()
        assert RENDERER.blocks_rendered == before


# --------------------------------------------------------------------- pointer
async def test_clicking_a_card_toggles_it_and_focuses_the_transcript() -> None:
    async with tui(FakeClient(messages=tool_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        # A tool-only message folds into one `⚙ …` row: open it so the card is
        # on screen (the header line is the toggle).
        transcript.expand_all_runs()
        await pilot.pause()
        app.prompt.focus()
        await pilot.pause()

        block = transcript._blocks[-1]  # noqa: SLF001
        part_id, start, _end = block.cards[0]
        assert app.store.parts[part_id].expanded is False

        # Screen row for the first line of the card (region y + padding + line).
        row = transcript.region.y + transcript.styles.padding.top + start
        await pilot.click(transcript, offset=(4, row - transcript.region.y))
        await pilot.pause()

        assert app.store.parts[part_id].expanded is True
        assert isinstance(app.focused, type(transcript)), "the clicked panel owns the keyboard"
        # …and the very next character comes back to the prompt, intact.
        await pilot.press("x")
        await pilot.pause()
        assert app.focused is app.prompt
        assert app.prompt.text == "x"


async def test_hover_only_repaints_the_card_under_the_pointer() -> None:
    async with tui(FakeClient(messages=tool_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        transcript.expand_all_runs()
        await pilot.pause()
        block = transcript._blocks[-1]  # noqa: SLF001
        _part_id, start, end = block.cards[0]

        painted = transcript.lines_painted
        # Mouse over the role line (prose, not a card): no repaint at all.
        transcript.post_message(move(transcript, x=4, y=0))
        await pilot.pause()
        assert transcript.lines_painted == painted
        assert transcript._hover is None  # noqa: SLF001

        # Entering the card highlights it.
        transcript.post_message(move(transcript, x=4, y=start + 1))
        await pilot.pause()
        assert transcript._hover is not None  # noqa: SLF001
        assert transcript.lines_painted > painted

        # Moving *within* the same card is free.
        painted = transcript.lines_painted
        transcript.post_message(move(transcript, x=6, y=min(end, start + 2)))
        await pilot.pause()
        assert transcript.lines_painted == painted

        # Leaving the card clears the highlight.
        transcript.post_message(move(transcript, x=4, y=0))
        await pilot.pause()
        assert transcript._hover is None  # noqa: SLF001


async def test_hover_highlight_uses_the_select_tint() -> None:
    async with tui(FakeClient(messages=tool_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        transcript.expand_all_runs()
        await pilot.pause()
        block = transcript._blocks[-1]  # noqa: SLF001
        _part_id, start, _end = block.cards[0]
        transcript._hover = (block.message_id, _part_id)  # noqa: SLF001
        strip = transcript._strip_at(transcript.total_lines - 0 - 4)  # noqa: SLF001
        assert strip is not None
        transcript._hover = (block.message_id, _part_id)  # noqa: SLF001
        row = transcript._strip_at(transcript._starts[-1] - len(block.lines) + start)  # noqa: SLF001
        backgrounds = {segment.style.bgcolor for segment in row if segment.text.strip()}
        assert Color.parse(HOVER) in backgrounds


# ------------------------------------------------------------------ event pump
class _Recorder:
    def __init__(self) -> None:
        self.changes: list[Any] = []

    def __call__(self, change: Any) -> None:
        self.changes.append(change)


class _BurstClient:
    """Feeds ``count`` ``part.delta`` frames as fast as the pump will read them."""

    def __init__(self, count: int) -> None:
        self.count = count
        self.sent = 0
        self.seq = 0
        self.release = asyncio.Event()

    async def events(self, since: int = 0, **_):
        yield {"seq": 0, "type": "server.hello", "data": {}}
        yield {
            "seq": 0,
            "type": "message.created",
            "data": {"message": {"id": "m1", "session": "s1", "role": "assistant"}},
        }
        yield {
            "seq": 0,
            "type": "part.updated",
            "data": {"message_id": "m1", "part": {"id": "p1", "message_id": "m1", "text": ""}},
        }
        while self.sent < self.count:
            await self.release.wait()
            for _ in range(self.count - self.sent):
                self.sent += 1
                self.seq += 1
                yield {
                    "seq": self.seq,
                    "type": "part.delta",
                    "data": {"message_id": "m1", "part_id": "p1", "delta": "x"},
                }
        await asyncio.sleep(3600)


async def test_event_pump_folds_a_burst_into_one_repaint() -> None:
    from nini_cli.tui.store import TuiStore

    store = TuiStore()
    store.active_session = "s1"
    store.messages["s1"] = []
    client = _BurstClient(60)
    recorder = _Recorder()
    pump = EventPump(client, store, on_change=recorder, flush_interval=0.016)
    pump.start()
    try:
        await asyncio.sleep(0.05)
        client.release.set()
        await asyncio.sleep(0.25)
    finally:
        await pump.stop()

    assert client.sent == 60
    # 60 deltas → far fewer store applications; the text still arrived whole.
    assert 1 <= len(recorder.changes) <= 6
    assert store.parts["p1"].text == "x" * 60


async def test_an_idle_pump_never_wakes_up() -> None:
    from nini_cli.tui.store import TuiStore

    class _Silent:
        async def events(self, since: int = 0, **_):
            yield {"seq": 0, "type": "server.hello", "data": {}}
            await asyncio.sleep(3600)

    store = TuiStore()
    recorder = _Recorder()
    pump = EventPump(_Silent(), store, on_change=recorder, flush_interval=0.016)
    pump.start()
    try:
        await asyncio.sleep(0.2)

        async def _cpu() -> float:
            started = time.process_time()
            await asyncio.sleep(0.2)
            return time.process_time() - started

        burned = await _cpu()
    finally:
        await pump.stop()
    # The old flusher polled every 40 ms forever; an event-driven one sleeps.
    assert burned < 0.02, f"idle pump burned {burned:.3f}s of CPU in 200 ms"
    assert recorder.changes == []


# ------------------------------------------------------------------- budgets
async def test_startup_and_echo_stay_within_budget() -> None:
    """Numbers, not vibes: the pty benchmark polices the same budgets for real.

    Thresholds are deliberately loose (a shared CI box, plus ``run_test``'s own
    overhead): the point is to catch a regression of the *order* of magnitude,
    e.g. measuring 1000 blocks before the first frame.
    """

    messages = long_history(1000)
    started = time.perf_counter()
    fake = FakeClient(messages=messages)
    app = NiniTUIApp(client=fake, keymap=Keymap.default(), flush_interval=0.016)
    async with app.run_test(size=(110, 34)) as pilot:
        await app.wait_bootstrap()
        await pilot.pause()
        startup_ms = (time.perf_counter() - started) * 1000
        assert startup_ms < 1500, f"startup took {startup_ms:.0f} ms"

        app.prompt.focus()
        glyphs = 0
        echo: list[float] = []
        for glyph in "ZQX":
            before = app.prompt.text
            t0 = time.perf_counter()
            await pilot.press(glyph)
            glyphs += 1
            while app.prompt.text == before or glyph not in app.prompt.text:
                await pilot.pause(0.001)
                if time.perf_counter() - t0 > 1.0:  # pragma: no cover - broken input
                    raise AssertionError("keystroke never landed in the prompt")
            echo.append((time.perf_counter() - t0) * 1000)
        assert glyphs == 3
        median_echo = sorted(echo)[1]
        assert median_echo < 120, f"key echo median {median_echo:.1f} ms"


# --------------------------------------------------------------- shared parser
async def test_shared_markdown_parser_matches_stock_rich() -> None:
    from nini_cli.tui.markdown import ArchiveMarkdown
    from rich.markdown import Markdown

    source = "## title\n\n- one\n- two\n\n**bold** and `code`\n"
    width = 40
    console = Console(width=width, color_system="truecolor", force_terminal=False)
    options = console.options.update(max_width=width, min_width=1)
    ours = [
        [segment.text for segment in line]
        for line in console.render_lines(ArchiveMarkdown(source), options=options, pad=False)
    ]
    stock = [
        [segment.text for segment in line]
        for line in console.render_lines(Markdown(source), options=options, pad=False)
    ]
    assert ours == stock


async def test_markdown_renderer_hands_back_the_same_lines_when_unchanged() -> None:
    from nini_cli.tui.markdown import MarkdownRenderer
    from nini_cli.tui.palette import nini_theme

    renderer = MarkdownRenderer()
    console = Console(width=50, color_system="truecolor", force_terminal=False, theme=nini_theme())
    text = "## heading\n\nparagraph\n"
    first = renderer.render("k", text, 50, console)
    parsed = renderer.blocks_rendered
    second = renderer.render("k", text, 50, console)
    assert second is first
    assert renderer.blocks_rendered == parsed


# ------------------------------------------------------------- widget plumbing
async def test_clicking_a_panel_focuses_it_and_typing_returns_to_the_prompt() -> None:
    async with tui(FakeClient()) as (app, pilot):
        assert isinstance(app.focused, PromptArea)
        await pilot.click(app.transcript, offset=(4, 2))
        await pilot.pause()
        assert app.focused is app.transcript, "clicking the chat focuses it (PgUp/PgDn)"
        await pilot.press("a")
        await pilot.pause()
        assert app.focused is app.prompt
        assert app.prompt.text == "a"


async def test_transcript_bindings_stay_available() -> None:
    """Keys are claimed by the app now, so they work from any focus owner."""

    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        await app.wait_scroll()
        app.transcript.go_top()
        await pilot.pause()
        assert app.transcript.scroll_offset.y == 0
        app.transcript.go_bottom()
        await app.wait_scroll()
        assert app.transcript.scroll_offset.y == app.transcript.max_scroll_y


async def test_render_message_is_pure_for_repeated_calls() -> None:
    """Sanity: rendering the same message twice gives equal strips (cache safety)."""

    from nini_cli.tui.palette import nini_theme

    console = Console(width=60, color_system="truecolor", force_terminal=False, theme=nini_theme())
    part = PartData(id="p", message_id="m", type="text", text="hello **world**")
    message = MessageData(id="m", session="s", role="assistant", parts=["p"])
    first, _ = render_message(message, [part], 60, console)
    second, _ = render_message(message, [part], 60, console)
    assert [strip.text for strip in first] == [strip.text for strip in second]


async def test_transcript_survives_a_resize_mid_scroll() -> None:
    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()  # wait for the open's deferred pin, not one pause
        assert transcript.max_scroll_y > 40
        middle = transcript.max_scroll_y // 2
        transcript.scroll_to(y=middle, animate=False)
        await pilot.pause()
        assert transcript.scroll_offset.y == middle

        await pilot.resize_terminal(96, 30)
        await pilot.pause()
        await app.wait_layout()
        await app.wait_scroll()
        # The width change re-wraps, so the exact line may move; the transcript
        # must stay measured, keep its content and not jump back to the bottom.
        assert transcript.layout_complete is True
        assert transcript.total_lines > 0
        assert transcript.scroll_offset.y < transcript.max_scroll_y
