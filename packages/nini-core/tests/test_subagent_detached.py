"""ADR-0024 tests: detached delegation and turn-end convergence.

The point of detaching is that a parent can *keep working* while a child runs,
and the point of converging is that the parent still cannot end its turn while
owing results. These tests pin the three things that go wrong in a naive
implementation:

* a detached turn ends before its children are collected — the results are
  silently lost and the parent answers as if it never delegated;
* a child outlives the turn that spawned it — an orphan nobody will ever read;
* convergence becomes an unbounded loop — the parent keeps paying for its tail.
"""

from __future__ import annotations

import asyncio

import pytest
from core_helpers import event_data, event_session, event_type, wait_until
from nini_core import EchoProvider, SqliteRuntime, call, text_turn, tool_turn
from nini_core.subagent import (
    DETACHED_CONVERGE_FALLBACK_SECONDS,
    MAX_DETACHED_CONTINUES,
    SubagentHandle,
    SubagentSpec,
    SubagentSummary,
    render_detached_directive,
)

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "task"}


class TestDetachedPolicy:
    def test_the_extra_round_is_bounded(self) -> None:
        # One round is enough to fold fresh summaries into an answer. A larger
        # cap turns convergence into "the turn never ends" with extra steps.
        assert MAX_DETACHED_CONTINUES == 1

    def test_the_fallback_wait_is_shorter_than_a_child_budget(self) -> None:
        # A turn with no budget of its own still must not wait forever, and the
        # fallback must not be so long that it dwarfs a child's own 900s cap.
        assert 0 < DETACHED_CONVERGE_FALLBACK_SECONDS <= 900.0

    def test_detach_defaults_to_attached(self) -> None:
        # Attached is the safe default: it is the behaviour every existing plan
        # already relies on, so opting in must be explicit.
        assert SubagentSpec(prompt="anything").detach is False

    def test_a_handle_is_not_a_summary(self) -> None:
        # The whole ADR rests on this: a detached call must not look like it has
        # an answer. A handle names a session and nothing else.
        handle = SubagentHandle(label="explore", session_id="ses_1", parent_id="ses_0")
        payload = handle.to_dict()
        assert payload == {
            "label": "explore",
            "session_id": "ses_1",
            "detached": True,
            "state": "running",
        }
        assert "conclusion" not in payload


class TestDetachedDirective:
    def test_it_names_every_child_and_its_outcome(self) -> None:
        text = render_detached_directive(
            [
                SubagentSummary(ok=True, label="explore", conclusion="found it in a.py"),
                SubagentSummary(ok=False, label="audit", reason="child crashed"),
            ]
        )
        assert "explore" in text and "found it in a.py" in text
        assert "audit" in text and "child crashed" in text

    def test_it_forbids_re_delegation(self) -> None:
        # The whole saving comes from the parent *using* the results. A directive
        # that only lists them invites "thanks, now let me spawn that again".
        text = render_detached_directive([SubagentSummary(ok=True, label="a", conclusion="x")])
        assert "not" in text.lower() and "delegate" in text.lower()

    def test_it_is_a_system_notice_not_a_user_message(self) -> None:
        # Contract §34: folding results in as a user turn would both corrupt the
        # transcript and cost an extra user message on every detached turn.
        text = render_detached_directive([SubagentSummary(ok=True, label="a", conclusion="x")])
        assert "engine notice" in text
        assert "not a new user message" in text


