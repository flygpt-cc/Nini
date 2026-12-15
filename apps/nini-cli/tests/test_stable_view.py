"""Stability of the reading position, and of the reasoning block, while a step runs.

Two complaints, one contract each:

* **A reader who scrolled up stays where they put the view.**  ``_follow`` is a
  position (the scroll offset), so growth, a structural append, or the deferred
  cold measure must never call ``scroll_end`` behind their back.
* **A reasoning block does not flicker.**  It hangs under its message as one
  collapsed row (``▸ thinking``, no line count) or a body of exactly
  ``MAX_REASONING_PREVIEW`` rows — the live tail while the step streams, the
  beginning once it settles, and a third click state that shows all of it.

The last case pins the *distance from the end* as the fallback anchor: a
background measure that grows the unmeasured prefix above the viewport has to
put the reader back on the same text, not on the line number captured earlier.
"""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import nini_theme
from nini_cli.tui.render import MAX_REASONING_PREVIEW, render_message
from nini_cli.tui.store import Change
from rich.console import Console

# ------------------------------------------------------------------- helpers
from support import (
    fake_client,
    long_history,
    settle,
    tui,
    wheel,
)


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


def card_rows(strips: list[Any], cards: list[tuple[str, int, int]]) -> list[str]:
    """The rows a card owns (header + body), padding included."""

    ((_, start, end),) = cards
    return [strip.text.rstrip() for strip in strips[start : end + 1]]


def body_rows(strips: list[Any], cards: list[tuple[str, int, int]]) -> list[str]:
    """Rows of an open reasoning body (four-cell indent, under the header)."""

    return [row.strip() for row in card_rows(strips, cards)[1:]]


def record_scroll_end(transcript: Any) -> list[str]:
    """Spy on ``scroll_end`` so "did the view jump?" is an assertion, not a guess."""

    calls: list[str] = []
    original = transcript.scroll_end

    def spy(*args: Any, **kwargs: Any) -> Any:
        calls.append("scroll_end")
        return original(*args, **kwargs)

    transcript.scroll_end = spy
    return calls


async def _wait_for(predicate: Any, pilot: Any, *, timeout: float = 5.0) -> None:
    """Poll until ``predicate`` holds; no fixed sleep, the deadline is a guard."""

    deadline = time.monotonic() + timeout
    while not predicate():
        assert time.monotonic() < deadline, "condition not reached"
        await asyncio.sleep(0)
        await pilot.pause()


# ----------------------------------------------------------------- scrolling
@pytest.mark.asyncio
async def test_growth_never_scrolls_a_reader_who_scrolled_up() -> None:
    async with tui(fake_client(messages=long_history())) as (app, pilot):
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
    async with tui(fake_client(messages=long_history())) as (app, pilot):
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

    async with tui(fake_client(messages=long_history())) as (app, pilot):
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


