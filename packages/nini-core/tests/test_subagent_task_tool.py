"""ADR-0020 "agent as tool": the `task` tool against a real sqlite runtime.

These are the tests the original ``subagent.py`` docstring said could not be
written until spawning existed: a child is now a real session running a real
turn, so everything here goes through the provider, the store and the bus.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "task"}


async def make_runtime(tmp_path, script, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script),
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=15.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def children_of(runtime, parent_id):
    """The store's child listing (``list_sessions`` is roots-only, no kwargs)."""

    rows, _ = await runtime.store.list_sessions_page(include_all=True, parent_id=parent_id)
    return rows


async def tool_result_parts(runtime, session_id):
    parts = await runtime.store.list_parts_for_session(session_id)
    return [p for p in parts if p.get("type") == "tool"]


async def task_payload(runtime, session_id):
    """The summaries the parent actually received, parsed out of the tool part.

    ``state`` is the wire shape the UI reads (``status``/``output``/``error``),
    so a test that wants the payload has to go through the same JSON.
    """

    parts = await tool_result_parts(runtime, session_id)
    part = next(p for p in parts if p["tool"]["name"] == "task")
    return part["state"], (
        json.loads(part["state"]["output"]) if part["state"].get("output") else None
    )


async def test_task_spawns_a_child_and_returns_only_its_summary(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        [
            # 1) parent calls task
            tool_turn(
                call("task", {"prompt": "find the config loader", "label": "explore"}),
                text="delegating",
            ),
            # 2) the child's own turn
            text_turn("the loader lives in nini_core/config.py"),
            # 3) parent wraps up
            text_turn("done"),
        ],
    )
    parent = await runtime.create_session("root")
    await runtime.prompt(parent.id, "where is the config loader?")
    await wait_idle(runtime, parent.id)
    await wait_idle(runtime, parent.id)

    # The child is a real session hanging off the parent.
    children = await children_of(runtime, parent.id)
    assert len(children) == 1
    child = children[0]
    assert child["kind"] == "subagent"
    assert child["label"] == "explore"

    # The parent's tool result carries the summary, not the child's transcript.
    state, payload = await task_payload(runtime, parent.id)
    assert state["status"] == "completed"
    assert payload == [
        {
            "ok": True,
            "label": "explore",
            "conclusion": "the loader lives in nini_core/config.py",
            "files_touched": [],
            "open_questions": [],
        }
    ]


async def test_fan_out_runs_children_in_parallel_and_keeps_request_order(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(
                call(
                    "task",
                    {
                        "tasks": [
                            {"prompt": "look at a", "label": "a"},
                            {"prompt": "look at b", "label": "b"},
                        ]
                    },
                )
            ),
            text_turn("finding a"),
            text_turn("finding b"),
            text_turn("done"),
        ],
    )
    parent = await runtime.create_session("root")
    await runtime.prompt(parent.id, "compare a and b")
    await wait_idle(runtime, parent.id)

    children = await children_of(runtime, parent.id)
    assert {c["label"] for c in children} == {"a", "b"}

    _, payload = await task_payload(runtime, parent.id)
    # Order follows the request, whatever order the provider finished in.
    assert [item["label"] for item in payload] == ["a", "b"]
    assert [item["conclusion"] for item in payload] == ["finding a", "finding b"]


async def test_concurrency_stays_under_the_per_parent_cap(tmp_path):
    """3 children at a time: the 4th waits its turn (ADR-0014 §2)."""

    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(
                call(
                    "task",
                    {"tasks": [{"prompt": f"q{i}", "label": f"s{i}"} for i in range(5)]},
                )
            ),
            *[text_turn(f"answer {i}") for i in range(5)],
            text_turn("done"),
        ],
    )
    seen_peak = 0

    original = runtime.agent.start

    def tracking_start(session_id, **kwargs):
        nonlocal seen_peak
        running = len([s for s in runtime.agent.running_sessions() if s != session_id])
        seen_peak = max(seen_peak, running)
        return original(session_id, **kwargs)

    runtime.agent.start = tracking_start  # type: ignore[method-assign]

    parent = await runtime.create_session("root")
    await runtime.prompt(parent.id, "fan out")
    await wait_idle(runtime, parent.id)

    assert len(await children_of(runtime, parent.id)) == 5
    assert seen_peak <= 3


async def test_depth_cap_refuses_a_third_generation(tmp_path):
    """root → child → grandchild is depth 2; a great-grandchild is refused."""

    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(call("task", {"prompt": "level 1", "label": "c1"})),
            tool_turn(call("task", {"prompt": "level 2", "label": "c2"})),
            tool_turn(call("task", {"prompt": "level 3", "label": "c3"})),
            text_turn("leaf"),
            text_turn("grandchild done"),
            text_turn("child done"),
            text_turn("root done"),
        ],
    )
    parent = await runtime.create_session("root")
    await runtime.prompt(parent.id, "go deep")
    await wait_idle(runtime, parent.id)

    c1 = (await children_of(runtime, parent.id))[0]
    c2 = (await children_of(runtime, c1["id"]))[0]
    # The depth-2 child was allowed, but its own `task` call was refused, so no
    # third generation exists.
    assert await children_of(runtime, c2["id"]) == []

    state, _ = await task_payload(runtime, c2["id"])
    assert state["status"] == "error"
    assert "depth" in state["error"].lower()


