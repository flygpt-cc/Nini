"""Three paths close one card; exactly one of them may write it (T889).

A single decision card can be closed by three parties that act at the same
instant:

1. the 1800 s timer inside :meth:`QuestionManager.request` (``asyncio.wait_for``
   → ``_settle`` with ``reason="timeout"``);
2. a user submission (``RuntimeBase.resolve_question`` → answer + wake);
3. a per-card sweep (``RuntimeBase.expire_question`` → ``_close_card`` + wake).

T814 implemented the "single-shot" guarantee with exactly one mechanism: the
conditional write ``UPDATE questions ... WHERE id=? AND status='pending'`` in
:meth:`Store.resolve_question` — the first writer wins the row, everybody else
sees ``rowcount == 0`` and stays silent. T814 also said, in its own report, that
it had only *reasoned* about the three-way race. Reasoning does not survive a
refactor: turn that ``UPDATE`` into read-then-write, or drop the
``AND status='pending'`` tail, and a card publishes ``question.resolved`` two or
three times (the model is woken twice / the client pops two dialogs).

This module pins the mechanism instead of the reasoning:

* **the interleaving is chosen, never hoped for.** Every actor is parked on the
  same two seams — the ``SELECT`` that decides "still pending" and the
  conditional ``UPDATE`` that decides "who writes it" — by :class:`_Seams`. No
  ``sleep`` decides who goes first: the test releases them in the order it wants
  and waits for each write to finish before releasing the next;
* **the timer is driven by a fake clock** (:class:`_BumpableClock`): the waiter
  is opened with a 1800 s deadline and the test moves that deadline into the
  past *after* the other two actors have already read ``pending``, so "the timer
  fires in the same tick as the other two" is deterministic;
* **three winners are parameterised** (``timeout`` / ``expire`` / ``submit``)
  and each one asserts the whole triple: exactly one ``question.resolved``, the
  row carries the *first writer's* value, the waiter is ended exactly once, and
  no actor raises.

The counter-test this file was written for: delete ``AND status='pending'`` from
``Store.resolve_question`` and all three cases turn red on ``len(resolved) == 1``
(they observe 3 events and the *last* writer's row). A test that stays green
under that edit would pin nothing.

**Why the deterministic seams are load-bearing (T916).** The T889 mutation run
measured this, not guessed it (``20261213-t889-question-race.md`` §4): deleting
``AND status='pending'`` made the three parameterised cases observe **3 / 3 / 3**
``question.resolved`` events and the mirror case **2** (the assertions see
``3 == 1`` / ``2 == 1``); making ``rowcount > 0`` return ``True`` — keeping the
SQL intact — produced the same red **3 / 3 / 3 / 2**. In other words the bug is
only observable when two actors both hold a stale ``pending`` snapshot and both
reach the conditional ``UPDATE``. Without :class:`_Seams` parking the
``SELECT`` and the ``UPDATE`` in a chosen order, an ``UPDATE`` whose condition
was deleted still passes almost every ordinary case (the late actor hits the
``if row["status"] != "pending": return`` early return), so the suite would
silently degrade into an idempotency test. That is also why "ran it 100 times
and it was green" is *not* evidence for a race: without the forced interleaving
the dangerous window is rarely entered at all. ``test_the_seams_are_armed``
below is the tripwire: if the seam wiring is ever removed or simplified away it
fails immediately instead of letting the race tests pass vacuously.

The early return in ``RuntimeBase.resolve_question`` / ``expire_question`` is
kept on purpose: it is the contract §40.4 idempotent fast path (a duplicate
submission answers with the stored row), not the correctness boundary. The
boundary is the conditional ``UPDATE``, which the seams deliberately drive both
actors past when the snapshot is stale.

Boundary note (deliberately asserted, not hidden): once the 1800 s timer has
fired it owns the *wait* — ``wait_for`` cancels the future, so the waiter returns
``timeout`` / ``Unanswered`` even when a submission wins the *row* microseconds
later. That is a row-vs-model asymmetry at the deadline boundary, not a double
event; it is spelled out in :func:`test_three_way_race_has_exactly_one_winner`
and mirrored by
:func:`test_answer_landing_before_the_timer_wakes_the_waiter_with_the_answer`.
"""

