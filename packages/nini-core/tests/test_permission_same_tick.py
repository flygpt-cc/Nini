"""The 120 s timer and a REST approval race for one tick; one of them may win (T922).

An approval request has two closers that can act at the same instant:

1. the 120 s deadline inside :meth:`PermissionManager.request`
   (``asyncio.wait_for`` → ``settle_conditionally`` writing ``deny``/``system``);
2. a REST client's decision (``RuntimeBase.resolve_permission`` → the
   conditional ``UPDATE`` → :meth:`PermissionManager.resolve` waking the waiter).

T920 made this safe on paper: the manager writes the row *before* it announces,
and when its conditional write loses (``rowcount == 0``, :class:`WriteVerdict.LOST`)
it reads the row back and reports **the row's** decision instead of its own
timeout. Before that change the timeout published ``deny``/``timeout`` first and
then found the row already closed as ``allow``/``web`` — one request, two
opposite ``permission.resolved`` events, the first of them a lie that also
contradicted the HTTP response the client had already been given.

T920 shipped without an automated test for this interleaving (its own report
said so). This module pins it, with the same deterministic machinery T889 used
for decision cards — no ``sleep`` decides who goes first:

* **the interleaving is chosen.** Both writers are parked on the conditional
  ``UPDATE`` (:class:`_Seams`); the test releases them in the order it wants and
  waits for each write to hit the store before releasing the next. The REST
  actor's ``SELECT`` has already returned ``pending`` by then, so its decision is
  genuinely stale when it writes — that stale read is half the race.
* **the deadline is driven by a fake clock** (:class:`_BumpableClock`): the
  waiter is opened with a real 120 s deadline and the test pushes that deadline
  into the past *after* the REST route has read ``pending``, so "the timer fires
  on the same tick" is deterministic.
* **both winners are parameterised** (``timeout`` / ``rest``) and each asserts the
  whole triple: exactly one ``permission.resolved``, its decision equal to the
  row's, the waiter's ``allowed`` equal to the row's, and nothing left pending.

The counter-test this file was written for: move the manager's publish back in
front of its conditional write (the pre-T920 order). The ``rest`` case then emits
``deny``/``timeout`` while the row says ``allow``/``web`` and the caller returns
``allowed=True`` — red on both "one event" and "the event says what the row
says". The ``timeout`` case stays green under that edit, and that is correct:
when the waiter's own write wins there was never a second decision to contradict.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from typing import Any

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime

pytestmark = pytest.mark.asyncio

#: The conditional write's ``(by, decision)`` is the only thing that tells the two
#: closers apart at the seam: the timer writes ``("system", "deny")`` and the REST
#: route writes ``("web", "allow")``.
Key = tuple[str, str | None]

TIMEOUT: Key = ("system", "deny")
REST: Key = ("web", "allow")

#: Who writes the row first. The loser is always the other one.
ORDER: dict[str, tuple[Key, ...]] = {
    "timeout": (TIMEOUT, REST),
    "rest": (REST, TIMEOUT),
}

#: What the ledger must hold after each winner — the *first* writer's decision.
EXPECTED: dict[str, dict[str, Any]] = {
    "timeout": {"decision": "deny", "by": "system"},
    "rest": {"decision": "allow", "by": "web"},
}

#: The deadline the waiter is opened with (production ``DEFAULT_TIMEOUT``).
DEADLINE = 120.0


class _WakeCountingFuture(asyncio.Future):
    """The waiter's future, counting every attempt to end it.

    ``wait_for`` ends it by cancelling on the deadline; ``resolve`` ends it with
    ``set_result``. A second ending would either raise ``InvalidStateError``
    inside the loser or silently overwrite the first decision, so the count
    doubles as "exactly one path closed the waiter".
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
    """``loop.time`` the test can move forward, so the 120 s deadline is ours.

    Only an *offset* moves, so ``asyncio.sleep`` and :func:`wait_until` keep
    working (their deadlines are computed from the same bumped clock). What the
    offset can do is push an already scheduled deadline into the past — which is
    exactly how the timeout is made to fire on the tick this test picks, without
    waiting 120 real seconds.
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


class _Seams:
    """Park both closers on the conditional ``UPDATE``.

    ``get_permission`` is wrapped only to *count* reads (evidence that the REST
    route really did see ``pending`` before writing); ``resolve_permission`` is
    the gate: each writer blocks on its own event until :meth:`release` is called
    for it, and :meth:`release` returns only after that write has hit the store,
    so the release order *is* the write order.
    """

    def __init__(self, store: Any, monkeypatch: pytest.MonkeyPatch, *, writers: int) -> None:
        self._real_read = store.get_permission
        self._real_write = store.resolve_permission
        self._writers = writers
        self.read_count = 0
        self.write_count = 0
        self.all_writes = asyncio.Event()
        self._go: dict[Key, asyncio.Event] = {}
        self._finished: dict[Key, asyncio.Event] = {}
        monkeypatch.setattr(store, "get_permission", self._read)
        monkeypatch.setattr(store, "resolve_permission", self._write)

    async def _read(self, permission_id: str) -> dict[str, Any] | None:
        row = await self._real_read(permission_id)
        self.read_count += 1
        return row

    async def _write(self, permission_id: str, decision: str, by: str, resolved_at: str) -> bool:
        key = (by, decision)
        self._go.setdefault(key, asyncio.Event())
        finished = self._finished.setdefault(key, asyncio.Event())
        self.write_count += 1
        if self.write_count == self._writers:
            self.all_writes.set()
        await self._go[key].wait()
        try:
            return await self._real_write(permission_id, decision, by, resolved_at)
        finally:
            finished.set()

    async def release(self, key: Key) -> None:
        """Let *key*'s write run, and wait until it has actually hit the store."""
        self._go[key].set()
        await asyncio.wait_for(self._finished[key].wait(), timeout=5)


