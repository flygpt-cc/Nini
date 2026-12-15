"""`/loop` phase 1: an acknowledged, audited, stoppable all-tools bypass.

The user's decision (2026-12-07) is explicit: while a loop runs, **every** tool
call of that session (and of its subagent tree) is auto-approved. The tests below
pin the three retained behaviours (acknowledgement, audit, stop) and the round
scheduler's budget/phase rules -- *not* a guard rail, because there is none.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re

import pytest
from core_helpers import event_data, event_seq, event_session, event_type, types, wait_until
from nini_core import EchoProvider, NiniError, SqliteRuntime, call, text_turn, tool_turn
from nini_core.loop import argv_digest, compute_phase, render_round_prompt

pytestmark = pytest.mark.asyncio

HEX16 = re.compile(r"^[0-9a-f]{16}$")


async def make_runtime(tmp_path, script, *, delay: float = 0.0, **kwargs):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=EchoProvider(script, delay=delay),
        # A bypass regression must fail fast, not stall for two minutes.
        permission_timeout=0.05,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def new_session(runtime) -> str:
    session = await runtime.create_session("loop")
    return session.id


async def wait_idle(runtime, session_id, timeout: float = 10.0) -> None:
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=timeout)


async def wait_event_count(runtime, kind: str, count: int, timeout: float = 10.0):
    """Poll replay until *kind* appeared at least *count* times."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        events = await runtime.replay(0)
        if sum(1 for item in events if event_type(item) == kind) >= count:
            return events
        await asyncio.sleep(0.01)
    raise AssertionError(f"{kind!r} never reached {count} events")


async def wait_round(runtime, session_id: str, expected: int, timeout: float = 10.0) -> dict:
    """Poll ``loop_status`` until the scheduler has opened round *expected*.

    ``turn.started`` for a round is published just before the status row is
    advanced, so asserting `round` right after that event is a race (it went red
    once on CI at 3 == 3 + 1). Waiting for the value is what the caller means.
    """
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        status = await runtime.loop_status(session_id)
        if status["round"] == expected:
            return status
        await asyncio.sleep(0.01)
    raise AssertionError(f"round never reached {expected}")


def events_of(events, kind: str):
    return [item for item in events if event_type(item) == kind]


def turn_started_timeline(events) -> str:
    """Every ``turn.started`` with the loop round it belongs to, one per line.

    A failed "a restart never resumes" check means a turn started that should
    not exist, so the round / timestamp is the first thing to read next time.
    """
    round_of: dict[str | None, object] = {}
    lines: list[str] = []
    for item in events:
        kind = event_type(item)
        session = event_session(item)
        if kind == "loop.round":
            round_of[session] = event_data(item).get("round")
        elif kind == "turn.started":
            data = event_data(item)
            lines.append(
                f"  seq={event_seq(item)} session={session} round={round_of.get(session, '?')} "
                f"ts={item.ts} message={data.get('message_id')} "
                f"started_at={data.get('started_at')}"
            )
    return "\n".join(lines) if lines else "  (no turn.started at all)"


# 1 ------------------------------------------------------------------------
async def test_start_without_acknowledgement_raises_and_enables_no_bypass(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("ok")])
    try:
        session_id = await new_session(runtime)
        with pytest.raises(NiniError) as exc:
            await runtime.start_loop(session_id, "ship it", acknowledged=False)
        assert exc.value.code == "loop_not_acknowledged"
        # Nothing was created: no bypass, no state, no event.
        assert runtime.permissions.bypass_sessions == set()
        assert runtime.permissions.needs_approval("bash", session_id) is True
        assert await runtime.loop_status(session_id) is None
        assert "loop.started" not in types(await runtime.replay(0))
    finally:
        await runtime.stop()


# 2 ------------------------------------------------------------------------
async def test_acknowledged_start_auto_approves_bash_without_any_dialog(tmp_path):
    runtime = await make_runtime(
        tmp_path,
        [tool_turn(call("bash", {"command": "echo hi"})), text_turn("round done")],
    )
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id, "echo hi", budgets={"max_rounds": 1}, acknowledged=True
        )
        assert runtime.permissions.in_bypass(session_id) is True
        # The turn genuinely ran: the shell tool completed and no dialog opened.
        events = await wait_event_count(runtime, "loop.finished", 1)
        kinds = types(events)
        assert "permission.requested" not in kinds
        assert "permission.resolved" not in kinds
        results = [
            item
            for item in events_of(events, "tool.result")
            if event_data(item).get("status") == "completed"
        ]
        assert results, "bash never completed"
        assert event_data(results[0])["status"] == "completed"
        # A bypass is not a grant: nothing landed in the once/turn/session tables.
        assert runtime.permissions.session_scopes(session_id) == set()
        assert runtime.permissions.match_scope(session_id, "bash") is None
    finally:
        await runtime.stop()