from __future__ import annotations

import asyncio
import logging
from dataclasses import dataclass
from typing import Any

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime
from nini_core.question import QuestionManager, normalize_questions, unanswered_answers

pytestmark = pytest.mark.asyncio

#: Same card shape the T814 suite uses (``test_question_per_card.QUESTIONS``);
#: only the labels matter here — the race never reads them.
QUESTIONS = [
    {
        "question": "Which file should I edit?",
        "header": "file",
        "options": [
            {"label": "src/a.py", "description": "the implementation"},
            {"label": "src/b.py", "description": "the older copy"},
        ],
        "multiple": False,
    }
]

ANSWER = [["src/a.py"]]
UNANSWERED = [[]]

#: Key = ``(by, reason)`` of the conditional write, the only thing that tells the
#: three actors apart at the seam: the submission writes ``("web", None)``,
#: ``expire_question`` writes ``("system", "aborted")`` and the timer's
#: ``_settle`` writes ``("system", "timeout")``.
Key = tuple[str, str | None]

TIMER: Key = ("system", "timeout")
SWEEP: Key = ("system", "aborted")
SUBMIT: Key = ("web", None)

#: Release order per winner: the winner first, the losers after it. Every order
#: contains all three, so each case really is the same three-way race.
ORDER: dict[str, tuple[Key, ...]] = {
    "timeout": (TIMER, SWEEP, SUBMIT),
    "expire": (SWEEP, TIMER, SUBMIT),
    "submit": (SUBMIT, TIMER, SWEEP),
}

#: What the ledger must say after each winner — the value of the *first* writer.
EXPECTED: dict[str, dict[str, Any]] = {
    "timeout": {"status": "expired", "reason": "timeout", "by": "system", "answers": UNANSWERED},
    "expire": {"status": "expired", "reason": "aborted", "by": "system", "answers": UNANSWERED},
    "submit": {"status": "resolved", "reason": None, "by": "web", "answers": ANSWER},
}


class _WakeCountingFuture(asyncio.Future):
    """The card's future, counting every attempt to end it.

    ``resolve`` / ``expire`` / the timer all end with ``future.set_result`` (or a
    ``cancel``); a second ``set_result`` would raise ``InvalidStateError`` inside
    the actor that lost. Counting therefore doubles as "only one path may close
    the waiter", and it is asserted per case.
    """

    def __init__(self, *, loop: asyncio.AbstractEventLoop) -> None:
        super().__init__(loop=loop)
        self.wakes = 0

    def set_result(self, result: Any) -> None:
        self.wakes += 1
        super().set_result(result)

    def set_exception(self, exception: BaseException | None) -> None:
        self.wakes += 1
        super().set_exception(exception)

    def cancel(self, msg: str | None = None) -> bool:
        self.wakes += 1
        return super().cancel(msg)


