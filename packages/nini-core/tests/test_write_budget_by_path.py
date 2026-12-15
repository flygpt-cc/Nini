"""A busy file is a *delay* for a turn and a *refusal* for a request (T1104).

T1098 gave bookkeeping writes a retry loop with a generous budget (~12 × 5 s).
That is right for a turn — the user is already watching the stream — and wrong
for an HTTP request: `POST /api/sessions` and `.../prompt` perform the same
writes *synchronously*, so a permanently held file turned them into a ~63 s
hang that eventually said 500.

So the budget is a property of **who is waiting** and is injected, not retyped:
`REQUEST_WRITE_BUDGET` (one busy window, then `503 store_busy`) for a request
scope, `TURN_WRITE_BUDGET` (unchanged) for a turn.

These tests pin the three properties the card asks for, and they do it without
a stopwatch constant:

* the injected budget decides the number of attempts (1 vs 12) — asserted on
  `StoreBusy.attempts` and the store's own `busy_write_retries` counter;
* the two paths are compared to **each other** (`request_waited * 2 <
  turn_waited`), never to an absolute number of seconds;
* a constraint is not busy, so it is still raised on the first attempt.

`BUSY_TIMEOUT_MS` is narrowed to milliseconds so the whole budget is a few ms:
the subject is *which budget applied*, not how slow the box is.
"""

from __future__ import annotations

import asyncio
import logging
import sqlite3

import aiosqlite
import nini_core.store as store_module
import pytest
from core_helpers import wait_for_event, wait_until
from nini_core import EchoProvider, SqliteRuntime, text_turn
from nini_core._compat import iso_now
from nini_core.errors import DuplicateEvent, StoreBusy
from nini_core.store import (
    REQUEST_WRITE_BUDGET,
    TURN_WRITE_BUDGET,
    current_write_budget,
    spawn_in_turn,
    write_budget_scope,
)

pytestmark = pytest.mark.asyncio

#: How little one attempt waits *inside* SQLite here. The budget is the subject,
#: not the box: a narrow window makes a whole budget cost milliseconds.
NARROW_BUSY_TIMEOUT_MS = 20


def make_runtime(tmp_path, provider=None) -> SqliteRuntime:
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider or EchoProvider([text_turn("unused")]),
    )
    return runtime


async def hold_write_lock(path) -> aiosqlite.Connection:
    """A second connection inside a write transaction: a neighbour that holds."""

    locker = await aiosqlite.connect(str(path), isolation_level=None)
    await locker.execute(f"PRAGMA busy_timeout={store_module.BUSY_TIMEOUT_MS}")
    await locker.execute("BEGIN IMMEDIATE")
    return locker


async def release(locker: aiosqlite.Connection) -> None:
    await locker.execute("COMMIT")
    await locker.close()