# 3 ------------------------------------------------------------------------
async def test_auto_approved_call_publishes_a_16_hex_argv_digest(tmp_path):
    argv = {"command": "echo hi"}
    runtime = await make_runtime(tmp_path, [tool_turn(call("bash", argv)), text_turn("done")])
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id, "audit me", budgets={"max_rounds": 1}, acknowledged=True
        )
        events = await wait_event_count(runtime, "loop.finished", 1)
        audited = events_of(events, "loop.auto_approved")
        assert len(audited) == 1
        data = event_data(audited[0])
        assert data["tool"] == "bash"
        assert str(data["message_id"]).startswith("msg_")
        assert data["at"]
        expected = hashlib.sha256(
            json.dumps(argv, ensure_ascii=False, sort_keys=True).encode("utf-8")
        ).hexdigest()[:16]
        assert data["argv_digest"] == expected == argv_digest(argv)
        assert HEX16.match(data["argv_digest"])
    finally:
        await runtime.stop()


# 4 ------------------------------------------------------------------------
async def test_stop_clears_the_bypass_and_bash_needs_approval_again(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("a slow answer", chunk_size=1)], delay=0.02)
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id, "stop me", budgets={"max_rounds": 10}, acknowledged=True
        )
        assert runtime.permissions.in_bypass(session_id) is True
        await runtime.stop_loop(session_id)
        assert runtime.permissions.in_bypass(session_id) is False
        assert runtime.permissions.needs_approval("bash", session_id) is True
        # A plain request now opens a dialog (and times out: nobody is attached).
        outcome = await runtime.permissions.request(
            session=session_id, tool="bash", title="bash", author={"kind": "host"}
        )
        assert outcome.allowed is False and outcome.reason == "timeout"
        assert "permission.requested" in types(await runtime.replay(0))
        status = await runtime.loop_status(session_id)
        assert status is not None and status["status"] == "stopped"
    finally:
        await runtime.stop()


# 5 ------------------------------------------------------------------------
async def test_on_turn_finished_opens_the_next_round_within_budget(tmp_path):
    runtime = await make_runtime(
        tmp_path, [text_turn("round one"), text_turn("round two"), text_turn("round three")]
    )
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id, "keep going", budgets={"max_rounds": 5}, acknowledged=True
        )
        events = await wait_event_count(runtime, "turn.started", 2)
        assert len(events_of(events, "loop.round")) >= 2
        rounds = [event_data(item)["round"] for item in events_of(events, "loop.round")]
        assert rounds[:2] == [1, 2]
    finally:
        await runtime.stop()


# 6 ------------------------------------------------------------------------
async def test_round_budget_finishes_with_budget_rounds_and_no_extra_turn(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("only round"), text_turn("unused")])
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id, "one round", budgets={"max_rounds": 1}, acknowledged=True
        )
        events = await wait_event_count(runtime, "loop.finished", 1)
        finished = event_data(events_of(events, "loop.finished")[0])
        assert finished["reason"] == "budget_rounds"
        assert len(events_of(events, "turn.started")) == 1
        status = await runtime.loop_status(session_id)
        assert status["status"] == "done"
    finally:
        await runtime.stop()


# 7 ------------------------------------------------------------------------
async def test_consecutive_rounds_without_a_successful_tool_finish_no_progress(tmp_path):
    runtime = await make_runtime(
        tmp_path, [text_turn("nothing happened"), text_turn("still nothing")]
    )
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id,
            "no tools",
            budgets={"max_rounds": 10, "no_progress_rounds": 2},
            acknowledged=True,
        )
        events = await wait_event_count(runtime, "loop.finished", 1)
        finished = event_data(events_of(events, "loop.finished")[0])
        assert finished["reason"] == "no_progress"
        assert len(events_of(events, "turn.started")) == 2
    finally:
        await runtime.stop()