@pytest.mark.asyncio
async def test_height_only_resize_keeps_cached_wraps_and_reading_position() -> None:
    """T894: a viewport-height change does not invalidate wrapped line heights.

    The card bar above the composer opening/closing changes the transcript's
    height, not its width. Only a different width can stale a wrap; treating
    the height change as a re-wrap rebuilt the whole long transcript.
    """

    async with tui(fake_client(messages=long_history(80))) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()
        await pilot.pause()
        transcript.scroll_to(y=max(1, transcript.max_scroll_y // 2), animate=False)
        await pilot.pause()
        parked = transcript.scroll_offset.y
        before = transcript.visible_text(12)
        measured = transcript.blocks_measured

        await pilot.resize_terminal(110, 30)  # same width, shorter viewport
        await pilot.pause()

        assert transcript.scroll_offset.y == parked
        assert transcript.visible_text(12) == before
        assert transcript.blocks_measured == measured, (
            "height-only resize re-measured cached blocks"
        )


QUESTION_REQUEST: dict[str, Any] = {
    "id": "qst_1",
    "session": "ses_1",
    "tool_call_id": "call_1",
    "created_at": "2026-12-13T00:00:00Z",
    "expires_at": None,
    "questions": [
        {
            "header": "Deploy",
            "question": "Which environment?",
            "options": [{"label": "Staging", "description": "safe"}],
            "multiple": False,
        }
    ],
}


@pytest.mark.asyncio
async def test_a_cross_end_question_resolution_does_not_rebuild_a_long_transcript() -> None:
    """T894: a remote `question.resolved` appends one notice line at the tail.

    For a reader parked mid-transcript that must cost one block measure and one
    appended offset — never a full re-measure of the transcript, and never a
    move of the viewport. The height-only change from the card bar closing is
    part of the same path.
    """

    fake = fake_client(capabilities=["questions"], messages=long_history(80))
    async with tui(fake) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await app.wait_scroll()
        await pilot.pause()
        fake.push(fake.make("question.requested", {"request": QUESTION_REQUEST}))
        await _wait_for(lambda: app.question_bar.visible_state, pilot)

        transcript.scroll_to(y=max(1, transcript.max_scroll_y // 2), animate=False)
        await pilot.pause()
        parked = transcript.scroll_offset.y
        before = transcript.visible_text(12)
        measured = transcript.blocks_measured
        lines = transcript.total_lines

        fake.push(
            fake.make(
                "question.resolved",
                {"request_id": "qst_1", "answers": [[]], "by": "web", "reason": "timeout"},
            )
        )
        await _wait_for(
            lambda: not app.question_bar.visible_state and transcript.total_lines > lines, pilot
        )
        await app.wait_layout()

        assert app.question_bar.visible_state is False
        assert transcript.total_lines > lines  # the notice was appended
        assert transcript.scroll_offset.y == parked
        assert transcript.visible_text(12) == before
        assert transcript.blocks_measured <= measured + 2, (
            "resolving a card rebuilt the whole transcript instead of measuring only the notice"
        )


# ----------------------------------------------------------------- reasoning
@pytest.mark.asyncio
async def test_the_collapsed_marker_never_changes_while_the_step_streams() -> None:
    fake = fake_client(auto_reply=False)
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
        transcript = app.transcript
        await app.wait_layout()
        height = transcript.virtual_size.height

        # Every delta used to rewrite the header ("(1 lines)", "(2 lines)", …).
        for index in range(1, 5):
            fake.push(
                fake.make(
                    "part.delta",
                    {"message_id": "m_r", "part_id": "p_r", "delta": f"\nstep {index}"},
                )
            )
            await settle(pilot, 0.05)
            text = transcript.visible_text(20)
            assert "▸ thinking" in text
            assert "step" not in text, "a collapsed thought keeps its body hidden"
            assert "lines" not in text, "the collapsed row never carries a count"
            assert transcript.virtual_size.height == height

        fake.push(fake.make("turn.finished", {"message_id": "m_r", "reason": "completed"}))
        await settle(pilot)
        assert app.store.turn_is_running() is False
        settled = app.transcript.visible_text(20)
        assert "▸ thinking" in settled
        assert "lines" not in settled
        assert app.transcript.virtual_size.height == height


@pytest.mark.asyncio
async def test_an_open_reasoning_card_keeps_its_height_while_it_streams() -> None:
    """The live step shows a bounded tail: the row count never runs away."""

    for count in (3, 6, 12, 30):
        body = "\n".join(f"thought {n}" for n in range(count))
        message, part = reasoning_message(body, expanded=True)
        strips, cards = render_message(message, [part], 70, console(), streaming=True)
        rows = body_rows(strips, cards)

        assert len(rows) == MAX_REASONING_PREVIEW, count
        tail = body.splitlines()[-MAX_REASONING_PREVIEW:]
        assert rows[-len(tail) :] == tail
        assert not any("…" in row for row in rows)
        assert card_rows(strips, cards)[0].strip() == "▾ thinking"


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

    # ``expanded_all`` renders every row: no preview window, no elision hint.
    part.expanded, part.expanded_all = True, True
    strips, cards = render_message(message, [part], 70, console())
    rows = body_rows(strips, cards)
    assert len(rows) == 9
    assert rows[-1] == "line"
    assert not any("…" in row for row in rows)
