"""ADR-0014 §3: a parent's ``turn.finished`` reports what its children spent.

The gap these tests close: a child's tokens were persisted against the *child*
session and nothing else, so a wave of 3 children at the 60k cap burned 180k —
45% of the parent's 400k turn — while the parent's own report said it had spent
almost nothing. Anyone reading cost off ``turn.finished`` under-billed every
delegating turn.

Two properties matter and they pull in opposite directions:

* when a turn *did* delegate, the numbers must be on its ``turn.finished``;
* when it did not, the event must be byte-identical to what it was before this
  field existed — an absent key, not ``0``, so no client starts rendering
  "subagents: 0 tokens" on every ordinary turn.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(delay=0.005, chunk_size=4),
    )
    await runtime.start()
    return runtime


def finished_of(events, message_id):
    for event in events:
        data = event_data(event)
        if event_type(event) == "turn.finished" and data.get("message_id") == message_id:
            return data
    raise AssertionError(f"no turn.finished for {message_id}")


async def run_turn(runtime, session_id):
    message_id = await runtime.prompt(session_id, "hello")
    await wait_until(lambda: not runtime.agent.is_running(session_id))
    return finished_of(await runtime.replay(0), message_id)


async def test_a_delegating_turn_reports_its_children_s_spend(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("parent")

    # Stand in for a finished wave: the orchestrator charges the parent, and the
    # turn that ends next must carry the numbers. Spawning real children here
    # would test the task tool, not this wiring.
    runtime.subagents._usage[session.id] = [1500, 4200]

    finished = await run_turn(runtime, session.id)
    assert finished["subagent_tokens"] == 1500
    assert finished["subagent_wall_ms"] == 4200
    # The parent's own `steps` still describes the parent only — delegation does
    # not inflate the step count a TUI renders as "完成 · N 步".
    assert finished["steps"] == 1
    await runtime.stop()


async def test_accounting_is_drained_per_turn(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("parent")

    runtime.subagents._usage[session.id] = [900, 10]
    first = await run_turn(runtime, session.id)
    assert first["subagent_tokens"] == 900

    # Second turn delegated nothing: the first turn's bill must not reappear.
    second = await run_turn(runtime, session.id)
    assert "subagent_tokens" not in second
    assert "subagent_wall_ms" not in second
    await runtime.stop()


async def test_a_plain_turn_has_no_subagent_fields(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("plain")

    finished = await run_turn(runtime, session.id)
    # Absent, not zero: an older client must see exactly what it saw before.
    assert "subagent_tokens" not in finished
    assert "subagent_wall_ms" not in finished
    await runtime.stop()
