"""`/consolelog` prefix attribution: *why* the prompt cache broke (2026-12-08).

A prefix cache matches the longest identical prefix, so only four things can
invalidate it inside one session: the system prompt, the tool specs, the kept
message sequence and the model/provider identity. These tests pin the
first-match-wins order documented in ``Agent._console_reason`` plus the two
real-turn cases that prove the hashes are computed from what is actually sent.
"""

from __future__ import annotations

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime


async def make_runtime(tmp_path):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(delay=0),
    )
    await runtime.start()
    return runtime


async def run_turn(runtime, session_id, text="hello"):
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))
    return runtime.console_log(session_id)[0]


def snapshot(
    *,
    model: str = "echo",
    provider: str = "echo",
    system_hash: str = "sys_aaaaaaaa",
    tools_hash: str = "tools_aaaaaaa",
    ids: list[str] | None = None,
    hashes: list[str] | None = None,
) -> dict:
    return {
        "model": model,
        "provider": provider,
        "system_hash": system_hash,
        "tools_hash": tools_hash,
        "ids": ids if ids is not None else ["m1", "m2", "m3"],
        "hashes": hashes if hashes is not None else ["h1", "h2", "h3"],
    }


def reason(previous, current, rate=None):
    from nini_core.agent import Agent

    return Agent._console_reason(previous, current, rate)


@pytest.mark.asyncio
async def test_first_call_is_attributed_to_first_call(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("first")

    record = await run_turn(runtime, session.id)

    assert record["prefix"]["reason"] == "first_call"
    assert record["prefix"]["common_prefix"] is None
    assert record["prefix"]["diverged_at"] is None
    assert len(record["prefix"]["system_hash"]) == 12
    assert len(record["prefix"]["tools_hash"]) == 12
    await runtime.stop()


@pytest.mark.asyncio
async def test_a_changed_system_prompt_is_system_changed(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("system")

    first = await run_turn(runtime, session.id)
    runtime.agent.system_prompt = runtime.agent.system_prompt + "\nExtra rule."
    second = await run_turn(runtime, session.id, "again")

    assert second["prefix"]["reason"] == "system_changed"
    assert second["prefix"]["system_hash"] != first["prefix"]["system_hash"]
    assert second["prefix"]["tools_hash"] == first["prefix"]["tools_hash"]
    await runtime.stop()


@pytest.mark.asyncio
async def test_changed_tool_specs_are_tools_changed(tmp_path):
    runtime = await make_runtime(tmp_path)
    session = await runtime.create_session("tools")

    first = await run_turn(runtime, session.id)
    original = runtime.agent.tools.specs
    runtime.agent.tools.specs = lambda: []
    try:
        second = await run_turn(runtime, session.id, "again")
    finally:
        runtime.agent.tools.specs = original

    assert second["prefix"]["reason"] == "tools_changed"
    assert second["prefix"]["tools_hash"] != first["prefix"]["tools_hash"]
    assert second["prefix"]["system_hash"] == first["prefix"]["system_hash"]
    await runtime.stop()


def test_an_inserted_message_diverges_at_its_index():
    previous = snapshot(ids=["m1", "m2", "m3"], hashes=["h1", "h2", "h3"])
    current = snapshot(
        ids=["m1", "m9", "m2", "m3"],
        hashes=["h1", "h9", "h2", "h3"],
    )

    common, diverged, why = reason(previous, current)

    assert why == "message_inserted"
    assert common == 1
    assert diverged == 1, "the first differing position is the inserted message"


def test_a_trimmed_history_is_history_trimmed():
    previous = snapshot(ids=["m1", "m2", "m3"], hashes=["h1", "h2", "h3"])
    current = snapshot(ids=["m3"], hashes=["h3"])

    common, diverged, why = reason(previous, current)

    assert why == "history_trimmed"
    assert common == 0
    assert diverged == 0
    assert "m1" not in current["ids"] and "m2" not in current["ids"]


def test_a_model_switch_wins_over_a_system_change():
    previous = snapshot(model="echo", system_hash="old")
    current = snapshot(model="other-model", system_hash="new")

    _common, _diverged, why = reason(previous, current)

    assert why == "model_changed", "model identity is checked before the prompt"


def test_identical_prefix_but_a_rate_drop_is_provider_cache_miss():
    previous = snapshot(ids=["m1", "m2"], hashes=["h1", "h2"])
    previous["cache_hit_rate"] = 0.80
    current = snapshot(ids=["m1", "m2"], hashes=["h1", "h2"])

    common, diverged, why = reason(previous, current, 0.20)

    assert why == "provider_cache_miss"
    assert common == 2
    assert diverged is None, "the prefix did not move; the supplier missed"
