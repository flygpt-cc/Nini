"""Contract §24 + §34: the tool-round budget is a checkpoint, not a turn's end.

The reported defect was a turn that silently stopped after 8 rounds. These tests
pin the three things that made it a defect:

* the default interval is 32 (an ordinary multi-file refactor fits),
* ``NINI_MAX_ITERATIONS`` overrides it, and a typo cannot break the daemon,
* reaching it is *reported* — and since §34 the same turn continues automatically
  (``turn.checkpoint``), or, with ``max_auto_continues=0``, ends honestly with
  ``turn.finished{reason:"checkpoint_exhausted"}`` instead of a silent stop.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.agent import DEFAULT_MAX_ITERATIONS
from nini_core.runtime import resolve_max_iterations


def test_default_is_32_and_env_overrides_it(monkeypatch) -> None:
    monkeypatch.delenv("NINI_MAX_ITERATIONS", raising=False)
    assert DEFAULT_MAX_ITERATIONS == 32
    assert resolve_max_iterations() == 32
    assert resolve_max_iterations(5) == 5  # explicit argument wins

    monkeypatch.setenv("NINI_MAX_ITERATIONS", "50")
    assert resolve_max_iterations() == 50


def test_bad_env_value_falls_back_instead_of_crashing(monkeypatch) -> None:
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "many")
    assert resolve_max_iterations() == 32
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "0")
    assert resolve_max_iterations() == 1  # clamped, a turn always gets one round
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "  ")
    assert resolve_max_iterations() == 32


async def _runtime(tmp_path, script, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        auto_allow={"write"},
        **kwargs,
    )
    await runtime.start()
    return runtime


@pytest.mark.asyncio
async def test_runtime_reads_the_env_at_construction(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("NINI_MAX_ITERATIONS", "7")
    runtime = await _runtime(tmp_path, [text_turn("hi")])
    assert runtime.max_iterations == 7
    assert runtime.agent.max_iterations == 7
    assert runtime.info()["max_iterations"] == 7
    await runtime.stop()


@pytest.mark.asyncio
async def test_ten_tool_rounds_are_no_longer_cut_short(tmp_path) -> None:
    """Regression for the report: >8 rounds used to stop mid-task."""
    script = [
        tool_turn(call("write", {"path": f"f{index}.txt", "content": str(index)}))
        for index in range(10)
    ] + [text_turn("done")]
    runtime = await _runtime(tmp_path, script)
    session = await runtime.create_session()
    await runtime.prompt(session.id, "ten files")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=20.0)

    for index in range(10):
        assert (tmp_path / "ws" / f"f{index}.txt").read_text() == str(index)
    events = await runtime.replay(0)
    completed = [event_data(item) for item in events if event_type(item) == "message.completed"]
    assert not any(item.get("error") == "max_iterations" for item in completed)
    assert not [item for item in events if event_type(item) == "error"]
    await runtime.stop()


@pytest.mark.asyncio
async def test_checkpoint_ends_the_turn_when_auto_continue_is_off(tmp_path) -> None:
    """$34: `max_auto_continues=0` is the pre-§34 behaviour at a checkpoint."""
    script = [
        tool_turn(call("write", {"path": f"g{index}.txt", "content": str(index)}))
        for index in range(3)
    ]
    runtime = await _runtime(tmp_path, script, max_iterations=2, max_auto_continues=0)
    session = await runtime.create_session()
    await runtime.prompt(session.id, "three files, two rounds")
    await wait_until(lambda: not runtime.agent.is_running(session.id), timeout=20.0)

    assert (tmp_path / "ws" / "g0.txt").exists()
    assert (tmp_path / "ws" / "g1.txt").exists()
    assert not (tmp_path / "ws" / "g2.txt").exists(), "the budget must actually stop the loop"

    events = await runtime.replay(0)
    assert not [item for item in events if event_type(item) == "turn.checkpoint"]
    finished = [
        event_data(item) for item in events if event_type(item) == "turn.finished"
    ]
    assert finished[-1]["reason"] == "checkpoint_exhausted"
    assert finished[-1]["iterations"] == 2
    assert "checkpoints" not in finished[-1], "no auto-continue happened"

    completed = [event_data(item) for item in events if event_type(item) == "message.completed"]
    limit = [item for item in completed if item.get("error") == "checkpoint_exhausted"]
    assert len(limit) == 1
    assert limit[0]["iterations"] == 2
    assert limit[0]["message_id"].startswith("msg_")
    # §24: no bare `error` event — clients would render it as a crashed turn.
    assert not [item for item in events if event_type(item) == "error"]
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()
