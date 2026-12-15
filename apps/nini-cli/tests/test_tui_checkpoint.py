"""Contract §34 — turn checkpoints in the TUI.

A checkpoint is **not** the end of the turn: the engine keeps the same transcript
and only broadcasts `turn.checkpoint`.  The TUI therefore keeps two facts:

* a muted `↳ 已自动继续 ×N` line under the message the checkpoint fired in
  (replayed frames never lower or duplicate the count);
* a `turn.finished{reason:"checkpoint_exhausted"}` that turns the status line
  into `⏸ … · enter 继续`.  Enter sends 「继续」 — a keystroke, never a timer.

An older service sends neither: the transcript and the status line stay exactly
as before.
"""

from __future__ import annotations

from typing import Any

import pytest
from nini_cli.tui.store import TuiStore
from support import (
    FakeClient,
    fake_client,
    settle,
    transcript_text,
    tui,
)

pytestmark = pytest.mark.asyncio

SESSION = "ses_1"
MID = "m_answer"


def checkpoint(fake: FakeClient, attempt: int, *, message_id: str = MID, **extra: Any) -> dict:
    data: dict[str, Any] = {
        "message_id": message_id,
        "step": 32 * attempt,
        "attempt": attempt,
        "max_auto_continues": 3,
        "auto": True,
        "tokens_used": 82000,
        "elapsed_ms": 540000,
    }
    data.update(extra)
    return fake.make("turn.checkpoint", data)


def finished(fake: FakeClient, reason: str, *, checkpoints: int | None = 3, **extra: Any) -> dict:
    data: dict[str, Any] = {
        "message_id": MID,
        "reason": reason,
        "duration_ms": 540000,
        "steps": 32,
    }
    if checkpoints is not None:
        data["checkpoints"] = checkpoints
    data.update(extra)
    return fake.make("turn.finished", data)


def answer(fake: FakeClient, text: str = "working on it") -> list[dict]:
    return [
        fake.make(
            "message.created",
            {"message": {"id": MID, "session": SESSION, "role": "assistant"}},
        ),
        fake.make(
            "part.updated",
            {
                "message_id": MID,
                "part": {
                    "id": "p_answer",
                    "message_id": MID,
                    "type": "text",
                    "text": text,
                },
            },
        ),
    ]


# ------------------------------------------------------------------ store


async def test_checkpoint_is_recorded_and_a_replay_never_lowers_it() -> None:
    store = TuiStore()
    fake = fake_client()

    store.apply_event(checkpoint(fake, 1))
    store.apply_event(checkpoint(fake, 2))
    assert store.checkpoint_count(MID) == 2

    # A `since=` reconnect re-sends an older frame: the marker must stay at 2.
    store.apply_event(checkpoint(fake, 1))
    assert store.checkpoint_count(MID) == 2

    # Malformed frames are ignored instead of creating a ×0 marker.
    store.apply_event(fake.make("turn.checkpoint", {"attempt": 4}))
    store.apply_event(fake.make("turn.checkpoint", {"message_id": MID, "attempt": 0}))
    assert store.checkpoint_count(MID) == 2
    assert store.checkpoint_count("m_other") == 0


async def test_another_sessions_checkpoint_does_not_touch_the_open_transcript() -> None:
    store = TuiStore()
    store.active_session = SESSION
    fake = fake_client()
    elsewhere = checkpoint(fake, 2, message_id="m_elsewhere")
    elsewhere["session"] = "ses_2"
    store.apply_event(elsewhere)
    assert store.checkpoint_count("m_elsewhere") == 0

    change = store.apply_event(
        fake.make(
            "turn.checkpoint",
            {
                "message_id": "m_mine",
                "attempt": 1,
            },
        )
    )
    assert store.checkpoint_count("m_mine") == 1
    assert change.touched_messages == {"m_mine"}


# --------------------------------------------------------------- rendering


async def test_the_transcript_gains_one_marker_line_under_the_message() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(checkpoint(fake, 1))
        await settle(pilot, 0.15)

        text = transcript_text(app)
        assert "↳ 已自动继续 ×1" in text
        # Muted marker sits after the prose, not before the role rule.
        assert text.index("working on it") < text.index("↳ 已自动继续")

        fake.push(checkpoint(fake, 2))
        await settle(pilot, 0.15)
        assert "↳ 已自动继续 ×2" in transcript_text(app)