class GateAfterFirstDelta(EchoProvider):
    """Yield the first delta, then park until the test opens the gate.

    Parked inside the stream, the turn holds no write of its own, so the next
    publish is the one a neighbour's lock refuses — the CI shape T1098 fixed,
    now used to prove the *turn* budget survived a request-scoped start.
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


# ------------------------------------------------------------------ the scope
async def test_the_default_budget_is_the_turn_and_the_scope_puts_it_back() -> None:
    """Nothing opts in by accident, and the scope is not sticky."""

    assert current_write_budget() is TURN_WRITE_BUDGET
    with write_budget_scope(REQUEST_WRITE_BUDGET):
        assert current_write_budget() is REQUEST_WRITE_BUDGET
    assert current_write_budget() is TURN_WRITE_BUDGET


# ------------------------------- 反证 1: the request path gives up and says so
async def test_a_request_budget_refuses_after_one_busy_window(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """One attempt, no retry, and nothing written — the 503 precondition."""

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    runtime = make_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        locker = await hold_write_lock(runtime.store.path)
        try:
            with write_budget_scope(REQUEST_WRITE_BUDGET), pytest.raises(StoreBusy) as caught:
                await runtime.store.update_session(session.id, status="running")
        finally:
            await release(locker)

        error = caught.value
        assert error.budget == "request"
        assert error.attempts == REQUEST_WRITE_BUDGET.attempts == 1
        # The one attempt is what the counter recorded: not a hidden retry.
        assert runtime.store.busy_write_retries == 1
        assert error.retry_after_ms == REQUEST_WRITE_BUDGET.retry_after_ms
        assert error.waited_ms >= 0
        # A refusal must never be a silent success.
        row = await runtime.store.get_session(session.id)
        assert row["status"] != "running"
    finally:
        await runtime.stop()


# ------------------- 反证 2: a turn started inside a request keeps its patience
async def test_a_turn_started_inside_a_request_still_uses_the_turn_budget(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`create_task` copies the request's budget; the turn must not inherit it.

    The prompt below is sent from inside `write_budget_scope(REQUEST_WRITE_BUDGET)`
    — exactly what the decorated route does — and it starts a turn task. Without
    the reset in `Agent.start`, the turn's bookkeeping writes would be refused
    after a single window and the turn would fail with `store_busy` (the T1098
    regression). The proof is structural: the turn is refused *more than once*
    and still finishes without an `error` event.
    """

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    gate = asyncio.Event()
    runtime = make_runtime(tmp_path, GateAfterFirstDelta(text_turn("one two", chunk_size=3), gate))
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        with write_budget_scope(REQUEST_WRITE_BUDGET):
            await runtime.prompt(session.id, "hello")

        # Let the first delta land so the lock is taken mid-stream.
        await _wait_for_a_delta(runtime.store, session.id)

        locker = await hold_write_lock(runtime.store.path)
        try:
            gate.set()
            # More than the request budget's single attempt: the turn retried.
            await wait_until(lambda: runtime.store.busy_write_retries >= 2, timeout=15)
        finally:
            await release(locker)

        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=30)
        kinds = [
            str(row["type"])
            for row in await runtime.store.events_for_session(session.id, limit=200)
        ]
        assert "error" not in kinds, f"the turn died on a busy file: {kinds}"
        assert "turn.finished" in kinds
        assert (await runtime.store.get_session(session.id))["status"] == "idle"
    finally:
        await runtime.stop()


async def _wait_for_a_delta(store, session_id: str, *, timeout: float = 15.0) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        rows = await store.events_for_session(session_id, type="part.delta", limit=5)
        if rows:
            return
        await asyncio.sleep(0.01)
    raise AssertionError("the first part.delta never reached the bus")