# 8 ------------------------------------------------------------------------
async def test_phase_is_explore_for_two_rounds_then_converge_with_a_forced_ceiling(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("a"), text_turn("b"), text_turn("c")])
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(session_id, "phases", budgets={"max_rounds": 3}, acknowledged=True)
        events = await wait_event_count(runtime, "loop.finished", 1)
        phases = [event_data(item)["phase"] for item in events_of(events, "loop.round")]
        assert phases == ["explore", "explore", "converge"]
    finally:
        await runtime.stop()
    # `round >= 12` converges even when a budget asks for a longer exploration.
    forced = {"explore_rounds": 50, "force_converge_round": 12}
    assert compute_phase(1, forced) == "explore"
    assert compute_phase(11, forced) == "explore"
    assert compute_phase(12, forced) == "converge"


# 9 ------------------------------------------------------------------------
class _HoldSecondTurnProvider:
    """Round 1 answers at once; round 2 announces itself and then never ends.

    Holding the *second* turn open is what makes the restart snapshot
    deterministic. While a turn is in flight ``on_turn_finished`` cannot fire,
    so the controller cannot open a third round. With a plain scripted
    ``EchoProvider`` round 2 ends in a few ticks, the scheduler opens round 3
    (budget ``max_rounds=5``, ``no_progress_rounds=3``) and that extra
    ``turn.started`` raced the shutdown on a slow CI box -- ``3 != 2``.
    A process that dies mid-round is also the realistic restart case.
    """

    name = "hold-second-turn"

    def __init__(self) -> None:
        self.calls = 0
        self.second_running = asyncio.Event()
        self.release = asyncio.Event()  # never set: the turn is still live at shutdown

    async def stream(self, messages, tools=None, *, model=None):  # noqa: ANN001
        self.calls += 1
        if self.calls == 2:
            self.second_running.set()
            await self.release.wait()
        for event in text_turn("one" if self.calls == 1 else "two"):
            yield event


async def test_a_restarted_process_reads_the_loop_back_as_paused_and_never_resumes(tmp_path):
    db_path = tmp_path / "nini.db"
    workspace = tmp_path / "ws"
    provider = _HoldSecondTurnProvider()
    first = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=provider,
        permission_timeout=0.05,
    )
    await first.start()
    try:
        session = await first.create_session("restart")
        await first.start_loop(
            session.id, "survive a restart", budgets={"max_rounds": 5}, acknowledged=True
        )
        await wait_event_count(first, "turn.started", 2)
        # Determinism, not a sleep: round 2 is parked inside the provider, so the
        # engine's own signals say "a turn is live" -> `on_turn_finished` has
        # nothing to react to -> no third `turn.started` can appear between this
        # snapshot and the shutdown below. (`turn.started` alone is *not* a
        # quiescent point: it is published the moment a round opens.)
        await provider.second_running.wait()
        await wait_until(lambda: first.agent.is_running(session.id), timeout=10)
        running = await first.loop_status(session.id)
        assert running["status"] == "running" and running["round"] == 2
        turns_before = len(events_of(await first.replay(0), "turn.started"))
        assert turns_before == 2
    finally:
        await first.stop()

    second = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("three")]),
        permission_timeout=0.05,
    )
    await second.start()
    try:
        status = await second.loop_status(session.id)
        assert status is not None
        assert status["status"] == "paused"
        assert status["goal"] == "survive a restart"
        assert status["round"] >= 2
        # A restart never resurrects the bypass and never schedules a round.
        assert second.permissions.bypass_sessions == set()
        assert second.agent.is_running(session.id) is False
        # "No new turn" is a negative, so give a resurrection a bounded window to
        # show up before counting (an observation window, not a synchronisation
        # point: nothing is awaited on above).
        await asyncio.sleep(0.1)
        events = await second.replay(0)
        assert second.agent.is_running(session.id) is False
        turns_after = len(events_of(events, "turn.started"))
        assert turns_after == turns_before, (
            f"a restart must not resume the loop ({turns_before} -> {turns_after}):\n"
            + turn_started_timeline(events)
        )
    finally:
        await second.stop()


