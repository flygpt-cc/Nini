"""Stability of the reading position, and of the reasoning block, while a step runs.

Two complaints, one contract each:

* **A reader who scrolled up stays where they put the view.**  ``_follow`` is a
  position (the scroll offset), so growth, a structural append, or the deferred
  cold measure must never call ``scroll_end`` behind their back.
* **A reasoning card does not flicker.**  Its header hides the ``(N lines)``
  count while the part can still grow, and an open card is bounded to
  ``MAX_REASONING_PREVIEW`` rows — with a third click state that shows all of it.

The last case pins the *distance from the end* as the fallback anchor: a
background measure that grows the unmeasured prefix above the viewport has to
put the reader back on the same text, not on the line number captured earlier.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import nini_theme
from nini_cli.tui.render import MAX_REASONING_PREVIEW, render_message
from nini_cli.tui.store import Change
from rich.console import Console
from test_tui_app import FakeClient, settle, tui
from test_tui_performance import long_history, wheel


# ------------------------------------------------------------------- helpers
def console(width: int = 70) -> Console:
    return Console(width=width, color_system="truecolor", force_terminal=False, theme=nini_theme())


def reasoning_message(text: str, *, expanded: bool = False, expanded_all: bool = False) -> tuple:
    part = PartData(
        id="p_r",
        message_id="m_r",
        type="reasoning",
        text=text,
        expanded=expanded,
        expanded_all=expanded_all,
    )
    message = MessageData(id="m_r", session="s1", role="assistant", parts=["p_r"])
    return message, part


def body_rows(strips: list[Any]) -> list[str]:
    """Rows of an open reasoning body (indented four cells, under the header)."""

    return [
        strip.text.strip()
        for strip in strips
        if strip.text.startswith("    ") and strip.text.strip()
    ]


def record_scroll_end(transcript: Any) -> list[str]:
    """Spy on ``scroll_end`` so "did the view jump?" is an assertion, not a guess."""

    calls: list[str] = []
    original = transcript.scroll_end

    def spy(*args: Any, **kwargs: Any) -> Any:
        calls.append("scroll_end")
        return original(*args, **kwargs)

    transcript.scroll_end = spy
    return calls


# ----------------------------------------------------------------- scrolling
@pytest.mark.asyncio
async def test_growth_never_scrolls_a_reader_who_scrolled_up() -> None:
    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()

        transcript.post_message(wheel(transcript, up=True))
        await pilot.pause()
        parked = transcript.scroll_offset.y
        shown = transcript.visible_text(12)
        assert transcript._follow is False
        calls = record_scroll_end(transcript)

        # 40 more lines arrive on the tail part while the reader is away.
        app.store.parts["p198"].text += "\n" + "\n".join(f"streamed {n}" for n in range(40))
        app.transcript.refresh_content({"m198"})
        await pilot.pause()

        assert calls == [], "growth called scroll_end although the reader scrolled up"
        assert transcript.scroll_offset.y == parked
        assert transcript.visible_text(12) == shown, "the text under the reader moved"

        # A structural append below must not re-pin the view either.
        app.store.add_system_message("· a notice arrived while you were reading")
        app._refresh_views(Change(structural=True))
        await settle(pilot)
        await app.wait_layout()
        assert calls == []
        assert transcript.scroll_offset.y == parked
        assert transcript._follow is False


@pytest.mark.asyncio
async def test_growth_keeps_a_reader_at_the_bottom_pinned() -> None:
    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        assert transcript._follow is True
        calls = record_scroll_end(transcript)

        app.store.parts["p198"].text += "\n" + "\n".join(f"streamed {n}" for n in range(40))
        app.transcript.refresh_content({"m198"})
        await pilot.pause()

        assert calls == ["scroll_end"], "a following reader must stay on the newest line"
        assert transcript.scroll_offset.y == transcript.max_scroll_y


@pytest.mark.asyncio
async def test_a_cold_measure_keeps_the_readers_distance_from_the_end() -> None:
    """The deferred measure grows the unseen prefix above; the view must not jump."""

    async with tui(FakeClient(messages=long_history())) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        await pilot.resize_terminal(96, 30)
        await app.wait_layout()
        await pilot.pause()

        transcript.scroll_to(y=max(0, transcript.max_scroll_y - 25), animate=False)
        await pilot.pause()
        assert transcript._follow is False
        before = transcript.visible_text(10)

        # Re-run a cold layout: only the tail is measured at first, so the prefix
        # height is unknown and ``scroll_y`` gets clamped to the small height.
        transcript._measure_tail()
        calls: list[str] = []
        original_end = transcript.scroll_end

        def spy(*args: Any, **kwargs: Any) -> Any:
            calls.append("scroll_end")
            return original_end(*args, **kwargs)

        transcript.scroll_end = spy

        transcript._finish_measure()
        await pilot.pause()

        assert calls == [], "the cold measure re-pinned a reader who was away from the end"
        assert transcript.max_scroll_y - transcript.scroll_offset.y == 25
        assert transcript.visible_text(10) == before


# ----------------------------------------------------------------- reasoning
@pytest.mark.asyncio
async def test_reasoning_label_has_no_line_count_while_the_step_streams() -> None:
    fake = FakeClient(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(
            fake.make(
                "message.created",
                {"message": {"id": "m_r", "session": "ses_1", "role": "assistant"}},
            ),
            fake.make(
                "part.updated",
                {
                    "message_id": "m_r",
                    "part": {
                        "id": "p_r",
                        "message_id": "m_r",
                        "type": "reasoning",
                        "text": "先读 render.py",
                    },
                },
            ),
            fake.make("turn.started", {"session": "ses_1"}),
        )
        await settle(pilot)
        assert app.store.turn_is_running() is True

        # Every delta used to rewrite the header ("(1 lines)", "(2 lines)", …).
        for index in range(1, 5):
            fake.push(
                fake.make(
                    "part.delta",
                    {"message_id": "m_r", "part_id": "p_r", "delta": f"\nstep {index}"},
                )
            )
            await settle(pilot, 0.05)
            text = app.transcript.visible_text(20)
            assert "▸ thinking" in text
            assert "lines" not in text, "the streaming header still carries a live count"

        fake.push(fake.make("turn.finished", {"message_id": "m_r", "reason": "completed"}))
        await settle(pilot)
        assert app.store.turn_is_running() is False
        settled = app.transcript.visible_text(20)
        assert "▸ thinking (5 lines)" in settled


def test_expanded_reasoning_is_elided_past_the_preview() -> None:
    body = "\n".join(f"thought {n}" for n in range(20))
    message, part = reasoning_message(body, expanded=True)
    strips, cards = render_message(message, [part], 70, console())
    rows = body_rows(strips)

    assert rows[:MAX_REASONING_PREVIEW] == [f"thought {n}" for n in range(MAX_REASONING_PREVIEW)]
    assert rows[MAX_REASONING_PREVIEW] == f"… (+{20 - MAX_REASONING_PREVIEW} lines)"
    assert len(rows) == MAX_REASONING_PREVIEW + 1
    assert not any("thought 19" in row for row in rows)

    # The header still names the true length, and the card is a single click
    # target: the ``… (+N lines)`` row belongs to it, so clicking it opens more.
    assert any(strip.text.rstrip() == "  ▾ thinking (20 lines)" for strip in strips)
    # Card range = header (line 1) through the elision row (line 2 + 6): one
    # click anywhere on it cycles the state.
    assert cards == [("p_r", 1, 2 + MAX_REASONING_PREVIEW)]


def test_an_open_reasoning_card_keeps_its_height_while_it_streams() -> None:
    """The live step shows a bounded tail: the row count never runs away."""

    for count in (3, 6, 12, 30):
        body = "\n".join(f"thought {n}" for n in range(count))
        message, part = reasoning_message(body, expanded=True)
        strips, _ = render_message(message, [part], 70, console(), streaming=True)
        rows = body_rows(strips)

        assert len(rows) == min(count, MAX_REASONING_PREVIEW)
        assert rows == [f"thought {n}" for n in range(count - len(rows), count)]
        assert not any(row.startswith("… (+") for row in rows)
        assert not any("(" in strip.text and "lines" in strip.text for strip in strips)


def test_the_third_toggle_shows_the_whole_reasoning() -> None:
    from nini_cli.tui.store import TuiStore

    store = TuiStore()
    store.active_session = "s1"
    message = MessageData(id="m_r", session="s1", role="assistant", parts=["p_r"])
    part = PartData(
        id="p_r", message_id="m_r", type="reasoning", text="\n".join("line" for _ in range(9))
    )
    store.message_by_id["m_r"] = message
    store.messages["s1"] = ["m_r"]
    store.parts["p_r"] = part

    store.toggle_part("p_r")
    assert (part.expanded, part.expanded_all) == (True, False)
    store.toggle_part("p_r")
    assert (part.expanded, part.expanded_all) == (True, True)
    store.toggle_part("p_r")
    assert (part.expanded, part.expanded_all) == (False, False)

    # ``expanded_all`` renders every row: no elision row, the last line is there.
    part.expanded, part.expanded_all = True, True
    strips, _ = render_message(message, [part], 70, console())
    rows = body_rows(strips)
    assert len(rows) == 9
    assert rows[-1] == "line"
    assert not any(row.startswith("… (+") for row in rows)
