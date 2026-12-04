"""`tasks=[...]` with `depends_on`: validation, ordering, and write conflicts.

The DAG machinery existed before the tool could express it: `check_acyclic` had
zero callers outside its own test. These cover the wiring — a malformed batch is
refused before anything is spawned, a dependent shard really waits, a failed
prerequisite skips its dependents instead of hanging, and two children writing
the same path are reported to the parent.
"""

from __future__ import annotations

import asyncio
import json

import pytest
import pytest_asyncio
from core_helpers import wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.subagent import (
    SUBAGENT_MAX_PER_CALL,
    SubagentOrchestrator,
    SubagentSpec,
    SubagentSummary,
    detect_write_conflicts,
)

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "task"}


# `pytest.mark.asyncio` does not reach fixtures — an async fixture without this
# decorator is silently treated as sync and every test errors at setup.
@pytest_asyncio.fixture
async def make_runtime(tmp_path):
    """Build runtimes and *stop* them: an unstopped one keeps sqlite's writer
    thread alive, so the pytest process would finish the test and then hang."""

    started: list[SqliteRuntime] = []

    async def _make(script):
        # One db per runtime: two SqliteRuntime objects sharing a file deadlock
        # on the writer lock, which is a test bug that looks like a product bug.
        path = tmp_path / f"nini-{len(started)}.db"
        runtime = SqliteRuntime(
            path,
            workspace=tmp_path / "ws",
            provider=EchoProvider(script),
            auto_allow=AUTO_ALL,
        )
        await runtime.start()
        started.append(runtime)
        return runtime

    yield _make

    for runtime in started:
        await runtime.stop()