# 10 -----------------------------------------------------------------------
async def test_finished_reports_round_phase_elapsed_and_started_comes_first(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("done")])
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id,
            "ship the thing",
            budgets={"max_rounds": 1, "max_wall_s": 3600},
            acknowledged=True,
        )
        events = await wait_event_count(runtime, "loop.finished", 1)
        started = events_of(events, "loop.started")[0]
        first_turn = events_of(events, "turn.started")[0]
        assert event_seq(started) < event_seq(first_turn)
        started_data = event_data(started)
        assert started_data["goal"] == "ship the thing"
        assert started_data["phase"] == "explore"
        assert started_data["budgets"]["max_rounds"] == 1
        finished = event_data(events_of(events, "loop.finished")[0])
        assert finished == {
            "reason": "budget_rounds",
            "round": 1,
            "phase": "explore",
            "elapsed_ms": finished["elapsed_ms"],
        }
        assert isinstance(finished["elapsed_ms"], int) and finished["elapsed_ms"] >= 0
        # The round prompt is engine-rendered from the state, never the model.
        prompt = render_round_prompt(
            {"goal": "ship the thing", "phase": "explore", "round": 1, "budgets": {"max_rounds": 1}}
        )
        assert "ship the thing" in prompt and "Do not restate the goal" in prompt
    finally:
        await runtime.stop()


# 11 -----------------------------------------------------------------------
async def test_resume_restarts_a_paused_run_and_restores_the_bypass(tmp_path):
    db_path = tmp_path / "nini.db"
    workspace = tmp_path / "ws"
    first = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("one"), text_turn("two")]),
        permission_timeout=0.05,
    )
    await first.start()
    try:
        session = await first.create_session("resume")
        await first.start_loop(
            session.id, "resume me", budgets={"max_rounds": 5}, acknowledged=True
        )
        await wait_event_count(first, "turn.started", 2)
        paused_round = (await first.loop_status(session.id))["round"]
    finally:
        await first.stop()

    second = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("three"), text_turn("four")]),
        permission_timeout=0.05,
    )
    await second.start()
    try:
        assert (await second.loop_status(session.id))["status"] == "paused"
        await second.resume_loop(session.id)
        assert second.permissions.in_bypass(session.id) is True
        events = await wait_event_count(second, "turn.started", 1)
        assert events_of(events, "loop.round")
        status = await wait_round(second, session.id, paused_round + 1)
        assert status["status"] == "running"
        await second.stop_loop(session.id)
        assert second.permissions.in_bypass(session.id) is False
    finally:
        await second.stop()


# 12 -----------------------------------------------------------------------
async def test_the_bypass_covers_a_registered_child_but_is_not_a_scope_grant():
    """A subagent is headless, yet under a loop it runs without a dialog."""
    from nini_core.permission import PermissionManager

    manager = PermissionManager()
    manager.register_child("ses_root", "ses_child")
    manager.mark_unattended("ses_child")
    manager.begin_bypass("ses_root")
    try:
        assert manager.in_bypass("ses_child") is True
        outcome = await manager.request(
            session="ses_child", tool="bash", title="bash", author={"kind": "host"}
        )
        assert outcome.allowed is True
        assert outcome.by == "policy" and outcome.scope == "loop"
        # Neither session nor turn rules were written by the bypass.
        assert manager.session_scopes("ses_child") == set()
        assert manager.match_scope("ses_child", "bash") is None
    finally:
        manager.end_bypass("ses_root")
    assert manager.in_bypass("ses_child") is False
    assert manager.needs_approval("bash", "ses_child") is True


# 13 -----------------------------------------------------------------------
async def test_the_wall_clock_budget_finishes_with_budget_wall(tmp_path):
    runtime = await make_runtime(tmp_path, [text_turn("tick")])
    try:
        session_id = await new_session(runtime)
        await runtime.start_loop(
            session_id,
            "out of time",
            budgets={"max_rounds": 10, "max_wall_s": 0},
            acknowledged=True,
        )
        events = await wait_event_count(runtime, "loop.finished", 1)
        finished = event_data(events_of(events, "loop.finished")[0])
        assert finished["reason"] == "budget_wall"
        assert len(events_of(events, "turn.started")) == 1
    finally:
        await runtime.stop()


# 14 -----------------------------------------------------------------------
async def test_a_finished_loop_stays_done_after_a_restart(tmp_path):
    db_path = tmp_path / "nini.db"
    workspace = tmp_path / "ws"
    first = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("one")]),
        permission_timeout=0.05,
    )
    await first.start()
    try:
        session = await first.create_session("finished")
        await first.start_loop(
            session.id, "finish then restart", budgets={"max_rounds": 1}, acknowledged=True
        )
        await wait_event_count(first, "loop.finished", 1)
    finally:
        await first.stop()

    second = SqliteRuntime(
        db_path,
        workspace=workspace,
        provider=EchoProvider([text_turn("unused")]),
        permission_timeout=0.05,
    )
    await second.start()
    try:
        status = await second.loop_status(session.id)
        # Only `running` degrades to `paused`; a finished run must not look
        # resumable after the daemon restarted.
        assert status["status"] == "done"
        assert status["last_reason"] == "budget_rounds"
        assert second.agent.is_running(session.id) is False
    finally:
        await second.stop()