async def test_an_old_service_renders_no_marker() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(finished(fake, "completed", checkpoints=None))
        await settle(pilot, 0.15)
        assert "↳" not in transcript_text(app)
        assert app.store.is_checkpoint_exhausted() is False
        assert "继续" not in app.turn_status.plain_text


# ------------------------------------------------------- exhausted + enter


async def test_exhausted_turn_offers_enter_and_sends_the_continuation() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(checkpoint(fake, 3))
        fake.push(finished(fake, "checkpoint_exhausted", checkpoints=3))
        await settle(pilot, 0.2)

        assert app.store.turn_state == "checkpoint_exhausted"
        status = app.turn_status.plain_text
        assert "⏸" in status
        assert "已连续自动继续 3 次后暂停" in status
        assert "已达自动继续上限" in status
        assert "继续" in status
        # Nothing was sent on the user's behalf.
        assert fake.prompts == []

        app.prompt.focus()
        await pilot.press("enter")
        await settle(pilot, 0.3)

        assert fake.prompts[-1] == (SESSION, "继续")
        # A resumed turn clears the offer: the status line is thinking again.
        assert app.store.is_checkpoint_exhausted() is False
        assert "已达自动继续上限" not in app.turn_status.plain_text


async def test_a_completed_turn_clears_a_stale_offer() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(started := fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(finished(fake, "checkpoint_exhausted", checkpoints=3))
        await settle(pilot, 0.2)
        assert app.store.is_checkpoint_exhausted() is True

        # The next turn ends normally (`completed`): no bar must survive it.
        fake.push(
            fake.make(
                "turn.finished",
                {
                    "message_id": MID,
                    "reason": "completed",
                    "duration_ms": 1200,
                    "steps": 2,
                },
            )
        )
        await settle(pilot, 0.2)
        assert app.store.is_checkpoint_exhausted() is False
        assert "已达自动继续上限" not in app.turn_status.plain_text
        assert started["type"] == "turn.started"


# ------------------------------------------------- budget-hit copy (§34 rule 4)


async def test_a_token_budget_stop_names_the_token_budget_not_the_cap() -> None:
    """The reported defect: an 18-step / 0-continuation turn showed the cap copy."""
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(
            finished(
                fake,
                "checkpoint_exhausted",
                checkpoints=None,
                budget_hit="tokens",
                tokens_used=402_113,
                budget=400_000,
            )
        )
        await settle(pilot, 0.2)

        status = app.turn_status.plain_text
        assert app.store.turn_budget_hit == "tokens"
        assert "token 预算" in status
        assert "token 预算用完" in status
        # The cap copy is a lie here: nothing auto-continued, the tok budget fired.
        assert "自动继续" not in status
        assert "已达自动继续上限" not in status


async def test_a_seconds_budget_stop_names_the_time_budget() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(
            finished(
                fake,
                "checkpoint_exhausted",
                checkpoints=None,
                budget_hit="seconds",
                tokens_used=1200,
                budget=1800,
            )
        )
        await settle(pilot, 0.2)

        status = app.turn_status.plain_text
        assert app.store.turn_budget_hit == "seconds"
        assert "时间预算" in status
        assert "时间预算用完" in status


async def test_zero_continuations_never_read_automatic_continued_once() -> None:
    """`checkpoints` absent/0 → the step wording, never "已自动继续 1 次"."""
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(finished(fake, "checkpoint_exhausted", checkpoints=None))
        await settle(pilot, 0.2)

        status = app.turn_status.plain_text
        assert "已连续自动继续" not in status
        assert "到达步数检查点后暂停" in status
        assert "已到检查点" in status
        assert "继续" in status


async def test_an_older_service_budget_hit_stays_empty() -> None:
    fake = fake_client(auto_reply=False)
    async with tui(fake) as (app, pilot):
        fake.push(*answer(fake))
        fake.push(fake.make("turn.started", {"message_id": "m_user"}))
        fake.push(finished(fake, "checkpoint_exhausted", checkpoints=3))
        await settle(pilot, 0.2)
        assert app.store.turn_budget_hit == ""
        assert "已连续自动继续 3 次后暂停" in app.turn_status.plain_text
