"""The reasoning block lives *under its message*, collapsed or open.

The reader asked for one thing (2026-12-07): *"消息下方，点击可收起 可展开；推理区
内容还是挂在消息下连成一体，只是内容是自适应，高度是固定"*.  So the thought is no
longer streamed into a window above the prompt — it is a card inside the
transcript:

* collapsed: exactly **one** row, ``▸ thinking`` (no line count, so the row reads
  the same on the first delta as on the last);
* open: a **fixed** body of :data:`MAX_REASONING_PREVIEW` rows under the header —
  the live tail while the step streams, the beginning once it settles;
* a click cycles collapsed → preview (six rows) → full text → collapsed.

The invariant these cases pin: the transcript's row count is a function of the
message and the click state, never of how long the model thinks.
"""

from __future__ import annotations

import importlib.util
import inspect
from typing import Any

import nini_cli.tui.app as app_module
import nini_cli.tui.widgets as widgets
import pytest
from nini_cli.tui.models import MessageData, PartData
from nini_cli.tui.palette import nini_theme
from nini_cli.tui.render import MAX_REASONING_PREVIEW, render_message
from nini_cli.tui.store import TuiStore
from rich.console import Console
from support import (
    fake_client,
    settle,
    tui,
)

pytestmark = pytest.mark.asyncio


def console(width: int = 70) -> Console:
    return Console(width=width, color_system="truecolor", force_terminal=False, theme=nini_theme())


def reasoning_part(
    text: str,
    *,
    expanded: bool = False,
    expanded_all: bool = False,
) -> PartData:
    return PartData(
        id="p_r",
        message_id="m_r",
        type="reasoning",
        text=text,
        expanded=expanded,
        expanded_all=expanded_all,
    )


def render(part: PartData, *, streaming: bool = False, width: int = 70) -> tuple[list[Any], Any]:
    message = MessageData(id="m_r", session="s1", role="assistant", parts=[part.id])
    return render_message(message, [part], width, console(width), streaming=streaming)


def rows(strips: list[Any]) -> list[str]:
    return [strip.text.rstrip() for strip in strips]


def body(strips: list[Any], cards: Any) -> list[str]:
    """The body rows between the header and the last card row (padding included)."""

    ((_, start, end),) = cards
    return [row.strip() for row in rows(strips)[start + 1 : end + 1]]


# ------------------------------------------------------- 1. the fixed heights
@pytest.mark.parametrize("count", [0, 1, 10, 40])
async def test_collapsed_is_one_row_and_open_is_always_six(count: int) -> None:
    text = "\n".join(f"thought {n}" for n in range(count))

    closed, closed_cards = render(reasoning_part(text))
    ((_, closed_start, closed_end),) = closed_cards
    assert closed_end == closed_start, "a collapsed thought is exactly one row"
    assert rows(closed)[closed_start].strip() == "▸ thinking"
    assert "(" not in rows(closed)[closed_start], "the collapsed row carries no line count"
    # role header + the marker + the trailing blank line: three rows, always.
    assert len(closed) == 3

    opened, opened_cards = render(reasoning_part(text, expanded=True))
    ((_, opened_start, opened_end),) = opened_cards
    assert opened_end - opened_start == MAX_REASONING_PREVIEW == 6
    assert rows(opened)[opened_start].strip() == "▾ thinking"
    assert len(body(opened, opened_cards)) == 6
    # Same total: role header + header + six body rows + trailing blank.
    assert len(opened) == 9, "the open body must be six rows even for empty text"


async def test_a_very_long_line_does_not_wrap_the_body_taller() -> None:
    long_line = "极" * 400  # 800 cells: would wrap to a dozen rows if not clipped
    text = "\n".join([long_line, *[f"thought {n}" for n in range(9)]])
    strips, cards = render(reasoning_part(text, expanded=True))
    ((_, start, end),) = cards
    assert end - start == 6
    assert len(strips) == 9
    assert all(len(row) <= 70 for row in rows(strips)), "a body row is clipped, never wrapped"


# ----------------------------------------------------- 2. the live tail window
async def test_streaming_body_shows_the_last_six_rows() -> None:
    text = "\n".join(f"thought {n}" for n in range(12))
    strips, cards = render(reasoning_part(text, expanded=True), streaming=True)
    assert body(strips, cards) == [f"thought {n}" for n in range(6, 12)]


async def test_a_short_stream_pads_on_top_so_the_newest_row_stays_last() -> None:
    strips, cards = render(reasoning_part("first\nsecond", expanded=True), streaming=True)
    assert body(strips, cards) == ["", "", "", "", "first", "second"]
    assert len(body(strips, cards)) == 6


# ------------------------------------------- 3. the transcript height is fixed
async def test_transcript_rows_do_not_depend_on_the_thought_length() -> None:
    short = reasoning_part("one thought", expanded=True)
    long = reasoning_part("\n".join(f"thought {n}" for n in range(40)), expanded=True)

    for streaming in (True, False):
        assert len(render(short, streaming=streaming)[0]) == 9, streaming
        assert len(render(long, streaming=streaming)[0]) == 9, streaming

    # And the settled preview says how much is hidden without adding a row.
    settled, cards = render(long)
    assert body(settled, cards)[-1] == f"thought 5 … +{40 - MAX_REASONING_PREVIEW}"