# 15 -----------------------------------------------------------------------
async def test_stop_does_not_let_a_scheduled_round_start_open_a_turn(tmp_path, monkeypatch):
    """`stop()` returns only once a scheduled round start has settled.

    The turn-end hook decides "open round 2" and then awaits its own persistence
    and publish before starting the turn. A `stop()` landing in that window used
    to return first (`loop.finished`, status `stopped`) and the resumed start
    then opened a turn on the stopped run -- a `turn.started` *after* `stop()`
    had already returned. The round lock makes the two mutually exclusive; if
    the start wins, its turn is the one `stop()` aborts, still before returning.
    """
    runtime = await make_runtime(tmp_path, [text_turn("one"), text_turn("two")])
    try:
        session_id = await new_session(runtime)
        real_persist = runtime.loop._persist
        gate = asyncio.Event()
        entered = asyncio.Event()

        async def gated_persist(state):
            # Park the round-2 start inside its critical section, the exact
            # point a real `stop()` can interleave at (it awaits the store).
            if int(state["round"]) == 2 and not entered.is_set():
                entered.set()
                await gate.wait()
            await real_persist(state)

        monkeypatch.setattr(runtime.loop, "_persist", gated_persist)
        await runtime.start_loop(
            session_id, "stop race", budgets={"max_rounds": 5}, acknowledged=True
        )
        await wait_event_count(runtime, "turn.started", 1)
        await wait_until(entered.is_set, timeout=10)

        stopping = asyncio.ensure_future(runtime.stop_loop(session_id))
        await asyncio.sleep(0)  # let `stop()` queue behind the round lock
        gate.set()
        await stopping

        # `stop()` has returned. Settle on the terminal state of whatever the
        # scheduled start did: the guarantee is that it does not *keep running*
        # (the round it opened is the turn `stop()` aborts, never a self-running
        # turn that completes on a stopped run).
        deadline = asyncio.get_running_loop().time() + 10
        events = await runtime.replay(0)
        while asyncio.get_running_loop().time() < deadline:
            events = await runtime.replay(0)
            if len(events_of(events, "turn.started")) >= 2 and not runtime.agent.is_running(
                session_id
            ):
                break
            await asyncio.sleep(0.01)

        assert runtime.agent.is_running(session_id) is False
        turns = events_of(events, "turn.finished")
        assert len(events_of(events, "turn.started")) == 2, turn_started_timeline(events)
        assert event_data(turns[-1])["reason"] == "aborted", (
            "stop() returned before the scheduled round start settled; that round then ran "
            "to completion on a stopped run:\n" + turn_started_timeline(events)
        )
        status = await runtime.loop_status(session_id)
        assert status["status"] == "stopped"
    finally:
        await runtime.stop()


# 16 -----------------------------------------------------------------------
async def test_repeated_start_stop_never_leaves_a_turn_running(tmp_path):
    """Stress: start -> stop -> status in a tight loop keeps the stop contract.

    Same guarantee as above, without an injected gate: 20 back-to-back runs on
    fresh sessions must each end with no live turn and nothing new after the
    last event seen when `stop()` returned.
    """
    runtime = await make_runtime(tmp_path, [])
    try:
        for _ in range(20):
            session_id = await new_session(runtime)
            await runtime.start_loop(
                session_id, "race me", budgets={"max_rounds": 3}, acknowledged=True
            )
            await runtime.stop_loop(session_id)
            mark = event_seq((await runtime.replay(0))[-1])
            status = await runtime.loop_status(session_id)
            assert status["status"] == "stopped"
            await asyncio.sleep(0.01)
            late = [
                item
                for item in events_of(await runtime.replay(0), "turn.started")
                if event_seq(item) > mark
            ]
            assert late == [], "a stopped run opened a turn:\n" + turn_started_timeline(
                await runtime.replay(0)
            )
            assert runtime.agent.is_running(session_id) is False
    finally:
        await runtime.stop()