async def wait_idle(runtime, session_id, timeout=15.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def task_part(runtime, session_id):
    parts = await runtime.store.list_parts_for_session(session_id)
    part = next(p for p in parts if p.get("type") == "tool" and p["tool"]["name"] == "task")
    return part["state"]


async def children_of(runtime, parent_id):
    rows, _ = await runtime.store.list_sessions_page(include_all=True, parent_id=parent_id)
    return rows


# ------------------------------------------------------------------ pure parts


class TestWriteConflicts:
    def test_no_conflict_when_each_child_owns_its_files(self) -> None:
        summaries = [
            SubagentSummary(ok=True, label="a", files_touched=["x.py"]),
            SubagentSummary(ok=True, label="b", files_touched=["y.py"]),
        ]
        assert detect_write_conflicts(summaries) == {}

    def test_one_path_two_children_is_a_conflict(self) -> None:
        summaries = [
            SubagentSummary(ok=True, label="a", files_touched=["x.py", "shared.py"]),
            SubagentSummary(ok=True, label="b", files_touched=["shared.py"]),
        ]
        assert detect_write_conflicts(summaries) == {"shared.py": ["a", "b"]}

    def test_a_child_writing_a_path_twice_is_not_in_conflict_with_itself(self) -> None:
        summaries = [SubagentSummary(ok=True, label="a", files_touched=["x.py", "x.py"])]
        assert detect_write_conflicts(summaries) == {}

    def test_a_failed_child_still_counts(self) -> None:
        # Half a file written before the crash is exactly what the sibling's
        # write has to be checked against.
        summaries = [
            SubagentSummary(ok=False, label="a", reason="boom", files_touched=["x.py"]),
            SubagentSummary(ok=True, label="b", files_touched=["x.py"]),
        ]
        assert detect_write_conflicts(summaries) == {"x.py": ["a", "b"]}


# ------------------------------------------------------------ batch validation


@pytest.mark.asyncio
class TestBatchValidation:
    async def test_duplicate_labels_are_refused_before_any_child_exists(self, make_runtime):
        runtime = await make_runtime(
            [
                tool_turn(
                    call(
                        "task",
                        {"tasks": [{"prompt": "a", "label": "x"}, {"prompt": "b", "label": "x"}]},
                    )
                )
            ],
        )
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "error"
        assert "unique" in state["error"].lower()
        assert await children_of(runtime, parent.id) == []

    async def test_unknown_dependency_is_refused(self, make_runtime):
        runtime = await make_runtime(
            [
                tool_turn(
                    call("task", {"tasks": [{"prompt": "a", "label": "x", "depends_on": ["nope"]}]})
                )
            ],
        )
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "error"
        assert "nope" in state["error"]
        assert await children_of(runtime, parent.id) == []

    async def test_a_cycle_is_refused_at_enqueue(self, make_runtime):
        runtime = await make_runtime(
            [
                tool_turn(
                    call(
                        "task",
                        {
                            "tasks": [
                                {"prompt": "a", "label": "x", "depends_on": ["y"]},
                                {"prompt": "b", "label": "y", "depends_on": ["x"]},
                            ]
                        },
                    )
                )
            ],
        )
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "error"
        assert "cycle" in state["error"].lower()
        assert await children_of(runtime, parent.id) == []

    async def test_a_batch_over_the_cap_is_refused(self, make_runtime):
        too_many = [{"prompt": f"q{i}", "label": f"s{i}"} for i in range(SUBAGENT_MAX_PER_CALL + 1)]
        runtime = await make_runtime([tool_turn(call("task", {"tasks": too_many}))])
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "error"
        assert await children_of(runtime, parent.id) == []

    async def test_a_bare_string_dependency_is_accepted(self, make_runtime):
        runtime = await make_runtime(
            [
                tool_turn(
                    call(
                        "task",
                        {
                            "tasks": [
                                {"prompt": "first", "label": "a"},
                                {"prompt": "second", "label": "b", "depends_on": "a"},
                            ]
                        },
                    ),
                    text="delegating",
                ),
                text_turn("first done"),
                text_turn("second done"),
                text_turn("wrapped up"),
            ],
        )
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "completed", state
        payload = json.loads(state["output"])
        assert [item["label"] for item in payload] == ["a", "b"]


# ------------------------------------------------------------------- ordering


@pytest.mark.asyncio
class TestDependencyOrder:
    async def test_a_dependent_shard_starts_after_its_prerequisite(self, make_runtime):
        """The child's own transcript is the evidence: `b` must not begin first."""

        runtime = await make_runtime(
            [
                tool_turn(
                    call(
                        "task",
                        {
                            "tasks": [
                                {"prompt": "layout", "label": "design"},
                                {"prompt": "module", "label": "write", "depends_on": ["design"]},
                            ]
                        },
                    ),
                    text="delegating",
                ),
                text_turn("layout is pkg/a.py + pkg/b.py"),
                text_turn("wrote the module"),
                text_turn("wrapped up"),
            ],
        )
        parent = await runtime.create_session("root")
        await runtime.prompt(parent.id, "go")
        await wait_idle(runtime, parent.id)

        state = await task_part(runtime, parent.id)
        assert state["status"] == "completed", state
        children = {row["label"]: row for row in await children_of(runtime, parent.id)}
        assert set(children) == {"design", "write"}
        # `write` could only run after `design` finished, so its session was
        # created second and its start is not earlier than design's finish.
        assert children["design"]["created_at"] <= children["write"]["created_at"]

    async def test_a_failed_prerequisite_skips_dependents_without_hanging(self):
        """The skip must be *produced*, not waited for.

        Driven at the orchestrator level with a stubbed ``run_one``: the point is
        that a dependent is settled by its prerequisite's failure, so no coroutine
        is left parked on an Event. Scripting a real failing child turn would test
        the provider instead.
        """

        orchestrator = _stub_orchestrator()
        started: list[str] = []

        async def run_one(parent_id, spec):
            started.append(spec.label)
            if spec.label == "design":
                return SubagentSummary(
                    ok=False, label="design", reason="turn failed", partial=False
                )
            return SubagentSummary(ok=True, label=spec.label, conclusion="done")

        orchestrator.run_one = run_one  # type: ignore[method-assign]

        summaries = await asyncio.wait_for(
            orchestrator.run_many(
                "root",
                [
                    SubagentSpec(prompt="layout", label="design"),
                    SubagentSpec(prompt="module", label="write", depends_on=("design",)),
                ],
            ),
            timeout=5,
        )

        assert started == ["design"], "the skipped shard must never have started a turn"
        by_label = {summary.label: summary for summary in summaries}
        assert by_label["design"].ok is False
        assert by_label["write"].ok is False
        assert "design" in by_label["write"].reason
        # Request order, even though only one shard ran.
        assert [summary.label for summary in summaries] == ["design", "write"]


def _stub_orchestrator() -> SubagentOrchestrator:
    """An orchestrator whose dependencies do nothing; ``run_one`` is replaced."""

    async def _noop(*args, **kwargs):  # pragma: no cover - replaced in tests
        return None

    async def depth_of(_parent_id: str) -> int:
        return 0

    return SubagentOrchestrator(
        create_child=_noop,
        start_child=_noop,
        abort_child=_noop,
        force_cancel=_noop,
        child_summary=_noop,
        depth_of=depth_of,
    )