# ------------------------------------------------------- 4. the three states
async def test_a_click_cycles_collapsed_preview_and_full() -> None:
    store = TuiStore()
    store.active_session = "s1"
    message = MessageData(id="m_r", session="s1", role="assistant", parts=["p_r"])
    part = reasoning_part("\n".join(f"thought {n}" for n in range(20)))
    store.message_by_id["m_r"] = message
    store.messages["s1"] = ["m_r"]
    store.parts["p_r"] = part

    closed = render(part)[0]
    assert len(closed) == 3 and "▸ thinking" in rows(closed)[1]

    store.toggle_part("p_r")  # → preview
    assert (part.expanded, part.expanded_all) == (True, False)
    preview, cards = render(part)
    assert len(preview) == 9
    assert body(preview, cards) == [f"thought {n}" for n in range(5)] + ["thought 5 … +14"]

    store.toggle_part("p_r")  # → full text
    assert (part.expanded, part.expanded_all) == (True, True)
    full = render(part)[0]
    assert rows(full)[-2].strip() == "thought 19"
    assert len(full) == 1 + 1 + 20 + 1

    store.toggle_part("p_r")  # → collapsed again
    assert (part.expanded, part.expanded_all) == (False, False)
    assert len(render(part)[0]) == 3


# --------------------------------------------------- 5. no pane is left behind
async def test_the_fixed_pane_is_gone_from_the_widgets_and_the_app() -> None:
    assert not hasattr(widgets, "ReasoningPane"), "widgets.py still defines the old pane"
    assert "ReasoningPane" not in widgets.__all__
    assert "ReasoningPane" not in inspect.getsource(app_module)
    assert "reasoning_pane" not in inspect.getsource(app_module)
    assert "ReasoningPane" not in inspect.getsource(app_module.NiniTUIApp.compose)
    assert importlib.util.find_spec("nini_cli.tui.reasoning_pane") is None


async def test_the_running_app_mounts_no_reasoning_pane() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        assert list(app.query("#reasoning-pane")) == []
        # The transcript is the whole reading surface now: the composer sits one
        # blank row under it, with nothing docked in between.
        assert app.prompt.region.y - app.transcript.region.bottom == 1


# ------------------------------------------------- 6. a click really toggles it
async def test_clicking_the_thinking_row_opens_and_closes_the_body() -> None:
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
                        "text": "\n".join(f"thought {n}" for n in range(10)),
                    }
                ],
            }
        ]
    )
    async with tui(fake) as (app, pilot):
        transcript = app.transcript
        await app.wait_layout()
        await pilot.pause()
        index = next(i for i, block in enumerate(transcript._blocks) if block.cards)
        block = transcript._blocks[index]
        header_local = block.cards[0][1]

        def click_header() -> Any:
            transcript.scroll_to(y=0, animate=False)
            y = (
                transcript._starts[index]
                + header_local
                - int(transcript.scroll_offset.y)
                + int(transcript.styles.padding.top)
            )
            return pilot.click(transcript, offset=(4, y))

        await click_header()
        await pilot.pause()
        assert (app.store.parts["p_r"].expanded, app.store.parts["p_r"].expanded_all) == (
            True,
            False,
        )
        opened = app.transcript.visible_text(20)
        assert "▾ thinking" in opened
        assert "thought 0" in opened

        # A second click opens the whole thought (the inherited third state) …
        await click_header()
        await pilot.pause()
        assert app.store.parts["p_r"].expanded_all is True
        assert "thought 9" in app.transcript.visible_text(40)

        # … and the third folds it back to the one collapsed row.
        await click_header()
        await pilot.pause()
        assert (app.store.parts["p_r"].expanded, app.store.parts["p_r"].expanded_all) == (
            False,
            False,
        )
        assert "▸ thinking" in app.transcript.visible_text(20)
        assert "thought 0" not in app.transcript.visible_text(20)


# --------------------------------------- 7. the live step keeps its height
async def test_the_transcript_height_is_constant_while_the_thought_streams() -> None:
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
        app.store.toggle_part("p_r")  # open the card, then let the thought grow
        app.transcript.refresh_content({"m_r"})
        await settle(pilot, 0.05)
        transcript = app.transcript
        await app.wait_layout()
        height = transcript.virtual_size.height
        assert "▾ thinking" in transcript.visible_text(20)

        for index in range(1, 20):
            fake.push(
                fake.make(
                    "part.delta",
                    {"message_id": "m_r", "part_id": "p_r", "delta": f"\nstep {index}"},
                )
            )
            await settle(pilot, 0.03)
            assert transcript.virtual_size.height == height, f"grew at step {index}"
            text = transcript.visible_text(20)
            assert "▸ thinking" not in text and "▾ thinking" in text
            assert "lines" not in text
