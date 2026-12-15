"""Prompt queue (contract §28) + input pointer / caret behaviour.

Queue state machine under test:

* Enter while a turn runs asks for ``queue=true`` instead of surfacing a raw
  ``409`` — a 202 draws a queue row, a 429 keeps the draft and says the queue is
  full, and a legacy 409 still yields the readable "still running" line with the
  abort hint;
* ``prompt.dequeued`` removes the row (the real ``message.created`` follows),
  ``queue.cleared`` empties it, and reopening a session restores ``GET /queue``;
* abort hands the cleared drafts back: each becomes a system line, a single one
  is restored to the input so one Enter resends it.

Pointer / caret invariants (also documented in ``docs/TUI.md``):

* an input is an OSC 22 ``text`` (I-beam), never ``pointer``; rows/cards/buttons
  stay ``pointer``; read-only prose restores ``default``;
* the prompt carries a steady brand caret while focused and hides it on blur.
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from nini_cli.tui import palette as pal
from nini_cli.tui.pointer import POINTER_SEQUENCE, TEXT_SEQUENCE
from nini_cli.tui.widgets import PromptArea, QueueScreen, SessionList
from rich.color import Color
from support import (
    FakeClient,
    fake_client,
    settle,
    sidebar_line,
    tui,
)

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _restore_dark_palette() -> Any:
    yield
    pal.activate("dark")


async def open_busy_turn(fake: FakeClient, app: Any, pilot: Any) -> None:
    """Send one prompt with no auto reply: the optimistic turn stays running."""

    app.submit_text("the first question")
    await settle(pilot, 0.1)
    assert app.store.turn_running is True
    assert fake.prompts == [("ses_1", "the first question")]


# ------------------------------------------------------------------ queueing
async def test_busy_enter_queues_instead_of_showing_409() -> None:
    fake = fake_client(auto_reply=False)
    second = "second question that is long enough to be truncated in the queue row"
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)

        app.submit_text(second)
        await settle(pilot, 0.12)

        # The busy send went through the queue route, not the plain prompt route.
        assert fake.prompts == [("ses_1", "the first question")]
        assert fake.prompt_queue_calls == [("ses_1", second)]
        assert app.prompt.text == ""
        # A queue row, not a fake user message.
        assert app.queue_panel.visible is True
        panel = app.queue_panel.plain_text
        assert "已排队 #1" in panel
        assert "second question" in panel
        # The status bar counts it.
        assert "队列 1" in app.status_bar.plain_text
        # No raw 409 / 发送失败 line anywhere.
        transcript = app.transcript.visible_text(80)
        assert "发送失败" not in transcript
        assert "409" not in transcript


async def test_queue_positions_render_in_order() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("one")
        await settle(pilot, 0.1)
        app.submit_text("two")
        await settle(pilot, 0.12)
        panel = app.queue_panel.plain_text
        assert "#1" in panel and "#2" in panel
        assert "队列 2" in app.status_bar.plain_text
        # Still editable: a third prompt can be queued behind them.
        assert app.prompt.disabled is False


async def test_queue_full_keeps_the_draft_and_says_so() -> None:
    fake = fake_client(auto_reply=False)
    fake.queue_refuse = "full"
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("please keep me")
        await settle(pilot, 0.12)

        assert app.prompt.text == "please keep me"
        assert app.prompt_notice.visible
        assert "队列已满" in str(app.prompt_notice.render())
        assert app.queue_panel.visible is False
        assert app.store.turn_running is True


async def test_prompt_dequeued_removes_the_row_and_cleared_empties_it() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("queued one")
        await settle(pilot, 0.12)
        assert "#1" in app.queue_panel.plain_text

        fake.push(fake.make("prompt.dequeued", {"queue_id": "q_1", "message_id": "m_run"}))
        await settle(pilot, 0.12)
        assert app.queue_panel.visible is False
        assert "队列" not in app.status_bar.plain_text

        app.submit_text("queued two")
        await settle(pilot, 0.12)
        assert "queued two" in app.queue_panel.plain_text
        fake.push(
            fake.make(
                "queue.cleared",
                {"reason": "user", "items": [{"queue_id": "q_2", "text": "queued two"}]},
            )
        )
        await settle(pilot, 0.12)
        assert app.queue_panel.visible is False


async def test_abort_clears_the_queue_and_restores_a_single_draft() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("the queued draft")
        await settle(pilot, 0.12)
        assert app.queue_panel.visible is True
        fake.abort_cleared = [{"queue_id": "q_1", "text": "the queued draft"}]

        await pilot.press("ctrl+c")
        await settle(pilot, 0.2)

        assert fake.aborts == ["ses_1"]
        assert app.store.turn_running is False
        assert app.prompt.text == "the queued draft"
        transcript = app.transcript.visible_text(80)
        assert "已撤销排队：the queued draft" in transcript
        assert "已停止当前回合" in transcript
        assert app.queue_panel.visible is False


async def test_reconnect_restores_the_queue_from_get() -> None:
    fake = fake_client(auto_reply=False)
    fake.queue_items = [
        {
            "queue_id": "q9",
            "position": 1,
            "text": "restored from the service",
            "attachments": [],
            "created_at": "2026-12-03T10:00:00Z",
        }
    ]
    async with tui(fake) as (app, pilot):
        await settle(pilot, 0.15)
        assert "ses_1" in fake.queue_get_calls
        assert app.queue_panel.visible is True
        assert "restored from the service" in app.queue_panel.plain_text
        assert "队列 1" in app.status_bar.plain_text

        # A reconnect re-reads the queue.  Simulate a changed server side.
        fake.queue_items = [
            {
                "queue_id": "q10",
                "position": 1,
                "text": "after reconnect",
                "attachments": [],
                "created_at": "2026-12-03T10:01:00Z",
            }
        ]
        app._reload_queue()
        await settle(pilot, 0.15)
        assert "after reconnect" in app.queue_panel.plain_text
        assert "restored from the service" not in app.queue_panel.plain_text


async def test_legacy_409_still_shows_readable_busy_with_abort_hint() -> None:
    fake = fake_client(auto_reply=False)
    fake.queue_refuse = "busy"  # service predates `queue: true`
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        app.submit_text("retry me")
        await settle(pilot, 0.15)

        assert app.prompt.text == "retry me"
        transcript = app.transcript.visible_text(80)
        assert "上一回合仍在运行" in transcript
        assert "32s" in transcript
        assert "中止" in transcript
        assert "发送失败" not in transcript
        assert app.store.turn_running is True


# ---------------------------------------------------- priority / panel
async def test_alt_enter_sends_with_priority_and_lands_at_the_head() -> None:
    fake = fake_client(auto_reply=False)
    fake.priority_busy = True
    async with tui(fake) as (app, pilot):
        await open_busy_turn(fake, app, pilot)
        # A normal queued prompt first, then Alt+Enter jumps ahead of it.
        app.submit_text("normal queued")
        await settle(pilot, 0.12)
        app.submit_text("urgent", priority=True)
        await settle(pilot, 0.12)

        assert fake.priority_calls == [("ses_1", "urgent")]
        assert app.prompt.text == ""
        assert app.queue_panel.visible is True
        assert "#1" in app.queue_panel.plain_text
        assert app.queue_panel.plain_text.index("urgent") < app.queue_panel.plain_text.index(
            "normal queued"
        )
        assert "队列 2" in app.status_bar.plain_text
        # The input hint advertises the new Alt+Enter affordance.
        assert "alt+enter" in app.hint_text()
        assert "插队" in app.hint_text()


async def test_adapter_priority_body_carries_priority_true(respx_mock: Any) -> None:
    from nini_cli.tui.client import NiniClientAdapter
    from nini_client import NiniClient

    base = "http://127.0.0.1:4096"
    route = respx_mock.post(f"{base}/api/sessions/ses_1/prompt").mock(
        return_value=httpx.Response(
            202, json={"queued": True, "queue_id": "q_1", "position": 1, "message_id": None}
        )
    )
    adapter = NiniClientAdapter(NiniClient(base, token="tok"))
    try:
        receipt = await adapter.prompt_priority("ses_1", "urgent")
    finally:
        await adapter.aclose()
    assert receipt["queued"] is True
    body = json.loads(route.calls[0].request.content)
    assert body["priority"] is True
    # Graceful degradation for a queue-only service:
    assert body["queue"] is True


async def test_alt_enter_when_idle_behaves_like_a_normal_send() -> None:
    fake = fake_client(auto_reply=False)  # priority_busy stays False → 200
    async with tui(fake) as (app, pilot):
        app.submit_text("hello", priority=True)
        await settle(pilot, 0.12)
        assert fake.priority_calls == [("ses_1", "hello")]
        assert app.queue_panel.visible is False
        assert "队列" not in app.status_bar.plain_text
        assert "发送失败" not in app.transcript.visible_text(40)


def _queue_fixture() -> list[dict[str, Any]]:
    return [
        {"queue_id": "q1", "position": 1, "text": "alpha", "attachments": []},
        {"queue_id": "q2", "position": 2, "text": "bravo", "attachments": []},
        {"queue_id": "q3", "position": 3, "text": "charlie", "attachments": []},
    ]


async def test_queue_panel_lists_promotes_and_removes() -> None:
    fake = fake_client()
    fake.queue_items = _queue_fixture()
    async with tui(fake) as (app, pilot):
        app.dispatch("queue.open")
        await settle(pilot, 0.1)
        assert isinstance(app.screen, QueueScreen)
        screen = app.screen
        assert [item.queue_id for item in screen._items] == ["q1", "q2", "q3"]
        options = screen.query_one("#queue-list")
        assert options.option_count == 3

        # j/k move the selection (vim aliases for the dialog arrows).
        options.highlighted = 0
        await pilot.press("j")
        await pilot.pause()
        assert options.highlighted == 1
        await pilot.press("k")
        await pilot.pause()
        assert options.highlighted == 0

        # p promotes the last row (select it, then p) to the head.
        options.highlighted = 2
        await pilot.press("p")
        await settle(pilot, 0.12)
        assert fake.queue_promote_calls == [("ses_1", "q3")]
        assert [item.queue_id for item in app.store.queue_items("ses_1")] == ["q3", "q1", "q2"]
        assert [item.queue_id for item in screen._items] == ["q3", "q1", "q2"]

        # d removes the current selection (q3, still selected after the move).
        options.highlighted = 0
        await pilot.press("d")
        await settle(pilot, 0.12)
        assert fake.queue_remove_calls == [("ses_1", "q3")]
        assert [item.queue_id for item in app.store.queue_items("ses_1")] == ["q1", "q2"]

        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, QueueScreen)


async def test_queue_reordered_event_refreshes_panel_and_status() -> None:
    fake = fake_client()
    fake.queue_items = _queue_fixture()[:2]
    async with tui(fake) as (app, pilot):
        app.dispatch("queue.open")
        await settle(pilot, 0.1)
        screen = app.screen
        assert isinstance(screen, QueueScreen)
        assert [item.queue_id for item in screen._items] == ["q1", "q2"]

        fake.push(
            fake.make(
                "queue.reordered",
                {
                    "items": [
                        {"queue_id": "q2", "position": 1, "text": "bravo"},
                        {"queue_id": "q1", "position": 2, "text": "alpha"},
                    ]
                },
            )
        )
        await settle(pilot, 0.12)
        assert [item.queue_id for item in app.store.queue_items("ses_1")] == ["q2", "q1"]
        assert [item.queue_id for item in screen._items] == ["q2", "q1"]

        # The single-item spelling (`queue_id` + `position`) reorders too.
        fake.push(fake.make("queue.reordered", {"queue_id": "q1", "position": 1}))
        await settle(pilot, 0.12)
        assert [item.queue_id for item in app.store.queue_items("ses_1")] == ["q1", "q2"]
        assert "队列 2" in app.status_bar.plain_text


async def test_ctrl_x_q_and_slash_queue_open_the_panel() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.press("ctrl+x")
        await pilot.press("q")
        await settle(pilot, 0.1)
        assert isinstance(app.screen, QueueScreen)
        await pilot.press("escape")
        await pilot.pause()
        assert not isinstance(app.screen, QueueScreen)

        app.prompt.focus()
        app.prompt.load_text("/queue")
        await pilot.press("enter")
        await settle(pilot, 0.15)
        assert isinstance(app.screen, QueueScreen)
        await pilot.press("escape")
        await pilot.pause()


async def test_empty_queue_and_404_do_not_crash() -> None:
    fake = fake_client()
    fake.queue_list_404 = True  # GET /queue is gone (older service)
    fake.queue_remove_404 = True  # deleting a vanished row is still fine
    async with tui(fake) as (app, pilot):
        # Opening the session tried GET /queue and swallowed the 404.
        assert app.queue_panel.visible is False

        app.dispatch("queue.open")
        await settle(pilot, 0.1)
        screen = app.screen
        assert isinstance(screen, QueueScreen)
        assert screen._items == []
        # p / d on an empty panel are no-ops, not exceptions.
        await pilot.press("p")
        await pilot.press("d")
        await pilot.pause()
        assert app.screen is screen

        # Removing an item that the server already dropped (404) is silent.
        app.store.enqueue("ses_1", {"queue_id": "gone", "position": 1, "text": "gone"})
        app.remove_queue_item("gone")
        await settle(pilot, 0.12)
        assert "gone" not in [item.queue_id for item in app.store.queue_items("ses_1")]
        assert "队列" not in app.status_bar.plain_text


# ------------------------------------------------------- pointer + caret
async def test_hovering_the_prompt_is_an_i_beam_written_once() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        await pilot.hover(app.prompt, offset=(2, 0))
        assert app.pointer.writes[-1] == TEXT_SEQUENCE
        assert app.pointer.shape == "text"
        written = len(app.pointer.writes)

        # Sliding inside the same input writes nothing.
        await pilot.hover(app.prompt, offset=(6, 0))
        assert len(app.pointer.writes) == written

        # Leaving for read-only prose keeps the I-beam (selectable text), and
        # never becomes a hand.
        await pilot.hover(app.transcript, offset=(2, 1))
        assert app.pointer.writes[-1] == TEXT_SEQUENCE
        assert POINTER_SEQUENCE not in app.pointer.writes


async def test_hovering_a_session_row_stays_a_hand() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        view = app.query_one(SessionList)
        await pilot.hover(view, offset=(2, sidebar_line(view)))
        assert app.pointer.writes[-1] == POINTER_SEQUENCE
        assert app.pointer.shape == "pointer"


async def test_prompt_caret_is_a_brand_block_while_focused() -> None:
    fake = fake_client()
    async with tui(fake) as (app, pilot):
        prompt = app.prompt
        assert prompt.has_focus is True
        assert prompt.cursor_blink is False  # steady archive caret
        theme = prompt._theme
        assert theme is not None
        assert theme.cursor_style is not None
        assert theme.cursor_style.bgcolor == Color.parse(pal.BRAND)
        assert theme.cursor_style.color == Color.parse(pal.INK)

        prompt._cursor_visible = True
        prompt.refresh()
        brand = Color.parse(pal.BRAND)
        strip = prompt.render_line(0)
        assert any(seg.style is not None and seg.style.bgcolor == brand for seg in strip)

        app.transcript.focus()
        await pilot.pause()
        prompt.refresh()
        blurred = prompt.render_line(0)
        assert not any(seg.style is not None and seg.style.bgcolor == brand for seg in blurred)


@pytest.mark.parametrize("theme", ["dark", "light"])
async def test_caret_style_contrasts_in_both_palettes(theme: str) -> None:
    pal.activate(theme)
    prompt = PromptArea()
    active = prompt._theme
    assert active is not None and active.cursor_style is not None
    # Solid block: brand background, ink glyph — legible on black and on paper.
    assert active.cursor_style.bgcolor == Color.parse(pal.BRAND)
    assert active.cursor_style.color == Color.parse(pal.INK)
