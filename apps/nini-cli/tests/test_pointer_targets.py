"""One table decides the pointer shape; these tests pin every region.

The contract is Web's: a clickable thing is a hand (``cursor: pointer``), text
you can select/type into is an I-beam (``cursor: text``), chrome, disabled rows
and the bare canvas are the arrow (``cursor: default``).  ``TABLE`` in
``nini_cli.tui.pointer_targets`` is the only place that mapping lives, so every
test here either checks the table's shape or drives the real app and asserts the
OSC 22 write it produces.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.i18n import CATALOG
from nini_cli.tui.pointer import DEFAULT_SEQUENCE, POINTER_SEQUENCE, SHAPES, TEXT_SEQUENCE
from nini_cli.tui.pointer_targets import KINDS, TABLE, hint_keys
from nini_cli.tui.widgets import (
    ApprovalBar,
    Input,
    OptionList,
    ProjectsScreen,
    PromptArea,
    QueuePanel,
    SessionList,
    StatusBar,
    TranscriptView,
)
from support import (
    fake_client,
    settle,
    sidebar_line,
    tui,
)

pytestmark = pytest.mark.asyncio


# --------------------------------------------------------------- fixtures
def card_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_a",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {"id": "p_a", "message_id": "m_a", "type": "text", "text": "some prose here"},
                {
                    "id": "p_tool",
                    "message_id": "m_a",
                    "type": "tool",
                    "tool": "bash",
                    "state": {
                        "status": "completed",
                        "input": {"command": "ls"},
                        "output": "a.txt",
                        "duration_ms": 3,
                    },
                },
            ],
        }
    ]


def reasoning_history() -> list[dict[str, Any]]:
    return [
        {
            "id": "m_r",
            "session": "ses_1",
            "role": "assistant",
            "created_at": "2026-12-02T10:00:00Z",
            "parts": [
                {
                    "id": "p_r",
                    "message_id": "m_r",
                    "type": "reasoning",
                    "text": "thinking about the problem",
                },
                {"id": "p_a", "message_id": "m_r", "type": "text", "text": "the answer"},
            ],
        }
    ]


def card_offset(app: Any) -> tuple[int, int]:
    """A screen point on the first clickable card of the transcript."""

    transcript = app.transcript
    index = next(i for i, block in enumerate(transcript._blocks) if block.cards)
    block = transcript._blocks[index]
    first_line = block.cards[0][1]
    y = (
        transcript._starts[index]
        + first_line
        - int(transcript.scroll_offset.y)
        + int(transcript.styles.padding.top)
    )
    return 4, y


def blank_offset(view: Any) -> int:
    """A widget-relative line inside ``view`` that no row owns."""

    pad = int(view.styles.padding.top)
    for y in range(view.size.height - 1, -1, -1):
        if view.row_at_screen(view.region.x + 1, view.region.y + pad + y) is None:
            return y
    raise AssertionError("the view has no blank line to point at")


# ---------------------------------------------------------------- 1. table
async def test_table_has_one_unique_row_per_region_and_known_widgets() -> None:
    kinds = [rule.kind for rule in TABLE]
    # One region → one rule.  A duplicate kind is how "each panel decides for
    # itself" crept back last time.
    assert len(kinds) == len(set(kinds)) == len(KINDS)
    assert all(rule.shape in SHAPES for rule in TABLE)
    # A hint that does not exist would silently render the key itself.
    assert all(key in CATALOG for key in hint_keys())

    covered = {rule.widget for rule in TABLE}
    for widget in (
        PromptArea,
        Input,
        SessionList,
        TranscriptView,
        ApprovalBar,
        QueuePanel,
        OptionList,
        StatusBar,
    ):
        assert any(issubclass(widget, rule_widget) for rule_widget in covered), (
            f"{widget.__name__} has no pointer rule"
        )
    # Every picker screen (projects / models / agents / sessions / history / …)
    # renders its rows as an OptionList, so the one OptionList rule covers them.
    assert OptionList in covered


# -------------------------------------------------------------- 2. sessions
async def test_session_row_is_a_hand_and_the_blank_tail_is_the_arrow() -> None:
    async with tui(fake_client()) as (app, pilot):
        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(3, sidebar_line(view)))
        assert app.pointer.shape == "pointer"
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert "打开" in app.status_bar._hover_hint

        await pilot.hover(view, offset=(3, blank_offset(view)))
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE
        assert app.status_bar._hover_hint == ""


# ------------------------------------------------------------ 3. transcript
async def test_transcript_card_is_a_hand_prose_is_i_beam_and_tail_is_arrow() -> None:
    async with tui(fake_client(messages=card_history())) as (app, pilot):
        transcript = app.transcript
        card_x, card_y = card_offset(app)
        assert 0 <= card_y < transcript.size.height

        await pilot.hover(transcript, offset=(card_x, card_y))
        assert app.pointer.shape == "pointer"
        assert app.pointer.writes == [POINTER_SEQUENCE]
        assert "展开" in app.status_bar._hover_hint

        # Prose is selectable text: I-beam, and sliding inside it is silent.
        await pilot.hover(transcript, offset=(5, 1))
        assert app.pointer.shape == "text"
        assert app.pointer.writes[-1] == TEXT_SEQUENCE
        written = len(app.pointer.writes)
        await pilot.hover(transcript, offset=(9, 1))
        assert len(app.pointer.writes) == written

        # The blank tail under the last block is the bare canvas.
        await pilot.hover(transcript, offset=(5, transcript.size.height - 1))
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE


# ---------------------------------------------- 4. reasoning marker / chips
async def test_reasoning_marker_and_steer_chip_are_hands() -> None:
    async with tui(fake_client(messages=reasoning_history())) as (app, pilot):
        card_x, card_y = card_offset(app)
        await pilot.hover(app.transcript, offset=(card_x, card_y))
        assert app.pointer.shape == "pointer"
        assert POINTER_SEQUENCE in app.pointer.writes

    # ADR-0007 delivery chips (steer / break) live in a `steers` block that has
    # no per-part card: the regression this test exists for.
    fake = fake_client(auto_reply=False, capabilities=["prompt.steer"])
    async with tui(fake) as (app, pilot):
        app.submit_text("first question")
        await settle(pilot, 0.12)
        app.submit_text("change of plan")
        await settle(pilot, 0.18)

        transcript = app.transcript
        index = next(i for i, block in enumerate(transcript._blocks) if block.kind == "steers")
        transcript.scroll_to(y=max(0, transcript._starts[index] - 1), animate=False)
        await pilot.pause()
        y = (
            transcript._starts[index]
            - int(transcript.scroll_offset.y)
            + int(transcript.styles.padding.top)
        )
        assert 0 <= y < transcript.size.height

        await pilot.hover(transcript, offset=(4, y))
        assert app.pointer.shape == "pointer"
        assert app.pointer.writes[-1] == POINTER_SEQUENCE
        assert "取回" in app.status_bar._hover_hint
        # Break chips share the same block: hovering it is the same hand.


# ----------------------------------------------------- 5. queue / completer
async def test_queue_row_and_completion_row_are_hands() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        app.submit_text("first question")
        await settle(pilot, 0.12)
        app.submit_text("later please")
        await settle(pilot, 0.15)

        panel = app.queue_panel
        assert panel.visible
        await pilot.hover(panel, offset=(3, 0))
        assert app.pointer.shape == "pointer"
        assert "队列" in app.status_bar._hover_hint

    async with tui(fake_client()) as (app, pilot):
        app.prompt.focus()
        await pilot.press("/")
        await settle(pilot, 0.15)
        assert app.file_complete.visible
        options = app.file_complete.query_one("#file-complete-list", OptionList)
        assert options.option_count > 0
        await pilot.hover(options, offset=(4, 1))
        assert app.pointer.shape == "pointer"
        assert "选择" in app.status_bar._hover_hint


# ------------------------------------------------------------- 6. status bar
async def test_status_bar_is_chrome_not_a_target() -> None:
    async with tui(fake_client()) as (app, pilot):
        await pilot.hover(app.prompt, offset=(3, 0))
        assert app.pointer.shape == "text"

        await pilot.hover(app.status_bar, offset=(3, 0))
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE
        assert app.status_bar._hover_hint == ""


# -------------------------------------------------------- 7. disabled rows
async def test_a_disabled_option_is_the_arrow_not_a_hand() -> None:
    from nini_cli.tui.widgets import QueueScreen

    async with tui(fake_client()) as (app, pilot):
        # An empty queue renders exactly one *disabled* row (「队列为空」).
        app.push_screen(QueueScreen([]))
        await pilot.pause()
        options = app.screen.query_one("#queue-list", OptionList)
        await pilot.hover(options, offset=(4, 1))
        assert app.pointer.shape == "default"
        assert POINTER_SEQUENCE not in app.pointer.writes


# --------------------------------------------- 8. new panels + modal restore
async def test_new_panel_rows_are_hands_and_closing_restores_the_shape() -> None:
    async with tui(fake_client()) as (app, pilot):
        # `/project` is a KeymapDialog: it inherits the hand from the one
        # OptionList rule, no per-screen entry needed.
        app.push_screen(ProjectsScreen([{"id": "p_1", "name": "Demo", "sessions": 2}], None))
        await pilot.pause()
        options = app.screen.query_one("#projects-list", OptionList)
        await pilot.hover(options, offset=(4, 1))
        assert app.pointer.shape == "pointer"

        await pilot.press("escape")
        await pilot.pause()
        assert app.pointer.shape == "default"
        assert app.pointer.writes[-1] == DEFAULT_SEQUENCE

        # Park on the prompt, open a modal (reset to arrow), close: the pointer
        # did not move, so `_restore_pointer` must re-classify it as an I-beam.
        await pilot.hover(app.prompt, offset=(3, 0))
        assert app.pointer.shape == "text"
        from nini_cli.tui.widgets import HelpScreen

        app.push_screen(HelpScreen(app.keymap))
        await pilot.pause()
        assert app.pointer.shape == "default"
        await pilot.press("escape")
        await pilot.pause()
        assert app.pointer.shape == "text"
        assert app.pointer.writes[-1] == TEXT_SEQUENCE


# ------------------------------------------------ 9. no writes inside a target
async def test_moving_inside_one_target_never_repeats_the_osc22() -> None:
    async with tui(fake_client(messages=card_history())) as (app, pilot):
        transcript = app.transcript
        card_x, card_y = card_offset(app)
        await pilot.hover(transcript, offset=(card_x, card_y))
        assert app.pointer.writes == [POINTER_SEQUENCE]

        await pilot.hover(transcript, offset=(card_x + 3, card_y))
        await pilot.hover(transcript, offset=(card_x + 6, card_y))
        assert app.pointer.writes == [POINTER_SEQUENCE]

        await pilot.hover(transcript, offset=(5, 1))
        after_prose = list(app.pointer.writes)
        assert after_prose[-1] == TEXT_SEQUENCE
        await pilot.hover(transcript, offset=(7, 1))
        await pilot.hover(transcript, offset=(9, 1))
        assert app.pointer.writes == after_prose