@dataclass(slots=True)
class _Race:
    runtime: SqliteRuntime
    clock: _BumpableClock
    seams: _Seams
    request_id: str
    future: _WakeCountingFuture
    waiter: asyncio.Task
    session_id: str


async def _resolved(runtime: SqliteRuntime, request_id: str) -> list[dict[str, Any]]:
    return [
        event_data(event)
        for event in await runtime.replay(0)
        if event_type(event) == "permission.resolved"
        and event_data(event).get("request_id") == request_id
    ]


async def _open_race(
    tmp_path: Any, monkeypatch: pytest.MonkeyPatch, *, turn: str | None = None
) -> _Race:
    """A runtime with a fake clock, one live approval waiter and gated writes."""
    runtime = SqliteRuntime(
        tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
    )
    await runtime.start()
    loop = asyncio.get_running_loop()
    clock = _BumpableClock(loop)
    real_create_future = loop.create_future
    monkeypatch.setattr(loop, "time", clock.time)
    monkeypatch.setattr(loop, "create_future", lambda: _WakeCountingFuture(loop=loop))
    seams = _Seams(runtime.store, monkeypatch, writers=2)

    session = await runtime.create_session("perm-race")
    waiter = asyncio.create_task(
        runtime.permissions.request(
            session=session.id,
            tool="write",
            title="edit a file",
            message_id="msg_race",
            timeout=DEADLINE,
            turn=turn,
            author={"kind": "host"},
        )
    )
    await wait_until(lambda: runtime.permissions.pending_count == 1)
    request_id = runtime.permissions.pending_ids[0]
    # The manager's own future (private on purpose: it is the object the wake
    # counter lives on, and no public accessor exposes it).
    future = runtime.permissions._pending[request_id].future
    # Only the waiter's future needs counting; restore the loop so the rest of
    # the test (gather, wait_for) builds ordinary futures.
    monkeypatch.setattr(loop, "create_future", real_create_future)
    assert isinstance(future, _WakeCountingFuture), "create_future patch missed the waiter"
    return _Race(
        runtime=runtime,
        clock=clock,
        seams=seams,
        request_id=request_id,
        future=future,
        waiter=waiter,
        session_id=session.id,
    )


