"""Tests for the subagent fan-in contract, budgets and cancel cascade.

Covers the three ADRs this module implements (ADR-0014 / 0020 / 0021) at the
points where a plausible implementation goes wrong:

* the fan-in summary must stay ≤ 500 tokens **even when the child writes a
  novel** — a child must not be able to blow the parent's context, and
  ``files_touched`` must survive the cut because it is the merge conflict signal;
* ``depends_on`` cycles are rejected at enqueue time, not deadlocked at runtime;
* a cancelled parent takes the child down before propagating — and when the
  child refuses to confirm, the forced-terminal fallback still runs and the
  parent's cancellation still completes (no orphan, no swallowed
  ``CancelledError``).
"""

from __future__ import annotations

import asyncio
import logging

import pytest
from nini_core.subagent import (
    FAN_IN_MAX_TOKENS,
    SUBAGENT_MAX_DEPTH,
    SUBAGENT_MAX_PARALLEL_PER_PARENT,
    SUBAGENT_TURN_BUDGET_SECONDS,
    SUBAGENT_TURN_BUDGET_TOKENS,
    DependencyCycle,
    SubagentSummary,
    check_acyclic,
    depth_exceeded,
    run_attached,
)
from nini_core.tokens import tokens_est_hi


class TestBudgets:
    def test_the_caps_match_adr_0014(self) -> None:
        # ADR-0014 §2 — these numbers are the whole point of that ADR; a silent
        # drift re-opens the "3 × 150k > 400k" contradiction it was written to fix.
        assert SUBAGENT_TURN_BUDGET_TOKENS == 60_000
        assert SUBAGENT_TURN_BUDGET_SECONDS == 900.0
        assert SUBAGENT_MAX_PARALLEL_PER_PARENT == 3
        assert SUBAGENT_MAX_DEPTH == 2

    def test_one_wave_stays_under_half_the_parent_turn(self) -> None:
        # ADR-0014 §2: 3 × 60k = 180k = 45% of the 400k parent budget.
        wave = SUBAGENT_MAX_PARALLEL_PER_PARENT * SUBAGENT_TURN_BUDGET_TOKENS
        assert wave == 180_000
        assert wave < 400_000 * 0.5

    def test_depth_allows_one_grandchild_then_stops(self) -> None:
        # The child of a root is depth 1. MAX_DEPTH=2 must still permit a
        # grandchild (depth 2) and refuse depth 3 — off-by-one here silently
        # either kills legitimate nesting or allows unbounded recursion.
        assert depth_exceeded(1) is False
        assert depth_exceeded(2) is False
        assert depth_exceeded(3) is True


class TestFanInSummary:
    def test_ok_summary_carries_the_four_contract_fields(self) -> None:
        summary = SubagentSummary(
            ok=True,
            label="explore-api",
            conclusion="the endpoint lives in server.py",
            files_touched=["src/api.py"],
            open_questions=["is v2 needed?"],
        )
        payload = summary.to_dict()
        assert payload == {
            "ok": True,
            "label": "explore-api",
            "conclusion": "the endpoint lives in server.py",
            "files_touched": ["src/api.py"],
            "open_questions": ["is v2 needed?"],
        }

    def test_failed_summary_keeps_reason_and_drops_the_ok_only_fields(self) -> None:
        # ADR-0014 §4: the parent needs `reason` to choose between re-dispatch
        # and degrading to serial; `conclusion` is meaningless without ok.
        summary = SubagentSummary(ok=False, label="explore-api", reason="provider 429")
        payload = summary.to_dict()
        assert payload == {"ok": False, "label": "explore-api", "reason": "provider 429"}
        assert "conclusion" not in payload

    def test_partial_flag_only_shows_on_failure(self) -> None:
        failed = SubagentSummary(ok=False, label="x", reason="timeout", partial=True)
        assert failed.to_dict()["partial"] is True

    def test_a_novel_length_conclusion_is_cut_to_the_cap(self) -> None:
        # The core ADR-0014 §4 promise: fan-in cost is children × 500, NOT
        # children × transcript length. A child that dumps its whole transcript
        # must not be able to push the parent over budget.
        summary = SubagentSummary(ok=True, label="grep-everything", conclusion="x" * 200_000)
        assert summary.tokens() > FAN_IN_MAX_TOKENS
        summary.fit()
        assert summary.tokens() <= FAN_IN_MAX_TOKENS
        assert summary.truncated is True

    def test_files_touched_survives_the_cut(self) -> None:
        # ADR-0014 §4: `files_touched` is the write-conflict signal at merge
        # time. Dropping it to save tokens would silently permit concurrent
        # writes to the same file.
        summary = SubagentSummary(
            ok=True,
            label="big",
            conclusion="y" * 200_000,
            files_touched=["a.py", "b.py"],
            open_questions=["q1", "q2"],
        )
        summary.fit()
        assert summary.to_dict()["files_touched"] == ["a.py", "b.py"]
        assert summary.tokens() <= FAN_IN_MAX_TOKENS

    def test_open_questions_are_sacrificed_before_the_conclusion(self) -> None:
        summary = SubagentSummary(
            ok=True,
            label="q",
            conclusion="short conclusion",
            open_questions=["a " * 5_000],
        )
        summary.fit()
        assert summary.open_questions == []
        assert summary.conclusion == "short conclusion"

    def test_a_short_summary_is_not_touched(self) -> None:
        summary = SubagentSummary(ok=True, label="tiny", conclusion="done")
        before = summary.render()
        summary.fit()
        assert summary.render() == before
        assert summary.truncated is False

    def test_fit_is_idempotent(self) -> None:
        summary = SubagentSummary(ok=True, label="z", conclusion="w" * 50_000)
        summary.fit()
        once = summary.render()
        summary.fit()
        assert summary.render() == once

    def test_the_estimator_counts_cjk_as_a_full_token(self) -> None:
        # Guards the reason this repo has a token estimator at all: 500 CJK
        # characters is ~500 tokens, not ~143 like ASCII at 1/3.5.
        cjk = "这" * 400
        assert tokens_est_hi(cjk) > tokens_est_hi("a" * 400)