class TestConverge:
    """The orchestrator side: spawn detached, then converge on the turn's end."""

    def _orchestrator(self, *, child_sleeps: float = 0.0):
        from nini_core.subagent import SubagentOrchestrator

        created: list[str] = []
        stopped: list[str] = []

        async def create_child(parent_id: str, label: str) -> str:
            created.append(label)
            return label

        async def start_child(child_id: str, prompt: str) -> asyncio.Task[None]:
            async def run() -> None:
                await asyncio.sleep(child_sleeps)

            return asyncio.ensure_future(run())

        async def abort_child(child_id: str) -> bool:
            stopped.append(child_id)
            return True

        async def force_cancel(child_id: str) -> None:
            return None

        async def child_summary(child_id: str) -> SubagentSummary:
            return SubagentSummary(ok=True, label=child_id, conclusion=f"{child_id} done")

        async def depth_of(session_id: str) -> int:
            return 0

        async def child_usage(child_id: str) -> int:
            return 100

        orch = SubagentOrchestrator(
            create_child=create_child,
            start_child=start_child,
            abort_child=abort_child,
            force_cancel=force_cancel,
            child_summary=child_summary,
            depth_of=depth_of,
            child_usage=child_usage,
            abort_timeout=1.0,
        )
        return orch, created, stopped

    def test_a_detached_spawn_returns_a_handle_not_a_summary(self) -> None:
        orch, created, _ = self._orchestrator()

        async def run() -> SubagentHandle:
            handle = await orch.run_detached("parent", SubagentSpec(prompt="x", label="a"))
            # The child row exists immediately, but nothing has been collected:
            # a handle must never carry a conclusion the child has not produced.
            assert not isinstance(handle, SubagentSummary)
            assert handle.session_id == "a"
            return handle

        asyncio.run(run())
        assert created == ["a"]

    def test_converge_collects_the_summaries(self) -> None:
        orch, _, _ = self._orchestrator()

        async def run() -> list[SubagentSummary]:
            await orch.run_detached("parent", SubagentSpec(prompt="x", label="a"))
            assert orch.has_detached("parent") is True
            return await orch.converge("parent", timeout=5.0)

        summaries = asyncio.run(run())
        assert [s.label for s in summaries] == ["a"]
        assert summaries[0].ok is True
        assert summaries[0].conclusion == "a done"

    def test_converging_twice_yields_nothing_the_second_time(self) -> None:
        # `converge` pops the queue, so a second call cannot double-charge the
        # parent or replay a summary into the transcript.
        orch, _, _ = self._orchestrator()

        async def run() -> tuple[list[SubagentSummary], list[SubagentSummary]]:
            await orch.run_detached("parent", SubagentSpec(prompt="x", label="a"))
            first = await orch.converge("parent", timeout=5.0)
            second = await orch.converge("parent", timeout=5.0)
            return first, second

        first, second = asyncio.run(run())
        assert len(first) == 1
        assert second == []

    def test_a_slow_child_is_stopped_rather_than_left_running(self) -> None:
        # ADR-0021 §3 applied to detached children: when the turn's deadline
        # arrives, the child comes down. `partial=True` says its work was real
        # but incomplete, so the parent does not read "failed" as "did nothing".
        orch, _, stopped = self._orchestrator(child_sleeps=30.0)

        async def run() -> list[SubagentSummary]:
            await orch.run_detached("parent", SubagentSpec(prompt="x", label="slow"))
            return await orch.converge("parent", timeout=0.05)

        summaries = asyncio.run(run())
        assert len(summaries) == 1
        assert summaries[0].ok is False
        assert summaries[0].partial is True
        assert "stopped" in summaries[0].reason
        assert stopped == ["slow"]

    def test_cancel_detached_takes_children_down_without_collecting(self) -> None:
        # The abort/failure path: results are worthless, but the children must
        # still be gone before the session goes idle.
        orch, _, stopped = self._orchestrator(child_sleeps=30.0)

        async def run() -> None:
            await orch.run_detached("parent", SubagentSpec(prompt="x", label="a"))
            await orch.cancel_detached("parent")
            assert orch.has_detached("parent") is False

        asyncio.run(run())
        assert stopped == ["a"]


class RoutingProvider(EchoProvider):
    """EchoProvider that routes turns by *who is asking*.

    One shared script is racy once a child runs concurrently with its parent:
    whichever session asks first pops the next turn. Routing on the subagent
    system prompt makes the script order irrelevant.
    """

    def __init__(self, parent_turns: list, child_turns: list) -> None:
        super().__init__()
        self._parent_turns = list(parent_turns)
        self._child_turns = list(child_turns)
        self.system_seen: list[str] = []
        self.parent_calls: list[list[dict]] = []
        self.child_calls: list[list[dict]] = []

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        system = str(messages[0].get("content")) if messages else ""
        self.system_seen.append(system)
        is_child = "You are a subagent" in system
        (self.child_calls if is_child else self.parent_calls).append(list(messages))
        queue = self._child_turns if is_child else self._parent_turns
        turn = queue.pop(0) if queue else text_turn("out of script")
        for event in turn:
            yield event


async def make_runtime(tmp_path, provider, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider,
        auto_allow=AUTO_ALL,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id, timeout=15.0):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


def of_type(events, kind, session_id: str | None = None):
    """Payloads of ``kind`` events, optionally only those of one session."""

    return [
        event_data(event)
        for event in events
        if event_type(event) == kind and (session_id is None or event_session(event) == session_id)
    ]


async def user_message_count(messages) -> int:
    return sum(1 for m in messages if m.get("role") == "user")