# ------------------------ 反证 2b: request vs turn, measured on the same clock
async def test_the_request_path_waits_far_less_than_the_turn_path(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Same permanent lock, two budgets: compare them, not a stopwatch constant.

    The request write is refused after one window and reports its *measured*
    wait; the default (turn) write keeps trying until the test releases the lock.
    The assertion is the ratio between the two — `2 × request < turn` — so a
    machine that is slow at both cannot make this pass or fail by itself.
    """

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    runtime = make_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        locker = await hold_write_lock(runtime.store.path)
        try:
            with write_budget_scope(REQUEST_WRITE_BUDGET), pytest.raises(StoreBusy) as caught:
                await runtime.store.update_session(session.id, status="running")
            refused_ms = caught.value.waited_ms

            # The same statement, the same lock, the ambient (turn) budget.
            loop = asyncio.get_running_loop()
            started = loop.time()
            turn_write = asyncio.create_task(
                runtime.store.update_session(session.id, status="running")
            )
            # It must still be waiting while the request would already be gone.
            await wait_until(lambda: runtime.store.busy_write_retries >= 3, timeout=15)
            released_after_ms = int((loop.time() - started) * 1000)
        finally:
            await release(locker)

        await turn_write  # the long budget rode the lock out instead of refusing
        assert refused_ms * 2 < released_after_ms, (
            f"the request path did not give up sooner: request {refused_ms} ms,"
            f" turn still waiting at {released_after_ms} ms"
        )
        assert (await runtime.store.get_session(session.id))["status"] == "running"
    finally:
        await runtime.stop()


# ------------------------- 反证 3: a constraint is not a busy file, not retried
async def test_a_constraint_is_raised_at_once_even_inside_a_request_scope(
    tmp_path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """`UNIQUE` is an answer, not a delay: no attempt is spent on it."""

    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    runtime = make_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        row = {
            "id": "msg_duplicate",
            "session": session.id,
            "role": "user",
            "content": "once",
            "data": {},
            "created_at": iso_now(),
        }
        await runtime.store.insert_message(row)
        with write_budget_scope(REQUEST_WRITE_BUDGET), pytest.raises(sqlite3.IntegrityError):
            await runtime.store.insert_message(row)
        # No attempt was charged to the busy budget: the error was not a refusal.
        assert runtime.store.busy_write_retries == 0

        # The same for the event log's `UNIQUE(seq)`, which has a typed error.
        seq = await runtime.store.max_seq() + 1
        await runtime.store.append_event(
            seq=seq, v=1, type="turn.started", session=session.id, data={}, ts=iso_now()
        )
        with write_budget_scope(REQUEST_WRITE_BUDGET), pytest.raises(DuplicateEvent):
            await runtime.store.append_event(
                seq=seq, v=1, type="turn.started", session=session.id, data={}, ts=iso_now()
            )
        assert runtime.store.busy_write_retries == 0
    finally:
        await runtime.stop()


# ------------------------- T1146: spawn helper + explicit write budget (A+C)
async def test_spawn_in_turn_resets_an_inherited_request_budget() -> None:
    """A background task started inside a request scope runs on the turn budget."""

    async def observed() -> object:
        return current_write_budget()

    with write_budget_scope(REQUEST_WRITE_BUDGET):
        task = spawn_in_turn(observed())
        # The caller's own scope is untouched by the helper.
        assert current_write_budget() is REQUEST_WRITE_BUDGET
    assert await task is TURN_WRITE_BUDGET


async def test_store_write_requires_an_explicit_budget(tmp_path) -> None:
    """T1146 (A): ``_write`` no longer silently reads the context var."""
    runtime = make_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("explicit-budget")
        with pytest.raises(TypeError, match="budget"):
            await runtime.store._write(  # type: ignore[call-arg]
                "UPDATE sessions SET title=? WHERE id=?", ("t", session.id)
            )
    finally:
        await runtime.stop()


async def test_a_background_drain_spawned_inside_a_request_keeps_the_turn_budget(
    tmp_path, monkeypatch: pytest.MonkeyPatch, caplog
) -> None:
    """T1146 (A+C): a drain scheduled by a request must not inherit its 1 attempt.

    The queue drain is started by ``_schedule_drain`` — reachable from a prompt
    request (queue enqueue / break watcher). Under the old raw ``create_task`` it
    inherited ``REQUEST_WRITE_BUDGET``: a busy file refused its message write
    after one window, the item was dropped and no turn ever started. Spawned via
    ``spawn_in_turn`` it keeps the turn's twelve attempts.
    """
    monkeypatch.setattr(store_module, "BUSY_TIMEOUT_MS", NARROW_BUSY_TIMEOUT_MS)
    runtime = make_runtime(tmp_path)
    await runtime.start()
    try:
        session = await runtime.create_session("root")
        runtime._prompt_queues[session.id] = [
            {
                "queue_id": "q_request_drain",
                "text": "queued from a request",
                "attachments": [],
                "client_request_id": None,
                "skill_append": None,
                "skill_roots": (),
                "created_at": iso_now(),
            }
        ]
        locker = await hold_write_lock(runtime.store.path)
        try:
            with caplog.at_level(logging.WARNING, logger="nini_core.store"):
                with write_budget_scope(REQUEST_WRITE_BUDGET):
                    runtime._schedule_drain(session.id)
                # More than the request budget's single attempt: it retried.
                await wait_until(lambda: runtime.store.busy_write_retries >= 2, timeout=5)
        finally:
            await release(locker)

        await wait_for_event(runtime, "turn.finished", timeout=30)
        await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=30)
        users = [
            row["content"]
            for row in await runtime.store.list_messages(session.id, limit=10)
            if row["role"] == "user"
        ]
        assert users == ["queued from a request"]
        assert runtime.store.busy_write_retries >= 2
        assert "budget=turn" in caplog.text
    finally:
        await runtime.stop()