class TestDependencyCycles:
    def test_a_dag_passes(self) -> None:
        check_acyclic({"a": [], "b": ["a"], "c": ["a", "b"]})

    def test_a_two_node_cycle_is_rejected(self) -> None:
        with pytest.raises(DependencyCycle) as exc:
            check_acyclic({"a": ["b"], "b": ["a"]})
        assert "a" in exc.value.cycle and "b" in exc.value.cycle

    def test_a_self_cycle_is_rejected(self) -> None:
        with pytest.raises(DependencyCycle):
            check_acyclic({"a": ["a"]})

    def test_a_diamond_is_not_a_cycle(self) -> None:
        check_acyclic({"a": [], "b": ["a"], "c": ["a"], "d": ["b", "c"]})

    def test_a_long_chain_does_not_blow_the_recursion_limit(self) -> None:
        # The check runs on user/model supplied graphs; a 5k-deep chain must not
        # raise RecursionError instead of a clean pass.
        chain = {f"n{i}": [f"n{i - 1}"] for i in range(1, 5_000)}
        chain["n0"] = []
        check_acyclic(chain)


class TestCancelCascade:
    @staticmethod
    def _summary_task() -> asyncio.Task[str]:
        async def child() -> str:
            await asyncio.sleep(30)
            return "never"

        return asyncio.ensure_future(child())

    def test_the_child_result_flows_back_untouched(self) -> None:
        async def run() -> str:
            async def child() -> str:
                return "the answer"

            async def abort_child(_: str) -> bool:
                raise AssertionError("abort must not run on a clean finish")

            async def force_cancel(_: str) -> None:
                raise AssertionError("force_cancel must not run on a clean finish")

            return await run_attached(
                child(), child_id="c1", abort_child=abort_child, force_cancel=force_cancel
            )

        assert asyncio.run(run()) == "the answer"

    def test_a_child_exception_propagates_and_does_not_abort(self) -> None:
        # ADR-0014 §5 failure isolation: this helper only handles *parent*
        # cancellation. A child's own error is the caller's to classify.
        called: list[str] = []

        async def run() -> None:
            async def child() -> None:
                raise RuntimeError("boom")

            async def abort_child(cid: str) -> bool:
                called.append(cid)
                return True

            async def force_cancel(_: str) -> None:
                called.append("forced")

            await run_attached(
                child(), child_id="c1", abort_child=abort_child, force_cancel=force_cancel
            )

        with pytest.raises(RuntimeError, match="boom"):
            asyncio.run(run())
        assert called == []

    def test_parent_cancel_aborts_the_child_then_re_raises(self) -> None:
        # ADR-0021: parent dies ⇒ child dies. The child must be told *before*
        # the parent's cancellation completes, or it becomes an orphan.
        aborted: list[str] = []
        forced: list[str] = []

        async def run() -> None:
            async def abort_child(cid: str) -> bool:
                aborted.append(cid)
                return True

            async def force_cancel(cid: str) -> None:
                forced.append(cid)

            async def parent() -> None:
                await run_attached(
                    self._summary_task(),
                    child_id="c1",
                    abort_child=abort_child,
                    force_cancel=force_cancel,
                )

            task = asyncio.create_task(parent())
            await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

        asyncio.run(run())
        assert aborted == ["c1"]
        assert forced == []

    def test_an_unconfirming_child_is_force_cancelled_and_logged(
        self, caplog: pytest.LogCaptureFixture
    ) -> None:
        # ADR-0021 §4: the 10s window exists so a wedged child cannot hold the
        # parent hostage. Falling through this path must still cancel the parent.
        forced: list[str] = []

        async def run() -> None:
            async def abort_child(_: str) -> bool:
                await asyncio.sleep(30)  # never confirms
                return False

            async def force_cancel(cid: str) -> None:
                forced.append(cid)

            async def parent() -> None:
                await run_attached(
                    self._summary_task(),
                    child_id="c1",
                    abort_child=abort_child,
                    force_cancel=force_cancel,
                    timeout=0.01,
                )

            task = asyncio.create_task(parent())
            await asyncio.sleep(0.01)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task

        with caplog.at_level(logging.WARNING, logger="nini_core.subagent"):
            asyncio.run(run())
        assert forced == ["c1"]
        assert "subagent_abort_orphan_forced" in caplog.text