class TestEndToEnd:
    pytestmark = pytest.mark.asyncio

    """A detached `task` call against a real runtime, store and bus."""

    async def test_the_parent_gets_a_handle_and_the_result_reaches_it(self, tmp_path):
        provider = RoutingProvider(
            parent_turns=[
                tool_turn(
                    call("task", {"prompt": "find the loader", "label": "explore", "detach": True}),
                    text="delegating, meanwhile I will read config.py",
                ),
                text_turn("final answer: the loader is in config.py"),
            ],
            child_turns=[text_turn("the loader lives in nini_core/config.py")],
        )
        runtime = await make_runtime(tmp_path, provider)
        parent = await runtime.create_session("root")
        try:
            await runtime.prompt(parent.id, "where is the loader?")
            await wait_idle(runtime, parent.id)
            await wait_idle(runtime, parent.id)

            # The parent answered, but the turn was not over: it converged on the
            # child and spent its one extra round folding the result in.
            assert len(provider.parent_calls) == 3
            assert len(provider.child_calls) == 1
            final_call = provider.parent_calls[-1]
            blob = str(final_call)
            assert "nini_core/config.py" in blob, "the child's conclusion never reached the model"
            # Contract §34: results arrive as a system directive, so the parent's
            # transcript still has exactly one user message.
            assert await user_message_count(final_call) == 1
            assert "engine notice" in provider.system_seen[-1]
        finally:
            await runtime.stop()

    async def test_convergence_is_bounded_to_one_extra_round(self, tmp_path):
        # The extra round may itself delegate; that new child must NOT buy yet
        # another round. Otherwise "converge once" becomes an unbounded loop of
        # turns that never stop paying for their own tail.
        spawn = tool_turn(
            call("task", {"prompt": "again", "label": "loop", "detach": True}), text="delegate"
        )
        provider = RoutingProvider(
            parent_turns=[spawn, spawn, text_turn("answer"), text_turn("answer")],
            child_turns=[text_turn("child done"), text_turn("child done")],
        )
        runtime = await make_runtime(tmp_path, provider)
        parent = await runtime.create_session("root")
        try:
            await runtime.prompt(parent.id, "go")
            await wait_idle(runtime, parent.id)
            await wait_idle(runtime, parent.id)
            # Three ordinary rounds, then exactly one continuation.
            assert len(provider.parent_calls) == 1 + 2 + MAX_DETACHED_CONTINUES
        finally:
            await runtime.stop()

    async def test_an_aborted_turn_takes_its_detached_child_down(self, tmp_path):
        provider = RoutingProvider(
            parent_turns=[
                tool_turn(call("task", {"prompt": "slow", "label": "slow", "detach": True}))
            ],
            child_turns=[text_turn("never gets here")],
        )
        runtime = await make_runtime(tmp_path, provider)
        parent = await runtime.create_session("root")
        try:
            await runtime.prompt(parent.id, "go")
            await wait_idle(runtime, parent.id)
            await wait_idle(runtime, parent.id)
            await runtime.abort(parent.id)
            children, _ = await runtime.store.list_sessions_page(
                include_all=True, parent_id=parent.id
            )
            assert len(children) == 1
            # No orphan: the abort cascade reached the detached child too.
            assert children[0]["status"] in {"idle", "cancelled", "aborted", "error"}
        finally:
            await runtime.stop()

    async def test_the_detach_round_counts_as_exactly_one_step(self, tmp_path):
        """A round is one model call — including the detached convergence round.

        The loop top already increments `window_steps` for every round, and the
        detach branch incremented it again, so one convergence round ate two
        checkpoint intervals: the checkpoint fired a round early and
        `turn.finished` reported a continuation the turn never needed.
        """
        provider = RoutingProvider(
            parent_turns=[
                # R1: delegate, detached.
                tool_turn(call("task", {"prompt": "find it", "label": "explore", "detach": True})),
                # R2: ordinary round, no tool calls → converge and take R3.
                text_turn("meanwhile, waiting"),
                # R3: act on the result.
                tool_turn(call("write", {"path": "out.txt", "content": "answer"})),
                # R4: finish.
                text_turn("final answer"),
            ],
            child_turns=[text_turn("found it")],
        )
        # Four rounds is the interval. By R3 the window holds exactly 3 rounds,
        # so no checkpoint is due; the double count made it 4 and fired one.
        runtime = await make_runtime(tmp_path, provider, max_iterations=4, max_auto_continues=3)
        parent = await runtime.create_session("root")
        try:
            await runtime.prompt(parent.id, "go")
            await wait_idle(runtime, parent.id)
            await wait_idle(runtime, parent.id)

            events = await runtime.replay(0)
            finished = of_type(events, "turn.finished", parent.id)[-1]
            assert finished["reason"] == "completed"
            assert finished["steps"] == len(provider.parent_calls) == 4, (
                "every model call is exactly one step"
            )
            assert of_type(events, "turn.checkpoint", parent.id) == [], (
                "the double count fired a checkpoint one round early"
            )
            assert "checkpoints" not in finished
        finally:
            await runtime.stop()
