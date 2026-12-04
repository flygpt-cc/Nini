"""Contract §29/§34: a finished turn names its engine and model.

The reported gap: ``turn.finished`` used to carry only ``{message_id, reason,
duration_ms, steps}`` plus a budget triple that appears *only* when a budget was
hit. A metrics collector therefore could not tell which release produced a turn
— it guessed from the presence of ``budget_hit`` and mis-bucketed freshly
recorded ``completed`` turns as "before 0.3.1".

These tests pin the provenance fields:

* ``turn.finished.agent_version`` is always present and equals
  ``nini_core.__version__`` (the installed release, never a second literal);
* ``turn.finished.model`` names the model the turn actually ran with.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, __version__

pytestmark = pytest.mark.asyncio


async def make_runtime(tmp_path, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(delay=0.005, chunk_size=4),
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