async def test_aborting_the_parent_takes_the_child_down(tmp_path):
    """ADR-0021: parent dies ⇒ child dies, in one cascade."""

    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(call("task", {"prompt": "slow work", "label": "slow"})),
            text_turn("child"),
            text_turn("parent"),
        ],
    )
    parent = await runtime.create_session("root")
    await runtime.prompt(parent.id, "start")
    # Wait for the child to exist, then kill the parent mid-flight.
    children = []
    for _ in range(200):
        children = await children_of(runtime, parent.id)
        if children:
            break
        await asyncio.sleep(0.01)
    assert children

    await runtime.abort(parent.id)
    await wait_idle(runtime, parent.id)

    child_id = children[0]["id"]
    row = await runtime.store.get_session(child_id)
    assert row["status"] == "idle"
    assert not runtime.agent.is_running(child_id)


async def test_task_is_unavailable_without_an_orchestrator(tmp_path):
    """A ctx with no orchestrator says so instead of faking a summary."""

    from nini_core.tools import TaskTool
    from nini_core.tools.base import ToolContext

    assert ToolContext(workspace=tmp_path / "ws", session_id="ses_x").subagents is None
    with pytest.raises(Exception) as caught:
        await TaskTool()._run(
            {"prompt": "hi"}, ToolContext(workspace=tmp_path / "ws", session_id="ses_x")
        )
    assert getattr(caught.value, "code", None) == "subagent_unavailable"


class GatedChildProvider(EchoProvider):
    """Scripted parent; the child blocks until the test releases or aborts it."""

    def __init__(self, parent_turns: list) -> None:
        super().__init__()
        self._parent_turns = list(parent_turns)
        self.child_started = asyncio.Event()
        self.release = asyncio.Event()

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        system = str(messages[0].get("content")) if messages else ""
        if "You are a subagent" in system:
            self.child_started.set()
            await self.release.wait()
            for event in text_turn("child finished after all"):  # pragma: no cover
                yield event
            return
        turn = self._parent_turns.pop(0) if self._parent_turns else text_turn("parent script ended")
        for event in turn:
            yield event


async def wait_child(runtime, parent_id, timeout=10.0):
    """Poll for the child session row (the parent creates it before its turn)."""

    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        children = await children_of(runtime, parent_id)
        if children:
            return children[0]
        await asyncio.sleep(0.01)
    raise AssertionError("the child session never appeared")


async def test_an_aborted_child_is_reported_as_a_failure_not_a_success(tmp_path):
    """The child's status alone cannot tell "finished" from "was cut short".

    An aborted turn ends as ``idle`` (contract §29 says the reason is `aborted`,
    the status is not `error`), so the old summary read ``ok=True`` with an empty
    conclusion — the parent was told a delegated run it killed had succeeded.
    """
    provider = GatedChildProvider(
        [
            tool_turn(call("task", {"prompt": "slow work", "label": "slow"}), text="delegating"),
            text_turn("it was cut short, I will continue myself"),
        ]
    )
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    parent = await runtime.create_session("root")
    try:
        await runtime.prompt(parent.id, "start")
        await asyncio.wait_for(provider.child_started.wait(), 10)
        child = await wait_child(runtime, parent.id)
        assert await runtime.abort(child["id"]) is True
        provider.release.set()
        await wait_idle(runtime, parent.id)
        await wait_idle(runtime, parent.id)

        state, payload = await task_payload(runtime, parent.id)
        assert state["status"] == "error"
        assert payload[0]["ok"] is False
        assert "aborted" in payload[0]["reason"]
    finally:
        await runtime.stop()


async def test_files_touched_counts_only_successful_writes(tmp_path):
    """A write that failed (or was denied) never touched the file.

    ``files_touched`` is the merge-conflict signal between sibling children; a
    failed write listed there invents a conflict that does not exist.
    """
    runtime = await make_runtime(
        tmp_path,
        [
            tool_turn(call("task", {"prompt": "write two things", "label": "writer"})),
            tool_turn(call("write", {"path": "ok.txt", "content": "fine"})),
            # Writing to the workspace root is a directory: the tool fails.
            tool_turn(call("write", {"path": ".", "content": "nope"})),
            text_turn("child done"),
            text_turn("parent done"),
        ],
    )
    parent = await runtime.create_session("root")
    try:
        await runtime.prompt(parent.id, "delegate")
        await wait_idle(runtime, parent.id)
        await wait_idle(runtime, parent.id)

        child = (await children_of(runtime, parent.id))[0]
        tool_states = [p["state"]["status"] for p in await tool_result_parts(runtime, child["id"])]
        assert "completed" in tool_states and "error" in tool_states

        _, payload = await task_payload(runtime, parent.id)
        assert payload[0]["ok"] is True
        assert payload[0]["files_touched"] == ["ok.txt"], "only the write that succeeded"
    finally:
        await runtime.stop()