class TestAccounting:
    """ADR-0014 §3: a child's spend is reported on the parent, never absorbed."""

    def _orchestrator(self, spend: dict[str, int], *, boom: bool = False):
        from nini_core.subagent import SubagentOrchestrator, SubagentSpec

        async def create_child(parent_id: str, label: str) -> str:
            return label

        async def start_child(child_id: str, prompt: str) -> asyncio.Task[None]:
            if boom:
                # The failure path that matters for accounting: the child ran,
                # spent tokens, then the turn died.
                raise RuntimeError("child blew up")

            async def run() -> None:
                await asyncio.sleep(0)

            return asyncio.ensure_future(run())

        async def abort_child(child_id: str) -> bool:
            return True

        async def force_cancel(child_id: str) -> None:
            return None

        async def child_summary(child_id: str) -> SubagentSummary:
            return SubagentSummary(ok=True, label=child_id, conclusion="done")

        async def depth_of(session_id: str) -> int:
            return 0

        async def child_usage(child_id: str) -> int:
            return spend.get(child_id, 0)

        orch = SubagentOrchestrator(
            create_child=create_child,
            start_child=start_child,
            abort_child=abort_child,
            force_cancel=force_cancel,
            child_summary=child_summary,
            depth_of=depth_of,
            child_usage=child_usage,
        )
        return orch, SubagentSpec

    def test_a_child_s_tokens_are_charged_to_its_parent(self) -> None:
        # The point of the field: 3 children spending 60k each was 45% of the
        # parent's 400k turn, and before this the parent's report said nothing.
        orch, Spec = self._orchestrator({"a": 1200, "b": 800})

        async def run() -> tuple[int, int]:
            await orch.run_many(
                "parent", [Spec(label="a", prompt="x"), Spec(label="b", prompt="y")]
            )
            return orch.drain_usage("parent")

        tokens, wall_ms = asyncio.run(run())
        assert tokens == 2000
        assert wall_ms >= 0

    def test_draining_is_turn_scoped_not_cumulative(self) -> None:
        orch, Spec = self._orchestrator({"a": 500})

        async def run() -> None:
            await orch.run_one("parent", Spec(label="a", prompt="x"))

        asyncio.run(run())
        assert orch.drain_usage("parent")[0] == 500
        # A second turn must not inherit the first turn's bill.
        assert orch.drain_usage("parent") == (0, 0)

    def test_a_failed_child_still_charges_its_spend(self) -> None:
        # A child that blew up after 30k tokens still cost those tokens; hiding
        # them would make delegation look cheaper than it is.
        orch, Spec = self._orchestrator({"a": 900}, boom=True)

        async def run() -> None:
            summary = await orch.run_one("parent", Spec(label="a", prompt="x"))
            assert summary.ok is False

        asyncio.run(run())
        assert orch.drain_usage("parent")[0] == 900

    def test_without_a_child_usage_reader_accounting_stays_zero(self) -> None:
        # A bare Agent / MemoryRuntime may wire the orchestrator without a store.
        # The wall time is still real; only the token half degrades to 0.
        orch, Spec = self._orchestrator({"a": 900})
        orch.child_usage = None

        async def run() -> tuple[int, int]:
            await orch.run_one("parent", Spec(label="a", prompt="x"))
            return orch.drain_usage("parent")

        tokens, wall_ms = asyncio.run(run())
        assert tokens == 0
        assert wall_ms >= 0