@pytest.mark.parametrize("winner", ["timeout", "rest"])
async def test_timeout_and_rest_racing_one_tick_resolve_once(tmp_path, monkeypatch, winner):
    """The 120 s timer and a REST approval both close the row; exactly one wins.

    Interleaving: the REST route reads ``pending`` and parks on its conditional
    ``UPDATE``; then the fake clock jumps past the deadline, so the waiter's
    ``wait_for`` fires and its ``settle_conditionally`` reaches the same
    ``UPDATE`` and parks. Both now hold a stale decision. The test releases the
    writes in *winner*'s order.

    Whatever the order, the ledger must show:

    * exactly **one** ``permission.resolved`` for the request, carrying the
      **row's** decision — not the loser's intent;
    * the row holds the first writer's ``decision`` / ``by``;
    * the waiter's ``allowed`` matches the row (never "row deny, allowed True" or
      the reverse), and ``timed_out`` is only set when the timeout really
      decided;
    * the waiter is ended exactly once and nothing is left pending.
    """
    race = await _open_race(tmp_path, monkeypatch)
    rest = asyncio.create_task(race.runtime.resolve_permission(race.request_id, "allow", by="web"))
    try:
        # REST has read `pending` and is parked on the conditional UPDATE.
        await wait_until(lambda: race.seams.write_count == 1)
        assert race.seams.read_count == 1, "REST never read the row before writing"
        # Same tick from here on: the 120 s deadline is now in the past, so the
        # waiter's timeout branch reaches the conditional UPDATE too.
        race.clock.bump(DEADLINE + 1.0)
        await wait_until(lambda: race.seams.all_writes.is_set())

        for key in ORDER[winner]:
            await race.seams.release(key)

        results = await asyncio.gather(race.waiter, rest, return_exceptions=True)
        assert not [item for item in results if isinstance(item, BaseException)], results
        outcome = results[0]
        rest_row = results[1]

        expected = EXPECTED[winner]
        resolved = await _resolved(race.runtime, race.request_id)
        assert len(resolved) == 1, f"{len(resolved)} permission.resolved events for one request"
        event = resolved[0]

        row = await race.runtime.store.get_permission(race.request_id)
        assert (row["decision"], row["by"]) == (expected["decision"], expected["by"]), (
            f"the row is not the first writer's ({winner})"
        )
        assert row["status"] == "resolved"

        # The event says what the row says; the caller is told the same thing.
        assert (event["decision"], event["by"]) == (row["decision"], row["by"])
        assert outcome.allowed == (row["decision"] == "allow")
        assert (outcome.decision, outcome.by) == (row["decision"], row["by"])
        # A second REST caller is told the stored decision too, not its request.
        assert (rest_row["decision"], rest_row["by"]) == (row["decision"], row["by"])

        if winner == "timeout":
            assert event.get("reason") == "timeout"
            assert outcome.timed_out is True
        else:
            assert "reason" not in event, "the REST decision was reported as a timeout"
            assert outcome.timed_out is False

        assert race.future.wakes == 1, f"the waiter was ended {race.future.wakes} times"
        assert race.runtime.permissions.pending_count == 0
        assert race.runtime.permissions.pending_ids == []
    finally:
        race.clock.restore()
        await race.runtime.stop()


@pytest.mark.parametrize("scope", ["session", "turn"])
async def test_a_winning_rest_grant_with_a_non_once_scope_echoes_it(tmp_path, monkeypatch, scope):
    """T936: the same-tick race must not lose the REST winner's scope.

    T922 covered only ``scope="once"``. When the REST route grants ``session``
    or ``turn`` and wins the conditional write while the timeout waiter loses,
    the single ``permission.resolved`` event must still carry that scope (and
    tool), and the manager's standing table must actually hold it — otherwise
    the UI treats the approval as one-shot and asks again on the next call.
    """
    race = await _open_race(tmp_path, monkeypatch, turn="turn_race")
    rest = asyncio.create_task(
        race.runtime.resolve_permission(race.request_id, "allow", by="web", scope=scope)
    )
    try:
        await wait_until(lambda: race.seams.write_count == 1)
        assert race.seams.read_count == 1, "REST never read the row before writing"
        race.clock.bump(DEADLINE + 1.0)
        await wait_until(lambda: race.seams.all_writes.is_set())
        for key in ORDER["rest"]:
            await race.seams.release(key)

        results = await asyncio.gather(race.waiter, rest, return_exceptions=True)
        assert not [item for item in results if isinstance(item, BaseException)], results
        outcome = results[0]

        resolved = await _resolved(race.runtime, race.request_id)
        assert len(resolved) == 1, f"{len(resolved)} permission.resolved events for one request"
        event = resolved[0]
        assert (event["decision"], event["by"]) == ("allow", "web")
        assert (event.get("scope"), event.get("tool")) == (scope, "write")
        assert outcome.allowed is True
        assert (outcome.decision, outcome.by) == ("allow", "web")
        assert outcome.scope == scope
        assert outcome.timed_out is False
        assert race.runtime.permissions.match_scope(race.session_id, "write", "turn_race") == scope
    finally:
        race.clock.restore()
        await race.runtime.stop()