class _BumpableClock:
    """``loop.time`` the test can move forward, so the 1800 s deadline is ours.

    Only an *offset* moves, so everything else keeps working: ``asyncio.sleep``
    and ``wait_until`` compute their deadlines from the same (bumped) clock and
    still fire after their real delay. What the offset can do is push an already
    scheduled deadline into the past — which is exactly how the card's timeout is
    made to hit on the tick this test picks, with no ``sleep`` in the decision.
    """

    def __init__(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop
        self._real = loop.time
        self._offset = 0.0

    def time(self) -> float:
        return self._real() + self._offset

    def bump(self, seconds: float) -> None:
        self._offset += seconds

    def restore(self) -> None:
        self.loop.time = self._real


class _Busy(Exception):
    """What SQLite raises when another writer holds the lock (``SQLITE_BUSY``).

    Not a generic ``Exception`` on purpose: a failed conditional write is the one
    error class whose *recovery* is under test here, and it must be spelled out at
    the call site rather than inferred from ``except Exception``.
    """


class _Seams:
    """Park every actor on the ``SELECT`` and on the conditional ``UPDATE``.

    The race under test is a *stale read* race: two actors both read
    ``status='pending'`` and then both try to write. Parking the ``SELECT`` is
    therefore half the test — it guarantees the loser really did decide "still
    pending" before the winner wrote, instead of arriving late and being stopped
    by the ``if row["status"] != "pending"`` early return.

    ``fail_on`` turns a chosen writer into a *failed* write: it is released like
    the others, then raises :class:`_Busy` instead of touching the store. That is
    the T914 seam — the card is written by one actor and the other actor's write
    dies, which is what makes "what does the loser announce?" observable.
    """

    def __init__(
        self,
        store: Any,
        monkeypatch: pytest.MonkeyPatch,
        *,
        readers: int,
        writers: int,
        fail_on: set[Key] | None = None,
    ) -> None:
        self._real_read = store.get_question
        self._real_write = store.resolve_question
        self._readers = readers
        self._writers = writers
        self._fail_on = fail_on or set()
        self.read_count = 0
        self.read_rows: list[dict[str, Any] | None] = []
        self.write_count = 0
        self.reads_done = asyncio.Event()
        self.all_writes = asyncio.Event()
        self._go: dict[Key, asyncio.Event] = {}
        self._finished: dict[Key, asyncio.Event] = {}
        monkeypatch.setattr(store, "get_question", self._read)
        monkeypatch.setattr(store, "resolve_question", self._write)

    async def _read(self, question_id: str) -> dict[str, Any] | None:
        row = await self._real_read(question_id)
        if self.read_count < self._readers:
            self.read_count += 1
            self.read_rows.append(dict(row) if row is not None else None)
            if self.read_count == self._readers:
                self.reads_done.set()
            await self.reads_done.wait()
        return row

    async def _write(
        self,
        question_id: str,
        *,
        answers: Any,
        by: str,
        reason: str | None,
        status: str,
        resolved_at: str,
    ) -> bool:
        key = (by, reason)
        self._go.setdefault(key, asyncio.Event())
        finished = self._finished.setdefault(key, asyncio.Event())
        self.write_count += 1
        if self.write_count == self._writers:
            self.all_writes.set()
        await self._go[key].wait()
        try:
            if key in self._fail_on:
                raise _Busy(f"database is locked (simulated for {key})")
            return await self._real_write(
                question_id,
                answers=answers,
                by=by,
                reason=reason,
                status=status,
                resolved_at=resolved_at,
            )
        finally:
            finished.set()

    async def release(self, key: Key) -> None:
        """Let *key*'s write run, and wait until it has actually hit the store."""
        self._go[key].set()
        await asyncio.wait_for(self._finished[key].wait(), timeout=5)


@dataclass(slots=True)
class _Race:
    """Everything a case needs after the card is open and the seams are armed."""

    runtime: SqliteRuntime
    clock: _BumpableClock
    seams: _Seams
    card: str
    future: _WakeCountingFuture
    waiter: asyncio.Task


async def _resolved(runtime: SqliteRuntime) -> list[dict[str, Any]]:
    return [
        event_data(event)
        for event in await runtime.replay(0)
        if event_type(event) == "question.resolved"
    ]


async def _open_race(
    tmp_path: Any,
    monkeypatch: pytest.MonkeyPatch,
    *,
    writers: int,
    readers: int = 2,
    fail_on: set[Key] | None = None,
) -> _Race:
    """A runtime with a fake clock, one live waiter and gated seams."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    loop = asyncio.get_running_loop()
    clock = _BumpableClock(loop)
    real_create_future = loop.create_future
    monkeypatch.setattr(loop, "time", clock.time)
    monkeypatch.setattr(loop, "create_future", lambda: _WakeCountingFuture(loop=loop))
    seams = _Seams(runtime.store, monkeypatch, readers=readers, writers=writers, fail_on=fail_on)

    session = await runtime.create_session("race")
    waiter = asyncio.create_task(
        runtime.questions.request(
            session=session.id,
            questions=QUESTIONS,
            tool_call_id="call_race",
            timeout=1800.0,
        )
    )
    await wait_until(lambda: runtime.questions.pending_count == 1)
    card = runtime.questions.pending_ids[0]
    # The manager's own future (private on purpose: it is the object the wake
    # counter lives on, and no public accessor exposes it).
    future = runtime.questions._pending[card].future
    # Only the card's own future needs counting; restore the loop so the rest of
    # the test (gather, wait_for) builds ordinary futures.
    monkeypatch.setattr(loop, "create_future", real_create_future)
    assert isinstance(future, _WakeCountingFuture), "create_future patch missed the card"
    return _Race(runtime=runtime, clock=clock, seams=seams, card=card, future=future, waiter=waiter)


async def _start_both(tmp_path: Any, monkeypatch: pytest.MonkeyPatch, *, writers: int):
    """Open the card, launch submission + sweep, wait for both stale reads."""
    race = await _open_race(tmp_path, monkeypatch, writers=writers)
    actors = [
        asyncio.create_task(race.runtime.resolve_question(race.card, ANSWER, by="web")),
        asyncio.create_task(race.runtime.expire_question(race.card, reason="aborted")),
    ]
    return race, actors


@pytest.mark.parametrize("winner", ["timeout", "expire", "submit"])
async def test_three_way_race_has_exactly_one_winner(tmp_path, monkeypatch, winner):
    """Timer + submission + per-card sweep all write the same row; one wins.

    The three actors are made to converge for real: submission and sweep both
    read ``pending`` (they are parked on that read) and only then does the timer
    fire, so all three reach the conditional ``UPDATE`` holding a decision that
    is already stale. The test then releases the writes in the order named by
    *winner*.

    What the ledger must show, whichever order wins:

    * exactly **one** ``question.resolved`` for the card, carrying the winning
      actor's payload — a second one means the conditional write was bypassed;
    * the row holds the **first** writer's ``status`` / ``reason`` / ``by`` /
      ``answers`` (later writers must not overwrite it);
    * the waiter is ended **once** (``wakes == 1``);
    * no actor raises (``gather(..., return_exceptions=True)`` is empty).

    The waiter's *outcome* is ``timeout`` in all three cases, and that is honest:
    the moment the deadline passes the timer cancels the future, so the model is
    told ``Unanswered`` even when the submission then wins the row. The ledger is
    single-shot — which is what this race is about — and the asymmetry is the one
    thing this test cannot make disappear.
    """
    race, actors = await _start_both(tmp_path, monkeypatch, writers=3)
    try:
        # Both have decided "still pending" from the row and are parked on the
        # conditional UPDATE. Nothing has been written yet.
        await wait_until(lambda: race.seams.reads_done.is_set())
        # Same tick from here on: the 1800 s deadline is now in the past.
        race.clock.bump(1801.0)
        await wait_until(lambda: race.seams.all_writes.is_set())
        for key in ORDER[winner]:
            await race.seams.release(key)

        results = await asyncio.gather(race.waiter, *actors, return_exceptions=True)
        assert not [item for item in results if isinstance(item, BaseException)], results

        expected = EXPECTED[winner]
        resolved = [
            item for item in await _resolved(race.runtime) if item["request_id"] == race.card
        ]
        assert len(resolved) == 1, f"{len(resolved)} question.resolved events for one card"
        assert resolved[0] == {
            "request_id": race.card,
            "answers": expected["answers"],
            "by": expected["by"],
            "tool_call_id": "call_race",
            "reason": expected["reason"],
        }

        row = await race.runtime.store.get_question(race.card)
        assert (row["status"], row["reason"], row["by"], row["answers"]) == (
            expected["status"],
            expected["reason"],
            expected["by"],
            expected["answers"],
        ), f"the row is not the first writer's ({winner})"

        assert race.future.wakes == 1, f"the waiter was ended {race.future.wakes} times"
        assert race.runtime.questions.pending_count == 0
        outcome = results[0]
        assert outcome.reason == "timeout"
        assert outcome.answers == UNANSWERED
    finally:
        race.clock.restore()
        await race.runtime.stop()


async def test_answer_landing_before_the_timer_wakes_the_waiter_with_the_answer(
    tmp_path, monkeypatch
):
    """The mirror case: the 1800 s timer is armed but never fires.

    Submission and sweep read ``pending`` together; the submission is released
    first, so it wins the row *and* the wake. The sweep must not publish a second
    event, the waiter must receive the answer (not ``Unanswered``), and — the
    part only this ordering can show — the ``reason is None`` outcome proves the
    manager's ``_settle`` stayed out of a user answer's way.
    """
    race, actors = await _start_both(tmp_path, monkeypatch, writers=2)
    try:
        await wait_until(lambda: race.seams.reads_done.is_set())
        await wait_until(lambda: race.seams.all_writes.is_set())
        for key in (SUBMIT, SWEEP):
            await race.seams.release(key)

        results = await asyncio.gather(race.waiter, *actors, return_exceptions=True)
        assert not [item for item in results if isinstance(item, BaseException)], results

        resolved = [
            item for item in await _resolved(race.runtime) if item["request_id"] == race.card
        ]
        assert len(resolved) == 1, f"{len(resolved)} question.resolved events for one card"
        assert resolved[0]["reason"] is None
        assert resolved[0]["answers"] == ANSWER

        row = await race.runtime.store.get_question(race.card)
        assert (row["status"], row["reason"], row["by"], row["answers"]) == (
            "resolved",
            None,
            "web",
            ANSWER,
        )

        outcome = results[0]
        assert (outcome.reason, outcome.by, outcome.answers) == (None, "web", ANSWER)
        assert race.future.wakes == 1
        assert race.runtime.questions.pending_count == 0
    finally:
        race.clock.restore()
        await race.runtime.stop()


async def test_the_seams_are_armed_and_two_stale_readers_saw_pending(tmp_path, monkeypatch):
    """T916 tripwire: the race tests must really park two stale ``pending`` readers.

    If ``_Seams`` is removed, bypassed or its read seam simplified away, this
    fails before the race cases can pass vacuously: both actors must have been
    stopped on the ``SELECT`` holding a ``pending`` row, the store methods must
    still be the seams' own wrappers, and no write may have landed yet.
    """
    assert _Seams is not None
    race, actors = await _start_both(tmp_path, monkeypatch, writers=2)
    try:
        await wait_until(lambda: race.seams.reads_done.is_set())
        assert isinstance(race.seams, _Seams)
        assert race.seams.read_count == 2
        assert [row and row.get("status") for row in race.seams.read_rows] == [
            "pending",
            "pending",
        ], "the seams did not park two stale pending readers"
        assert getattr(race.runtime.store.get_question, "__self__", None) is race.seams
        assert getattr(race.runtime.store.resolve_question, "__self__", None) is race.seams
        # Both actors have reached the conditional UPDATE seam and are parked
        # there: still no event and the row is still pending until one is let go.
        await wait_until(lambda: race.seams.write_count == 2)
        assert await _resolved(race.runtime) == []
        assert (await race.runtime.store.get_question(race.card))["status"] == "pending"

        for key in (SUBMIT, SWEEP):
            await race.seams.release(key)
        await asyncio.gather(race.waiter, *actors, return_exceptions=True)
    finally:
        race.clock.restore()
        await race.runtime.stop()


# ------------------------------------------------- a write that fails (T914)
async def test_a_failed_conditional_write_never_publishes_a_second_resolution(
    tmp_path, monkeypatch, caplog
):
    """The loser's *write* raises; it must still lose the *event* (T914).

    T889 pinned the write race and found the hole next to it: the loser in this
    test does not get ``rowcount == 0``, it gets ``SQLITE_BUSY``. ``_settle``
    turned that exception into ``changed = True`` — "I could not write, so I must
    have won" — and published a second ``question.resolved``: the model is woken
    twice, the client pops two "this card is closed" dialogs, and it happens
    exactly when storage is unhealthy (a locked database, a full disk).

    The interleaving: the sweep wins the row and announces ``aborted``; the 1800 s
    timer then reaches the conditional ``UPDATE`` and its write raises. The event
    ledger must still carry **one** resolution for the card, the row must still be
    the sweep's, and no waiter may be left hanging by the failure.
    """
    race = await _open_race(tmp_path, monkeypatch, writers=2, readers=1, fail_on={TIMER})
    sweep = asyncio.create_task(race.runtime.expire_question(race.card, reason="aborted"))
    try:
        # The sweep has read ``pending`` and is parked on its write.
        await wait_until(lambda: race.seams.write_count == 1)
        # Same tick: the 1800 s deadline is now in the past, so the timer's
        # ``_settle`` reaches the conditional write too.
        race.clock.bump(1801.0)
        await wait_until(lambda: race.seams.all_writes.is_set())
        with caplog.at_level(logging.WARNING, logger="nini_core.question"):
            await race.seams.release(SWEEP)  # the winner commits and announces
            await race.seams.release(TIMER)  # the loser's write dies instead
            results = await asyncio.gather(race.waiter, sweep, return_exceptions=True)
        assert not [item for item in results if isinstance(item, BaseException)], results

        resolved = [
            item for item in await _resolved(race.runtime) if item["request_id"] == race.card
        ]
        assert len(resolved) == 1, f"{len(resolved)} question.resolved events for one card"
        assert resolved[0] == {
            "request_id": race.card,
            "answers": UNANSWERED,
            "by": "system",
            "tool_call_id": "call_race",
            "reason": "aborted",
        }

        # The row is untouched by the failed write (the conditional write held),
        # and the failure is on the record instead of being announced as a win.
        row = await race.runtime.store.get_question(race.card)
        assert (row["status"], row["reason"], row["by"]) == ("expired", "aborted", "system")
        assert "could not persist question" in caplog.text

        # No hang: the waiter returns (with the documented deadline asymmetry —
        # the timer already cancelled it), exactly one wake, nothing pending.
        assert results[0].reason == "timeout"
        assert results[0].answers == UNANSWERED
        assert race.future.wakes == 1
        assert race.runtime.questions.pending_count == 0
    finally:
        race.clock.restore()
        await race.runtime.stop()


async def test_a_failed_write_on_a_still_pending_card_wakes_the_waiter_silently():
    """Nobody won the row either: stay silent, but never leave the caller waiting.

    The other half of T914. Here the failing write is the *only* writer, so the
    row is genuinely still ``pending``: the manager announced nothing and must not
    claim otherwise ("resolved" for a card the ledger still calls pending is a lie
    the next sweep will contradict with a second event). It must still release the
    waiter — a tool call parked on an answer that will never come is the one
    outcome worse than a missing event — and leave the row to the next sweep.
    """
    published: list[tuple[str, dict[str, Any]]] = []
    writes: list[str] = []

    async def publish(kind, session, data):
        published.append((kind, data))
        return 0

    async def persist_resolved(request_id, answers, by, reason, status):
        writes.append(reason)
        raise _Busy("database is locked")

    async def get_question(question_id):
        return {"id": question_id, "status": "pending"}

    manager = QuestionManager(
        publish=publish, persist_resolved=persist_resolved, get_question=get_question
    )
    task = asyncio.create_task(
        manager.request(session="ses_busy", questions=QUESTIONS, tool_call_id="call_busy")
    )
    await wait_until(lambda: manager.pending_count == 1)
    card = manager.pending_ids[0]
    # What a timer living outside ``wait_for`` would do: settle the card, then
    # discover its own write failed.
    await manager._settle(
        card,
        session="ses_busy",
        answers=unanswered_answers(normalize_questions(QUESTIONS)),
        by="system",
        reason="timeout",
        tool_call_id="call_busy",
    )
    outcome = await asyncio.wait_for(task, timeout=5)  # the waiter is released

    assert (outcome.reason, outcome.answers) == ("timeout", UNANSWERED)
    assert writes, "the failing write was never attempted"
    assert [kind for kind, _ in published] == ["question.requested"]
    assert manager.pending_count == 0
