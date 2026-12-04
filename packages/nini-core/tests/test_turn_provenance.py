"""Contract §29/§34: a turn names its engine, model and queue provenance.

The reported gap: ``turn.finished`` used to carry only ``{message_id, reason,
duration_ms, steps}`` plus a budget triple that appears *only* when a budget was
hit. A metrics collector therefore could not tell which release produced a turn
— it guessed from the presence of ``budget_hit`` and mis-bucketed freshly
recorded ``completed`` turns as "before 0.3.1".

These tests pin the provenance fields:

* ``turn.finished.agent_version`` is always present and equals
  ``nini_core.__version__`` (the installed release, never a second literal);
* ``turn.finished.model`` names the model the turn actually ran with.

And the queue join gap: the collector matched ``prompt.dequeued`` to
``turn.started`` by ``message_id`` and found 0 rows, so ``queue_wait_ms`` was
never sampled. The dequeue path now hands the *same* id to the turn and carries
``enqueued_at`` (the original ``prompt.queued.created_at``), so
``queue_wait = turn.started.ts − enqueued_at`` is computable from events alone.
"""

from __future__ import annotations

from datetime import datetime

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, __version__

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, *, delay: float = 0.005, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(delay=delay, chunk_size=4),
        **kwargs,
    )
    await runtime.start()
    return runtime


def finished_of(events, message_id):
    for event in events:
        data = event_data(event)
        if event_type(event) == "turn.finished" and data.get("message_id") == message_id:
            return data
    raise AssertionError(f"no turn.finished for {message_id}")


async def test_turn_finished_carries_agent_version_and_model(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("provenance")

    message_id = await runtime.prompt(session.id, "hello")
    await wait_until(lambda: not runtime.agent.is_running(session.id))

    finished = finished_of(await runtime.replay(0), message_id)
    # Always present, and it is the package version, not a stale duplicate.
    assert finished["agent_version"] == __version__
    assert __version__.count(".") == 2, __version__
    # The turn ran one model call, so the model id is reported verbatim.
    assert finished["model"] == runtime.agent.wire_model_for(session.model)
    await runtime.stop()


async def test_agent_version_is_the_installed_distribution_version():
    from importlib.metadata import PackageNotFoundError, version

    try:
        installed = version("nini-core")
    except PackageNotFoundError:  # pragma: no cover - source-only checkout
        installed = None
    if installed is not None:
        assert __version__ == installed


def started_of(events, message_id):
    found = [
        event
        for event in events
        if event_type(event) == "turn.started" and event_data(event).get("message_id") == message_id
    ]
    assert len(found) == 1, found
    return found[0]


async def test_immediate_prompt_has_no_enqueued_at(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("direct")

    message_id = await runtime.prompt(session.id, "no queue involved")
    await wait_until(lambda: not runtime.agent.is_running(session.id))

    started = started_of(await runtime.replay(0), message_id)
    # Present but null: the prompt never waited, and an old client ignores it.
    assert "enqueued_at" in event_data(started)
    assert event_data(started)["enqueued_at"] is None
    await runtime.stop()


async def test_queued_prompt_shares_message_id_and_reports_enqueued_at(tmp_path):
    runtime = await make_runtime(tmp_path, delay=0.05)
    session = await runtime.create_session("queued")

    await runtime.prompt(session.id, "first, slow")
    receipt = await runtime.prompt(session.id, "second, waits", queue=True)
    assert isinstance(receipt, dict) and receipt["queued"] is True

    await wait_until(
        lambda: (
            not runtime.agent.is_running(session.id)
            and runtime.queue_len(session.id) == 0
            and session.id not in runtime._draining
        ),
        timeout=10.0,
    )

    events = await runtime.replay(0)
    queued = [event for event in events if event_type(event) == "prompt.queued"]
    dequeued = [event for event in events if event_type(event) == "prompt.dequeued"]
    assert len(queued) == 1 and len(dequeued) == 1
    queued_data, dequeued_data = event_data(queued[0]), event_data(dequeued[0])
    assert dequeued_data["queue_id"] == receipt["queue_id"]

    # The dequeue and the turn agree on the id: the join the collector needs.
    started = started_of(events, dequeued_data["message_id"])
    started_data = event_data(started)
    assert started_data["enqueued_at"] == queued_data["created_at"]

    enqueued_at = datetime.fromisoformat(started_data["enqueued_at"])
    started_at = datetime.fromisoformat(str(started.ts))
    queue_wait_ms = (started_at - enqueued_at).total_seconds() * 1000
    # The queued prompt really waited for the running turn to finish.
    assert queue_wait_ms > 0, queue_wait_ms
    assert queue_wait_ms >= 40, queue_wait_ms  # the first turn sleeps ~50ms

    finished = finished_of(events, dequeued_data["message_id"])
    assert finished["agent_version"] == __version__
    await runtime.stop()
