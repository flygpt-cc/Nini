"""A neighbour's write lock is a delay, never a dead turn (T1098).

CI run 49136061326 lost `part.delta` in
`test_core_runtime_serves_rest_and_ws` because the turn's *first* bookkeeping
write raised:

    sqlite3.OperationalError: database is locked
    at agent.py:_set_status -> store.py:update_session

`_turn` caught it, logged "turn failed", and closed the turn with an `error`
event — so the deltas the test was waiting for were never published. Nothing
was wrong with the delta path: one connection held the write lock past this
store's `busy_timeout`, and the write died on its *first* refusal.

These two tests pin the property that was missing — a busy file is retried, not
fatal — and they do it without measuring the clock:

* the lock is released when the store's own retry counter proves it was
  refused (structural trigger, no `sleep` and no "hold for 5 s" constant);
* the assertions are on the *sequence of events that reached the bus*, which
  is what a client actually reads.
"""

from __future__ import annotations

import asyncio
import logging

import aiosqlite
import nini_core.store as store_module
import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn

pytestmark = pytest.mark.asyncio

#: How little the store waits *inside* SQLite in these tests. The retry is the
#: subject, not the wait: a small budget only makes the refusal happen at once
#: instead of after the production 5 s.
NARROW_BUSY_TIMEOUT_MS = 20


def make_runtime(tmp_path, provider) -> SqliteRuntime:
    return SqliteRuntime(tmp_path / "nini.db", workspace=tmp_path / "ws", provider=provider)


async def hold_write_lock(path) -> aiosqlite.Connection:
    """A second connection, inside a write transaction, like a slow neighbour."""

    locker = await aiosqlite.connect(str(path), isolation_level=None)
    await locker.execute(f"PRAGMA busy_timeout={store_module.BUSY_TIMEOUT_MS}")
    await locker.execute("BEGIN IMMEDIATE")
    return locker


async def release(locker: aiosqlite.Connection) -> None:
    await locker.execute("COMMIT")
    await locker.close()


async def deltas(store, session_id: str) -> list[dict]:
    return await store.events_for_session(session_id, type="part.delta", limit=50)


async def wait_for_delta(store, session_id: str, *, timeout: float = 15.0) -> None:
    """Block until the turn's first `part.delta` is on the bus (a real state)."""

    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if await deltas(store, session_id):
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the first part.delta never reached the bus")


async def event_types(store, session_id: str) -> list[str]:
    rows = await store.events_for_session(session_id, limit=200)
    return [str(row["type"]) for row in rows]


async def test_a_status_write_is_retried_when_a_neighbour_holds_the_lock(
    tmp_path, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    """`running` must be written even if the file was busy at the first attempt.

    Also pins the T1103 observability contract: each refusal/retry emits a
    grep-able ``store.busy_write{phase=...}`` line carrying the store counter,
    the budget and the session id, and the session-wide totals advance.
    """

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    caplog.set_level(logging.WARNING, logger="nini_core.store")
    totals_before = dict(store_module.BUSY_WRITE_TOTALS)
    runtime = make_runtime(tmp_path, EchoProvider([text_turn("unused")]))
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        locker = await hold_write_lock(runtime.store.path)
        try:
            write = asyncio.create_task(runtime.store.update_session(session.id, status="running"))

            def refused_twice() -> bool:
                # A write that already died is the failure this test exists to
                # prevent: surface *its* exception (`database is locked`) instead
                # of a bare "condition was not met in time".
                if write.done() and write.exception() is not None:
                    raise write.exception()  # type: ignore[misc]
                return runtime.store.busy_write_retries >= 2

            # The trigger is the store's own record of the refusal, not a
            # stopwatch: two refusals prove the retry loop is the thing under
            # load, and that is when a real neighbour would have released.
            await wait_until(refused_twice, timeout=15)
        finally:
            await release(locker)

        await write  # the write that used to raise `database is locked`
        row = await runtime.store.get_session(session.id)
        assert row["status"] == "running"
        assert runtime.store.busy_write_retries >= 2

        lines = [r.getMessage() for r in caplog.records if r.name == "nini_core.store"]
        assert any("store.busy_write{phase=locked" in line for line in lines), lines
        retry_lines = [line for line in lines if "store.busy_write{phase=retry" in line]
        assert retry_lines, lines
        assert f"session={session.id}" in retry_lines[0], retry_lines[0]
        assert "budget=turn" in retry_lines[0], retry_lines[0]
        assert any("store.busy_write{phase=recovered" in line for line in lines), lines
        assert store_module.BUSY_WRITE_TOTALS["locked"] > totals_before["locked"]
        assert store_module.BUSY_WRITE_TOTALS["retry"] > totals_before["retry"]
        assert store_module.BUSY_WRITE_TOTALS["recovered"] > totals_before["recovered"]
    finally:
        await runtime.stop()


class GateAfterFirstDelta(EchoProvider):
    """Yield the first delta, then park until the test opens the gate.

    Parked *inside* the stream, the turn has already published one `part.delta`
    and holds no write of its own — so the next publish is the one a neighbour's
    lock can refuse, which is exactly the CI shape.
    """

    def __init__(self, turn, gate: asyncio.Event) -> None:
        super().__init__([turn])
        self._gate = gate

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        turn = await self._next_turn(messages)
        for index, event in enumerate(turn):
            if index == 1:
                await self._gate.wait()
            yield event


async def test_a_delta_is_published_even_if_the_file_is_busy(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The CI red in one test: `part.delta` must survive a neighbour's lock.

    Two deltas, a lock taken between them, and the gate released only after the
    store has been refused twice: the second `part.delta` has no choice but to
    go through the retry. If it did not, the turn would end with `error` and
    this test would see one delta instead of two.
    """

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    gate = asyncio.Event()
    provider = GateAfterFirstDelta(text_turn("one two", chunk_size=3), gate)
    runtime = make_runtime(tmp_path, provider)
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        await runtime.prompt(session.id, "hello")

        await wait_for_delta(runtime.store, session.id)

        locker = await hold_write_lock(runtime.store.path)
        try:
            gate.set()  # let the turn publish the next delta, which must be refused
            await wait_until(lambda: runtime.store.busy_write_retries >= 2, timeout=15)
        finally:
            await release(locker)

        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=30)

        published = await deltas(runtime.store, session.id)
        kinds = await event_types(runtime.store, session.id)
        assert len(published) >= 2, f"the second delta never reached the bus: {kinds}"
        assert "error" not in kinds, f"the turn died on a busy file: {kinds}"
        assert "turn.finished" in kinds
        row = await runtime.store.get_session(session.id)
        assert row["status"] == "idle"
    finally:
        await runtime.stop()
