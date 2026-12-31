"""T808 — watermark-triggered, incremental background compaction.

The contract these tests pin:

1. **watermark** — the next request estimate over
   ``budget.chars * NINI_COMPACT_TRIGGER_RATIO`` schedules a background step;
   just below it does not;
2. **the turn never waits** — while a compaction call is blocked, a new turn
   starts immediately on the previous floor + summary and the compaction task
   is still running;
3. **bounded, incremental steps** — one call folds at most
   ``COMPACT_MAX_UNITS_PER_CALL`` units, the next continues from the new floor
   and never re-sends the already-covered segment;
4. **structured merge** — facts / dead ends are unioned (facts verbatim from
   the ledger), completed items are capped at 20, and a bounded step cannot
   lose an earlier conclusion;
5. **the 60k cap** drops tool output first, then assistant text — the ledger
   facts are appended outside the cap and never dropped;
6. **the switches** (T879) ``NINI_AUTOCOMPACT=0`` restores the old manual-only
   behaviour without touching the ledger injection; the legacy
   ``NINI_AUTOCONTEXT=0`` alone still turns both switches off;
7. **all-or-nothing** — a failed summarisation leaves the committed floor and
   summary byte-for-byte unchanged and publishes a structured skip reason.
"""

from __future__ import annotations

import asyncio
import json
import time

import pytest
from core_helpers import wait_until
from nini_core import Done, EchoProvider, SqliteRuntime, TextDelta, Usage, text_turn
from nini_core.agent import COMPACTION_HEADER
from nini_core.autocompact import (
    COMPACT_SUMMARY_MAX_CHARS,
    SKIP_FAILED,
    SKIP_TOO_SMALL,
    SUMMARY_SYSTEM,
    fit_summary,
    merge_summary,
    resolve_autocompact,
    resolve_autocontext,
    resolve_trigger_ratio,
)
from nini_core.context import TranscriptUnit
from nini_core.workstate import add_note, empty_workstate

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "note"}


def autocontext_env(**overrides: str) -> dict[str, str]:
    env = {
        "NINI_AUTOCONTEXT": "1",
        "NINI_COMPACT_TRIGGER_RATIO": "0.5",
        "NINI_COMPACT_RETRY_DELAY_S": "0",
        "NINI_COMPACT_RETRY_BACKOFF_S": "0",
    }
    env.update(overrides)
    return env


async def make_runtime(tmp_path, provider=None, *, env=None, name="nini.db", **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    provider = provider or EchoProvider([])
    runtime = SqliteRuntime(
        tmp_path / name,
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        env=autocontext_env() if env is None else env,
        **kwargs,
    )
    await runtime.start()
    return runtime, provider


async def store_message(
    store, session: str, role: str, content: str, *, index: int, prefix: str = "msg_hist"
) -> dict:
    message = {
        "id": f"{prefix}_{index:04d}",
        "session": session,
        "role": role,
        "content": content,
        "data": {},
        "created_at": "2026-12-01T00:00:00+00:00",
    }
    await store.insert_message(message)
    await store.upsert_part(
        {
            "id": f"{message['id']}:0",
            "message_id": message["id"],
            "session": session,
            "idx": 0,
            "type": "text",
            "text": content,
            "tool": None,
            "state": None,
            "created_at": "2026-12-01T00:00:00+00:00",
        }
    )
    return message


async def seed(runtime, session_id: str, count: int, *, body: str = "history") -> None:
    for index in range(count):
        role = "user" if index % 2 == 0 else "assistant"
        await store_message(runtime.store, session_id, role, f"{body} {index}", index=index)


async def prompt_and_wait(runtime, session_id: str, text: str) -> None:
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


def structured(
    goal: str,
    completed: list[str],
    facts: list[str],
    dead_ends: list[str],
    unresolved: str,
    next_step: str,
) -> str:
    lines = ["## 目标", goal, "## 已完成"]
    lines += [f"- {item}" for item in completed]
    lines += ["## 关键事实"]
    lines += [f"- {item}" for item in facts]
    lines += ["## 死路"]
    lines += [f"- {item}" for item in dead_ends]
    lines += ["## 未决", unresolved, "## 下一步", next_step]
    return "\n".join(lines)


def section_lines(text: str, heading: str) -> list[str]:
    import re

    match = re.search(rf"^## {re.escape(heading)}\s*$", text, re.MULTILINE)
    assert match, f"missing section {heading}"
    rest = text[match.end() :]
    following = re.search(r"^## ", rest, re.MULTILINE)
    body = rest[: following.start()] if following else rest
    return [line[2:].strip() for line in body.splitlines() if line.strip().startswith("- ")]


def events_of(runtime_events, kind: str) -> list[dict]:
    return [event for event in runtime_events if event["type"] == kind]


class GatedProvider:
    """A scripted provider whose summarisation call blocks until released."""

    name = "gated"
    model = "echo"

    def __init__(self) -> None:
        self.summary_started = asyncio.Event()
        self.release = asyncio.Event()
        self.calls: list[list[dict]] = []

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append(list(messages))
        if messages and messages[0].get("content") == SUMMARY_SYSTEM:
            self.summary_started.set()
            await self.release.wait()
            yield TextDelta(text="NEW-SUMMARY")
            yield Done(usage=Usage(input_tokens=5, output_tokens=2))
            return
        yield TextDelta(text="ok")
        yield Done(usage=Usage(input_tokens=1, output_tokens=1))


class FailingProvider:
    name = "failing"
    model = "echo"

    async def stream(self, messages, tools=None, *, model=None):
        raise RuntimeError("summary gateway is down")
        yield  # pragma: no cover - makes this an async generator


# ---------------------------------------------------------------- config knobs
async def test_autocontext_defaults_on_and_ratio_defaults_to_035():
    assert resolve_autocontext({}) is True
    assert resolve_trigger_ratio({}) == 0.35
    assert resolve_autocontext({"NINI_AUTOCONTEXT": "0"}) is False
    # A typo must not disable (or endlessly enable) the layer silently.
    assert resolve_autocontext({"NINI_AUTOCONTEXT": "maybe"}) is True
    assert resolve_trigger_ratio({"NINI_COMPACT_TRIGGER_RATIO": "0"}) == 0.35
    assert resolve_trigger_ratio({"NINI_COMPACT_TRIGGER_RATIO": "2"}) == 0.35


# ------------------------------------------------------- T879 independent switches
@pytest.mark.parametrize(
    ("env", "autocompact", "autocontext"),
    [
        ({}, True, True),
        ({"NINI_AUTOCOMPACT": "0"}, False, True),
        ({"NINI_AUTOCOMPACT": "1", "NINI_AUTOCONTEXT": "0"}, True, False),
        ({"NINI_AUTOCOMPACT": "0", "NINI_AUTOCONTEXT": "0"}, False, False),
        ({"NINI_AUTOCOMPACT": "0", "NINI_AUTOCONTEXT": "1"}, False, True),
    ],
)
async def test_autocompact_and_autocontext_resolve_independently(env, autocompact, autocontext):
    """T879 (A): ``NINI_AUTOCOMPACT`` and ``NINI_AUTOCONTEXT`` are two switches."""
    assert resolve_autocompact(env) is autocompact
    assert resolve_autocontext(env) is autocontext


async def test_legacy_autocontext_alone_keeps_turning_both_off():
    """The pre-split var remains the 'both off' compatibility alias."""
    legacy = {"NINI_AUTOCONTEXT": "0"}
    assert resolve_autocompact(legacy) is False
    assert resolve_autocontext(legacy) is False
    assert resolve_autocompact({"NINI_AUTOCONTEXT": "maybe"}) is True
    assert resolve_autocompact({"NINI_AUTOCOMPACT": "maybe"}) is True


# ------------------------------------------------------------------- watermark
async def test_watermark_fires_at_half_but_not_just_below(tmp_path):
    runtime, _ = await make_runtime(tmp_path, context_chars=200_000)
    try:
        session = await runtime.create_session("watermark")
        await seed(runtime, session.id, 20, body="x" * 100)
        demand = await runtime.agent.estimate_context_chars(session.id)
        # demand / budget ≈ 0.495: ratio 0.5 → below, ratio 0.49 → above.
        budget = int(demand / 0.495) + 1
        runtime.agent.budget.chars = budget

        runtime.agent.compact_trigger_ratio = 0.5
        due, _ = await runtime.agent.auto_compact_due(session.id)
        assert due is False, "0.495 of the budget must not trigger the 0.5 watermark"

        runtime.agent.compact_trigger_ratio = 0.49
        due, _ = await runtime.agent.auto_compact_due(session.id)
        assert due is True, "the same estimate crosses the 0.49 watermark"
    finally:
        await runtime.stop()


# ------------------------------------------- an in-flight compaction never blocks
async def test_a_running_compaction_never_blocks_the_next_turn(tmp_path):
    """T1385: the pre-request compaction is synchronous, but it never *waits*.

    When a compaction is already in flight (its session lock is held), the next
    turn proceeds immediately on its start-of-turn snapshot and reports
    ``context.compact_skipped`` (`already_running`) instead of blocking behind
    the summary call.
    """
    provider = GatedProvider()
    runtime, _ = await make_runtime(tmp_path, provider, context_chars=3_000)
    try:
        session = await runtime.create_session("no-wait")
        await seed(runtime, session.id, 20, body="y" * 200)
        # A committed summary from "an earlier compaction".
        await runtime.store.update_session(
            session.id,
            metadata={
                "compaction": {
                    "summary": "OLD-SUMMARY",
                    "floor": "msg_hist_0000",
                    "count": 1,
                    "at": "2026-12-01T00:00:00+00:00",
                }
            },
        )
        task = asyncio.create_task(runtime.agent.auto_compact_once(session.id))
        runtime.agent._auto_compact_tasks[session.id] = task

        def _done(finished: asyncio.Task) -> None:
            if runtime.agent._auto_compact_tasks.get(session.id) is finished:
                runtime.agent._auto_compact_tasks.pop(session.id, None)

        task.add_done_callback(_done)
        await wait_until(provider.summary_started.is_set)
        assert runtime.agent.auto_compact_task(session.id) is not None, "the step is running"

        started = time.monotonic()
        calls_before = len(provider.calls)
        await runtime.prompt(session.id, "second")
        await wait_until(lambda: len(provider.calls) > calls_before)
        elapsed = time.monotonic() - started
        assert elapsed < 1.0, f"the turn waited {elapsed:.2f}s for the compaction"

        turn_call = provider.calls[-1]
        system = str(turn_call[0].get("content") or "")
        assert COMPACTION_HEADER in system and "OLD-SUMMARY" in system
        assert "NEW-SUMMARY" not in system, "the running turn must use its start-of-turn snapshot"
        assert runtime.agent.auto_compact_task(session.id) is not None, "compaction still running"
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        skips = [
            event for event in await runtime.replay(0) if event["type"] == "context.compact_skipped"
        ]
        assert any(event["data"]["reason"] == "already_running" for event in skips)

        provider.release.set()
        await wait_until(lambda: runtime.agent.auto_compact_task(session.id) is None)
        row = await runtime.store.get_session(session.id)
        assert "NEW-SUMMARY" in str(row["metadata"])
        # The window floor is advanced, never cleared, so the next turn stays
        # on the new prefix instead of re-pinning `rows[-60]`.
        meta = json.loads(row["metadata"])
        assert meta["context"]["floor"] is not None
    finally:
        provider.release.set()
        await runtime.stop()


# ---------------------------------------------------------------- incremental
async def test_incremental_steps_continue_from_the_new_floor(tmp_path):
    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("incremental")
        # 80 units of ~700 chars = ~57k chars: more than one 24k step, less than
        # two. The step budget is characters (2026-12-23), not a unit count.
        await seed(runtime, session.id, 80, body="history " + "h" * 700)
        provider.queue(text_turn(structured("GOAL", ["done 1"], [], [], "", "continue")))
        provider.queue(text_turn(structured("GOAL", ["done 2"], [], [], "", "continue")))

        first = await runtime.agent.auto_compact_once(session.id)
        assert first["status"] == "compacted"
        assert 0 < first["dropped_units"] < 74, "one step is a bounded char budget"
        assert first["kept_units"] == 80 - first["dropped_units"]
        first_index = int(first["floor"].split("_")[-1])
        assert first_index == first["dropped_units"]

        second = await runtime.agent.auto_compact_once(session.id)
        assert second["status"] == "compacted"
        assert second["dropped_units"] > 0
        assert second["floor"] != first["floor"], "the floor moved past the first segment"
        assert int(second["floor"].split("_")[-1]) == first_index + second["dropped_units"]

        # The second segment starts where the first stopped; the covered prefix
        # is never rendered into the summarisation request again.
        second_prompt = str(provider.calls[1][1]["content"])
        assert second_prompt.count("history ") == second["dropped_units"]
        assert f"h {first_index - 1}\n" not in second_prompt, "the covered prefix is gone"
    finally:
        await runtime.stop()


# ------------------------------------------------------------ structured merge
async def test_section_merge_keeps_ledger_facts_verbatim_and_caps_completed(tmp_path):
    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("merge")
        # ~57k chars so a 24k-char step still leaves a second segment to fold.
        await seed(runtime, session.id, 80, body="history " + "h" * 700)
        ledger = empty_workstate()
        add_note(ledger, "facts", "src/app.py:12 has 3 branches", at="t1")
        add_note(ledger, "facts", "budget = 200000 chars", at="t2")
        add_note(ledger, "dead_ends", "tried pytest -x; it fails on a missing fixture", at="t3")
        await runtime.store.save_workstate(session.id, ledger)

        provider.queue(
            text_turn(
                structured(
                    "GOAL-A",
                    [f"done {index}" for index in range(30)],
                    [],  # the model writes no facts; the ledger supplies them
                    ["new dead end A"],
                    "unresolved A",
                    "next A",
                )
            )
        )
        first = await runtime.agent.auto_compact_once(session.id)
        assert first["status"] == "compacted"
        row = await runtime.store.get_session(session.id)
        summary = json.loads(row["metadata"])["compaction"]["summary"]
        assert section_lines(summary, "关键事实") == [
            "src/app.py:12 has 3 branches",
            "budget = 200000 chars",
        ], "facts are copied verbatim from the ledger"
        assert len(section_lines(summary, "已完成")) == 20, (
            "only the newest 20 completed items survive"
        )
        assert "tried pytest -x; it fails on a missing fixture" in section_lines(summary, "死路")

        # Second bounded step: a new ledger fact + a new note; the old facts and
        # dead ends are unioned, not rewritten away.
        await runtime.agent._note_workstate(session.id, "facts", "token floor = 2560MB")
        await runtime.agent._note_workstate(
            session.id, "dead_ends", "tried --workers 8; the machine swapped"
        )
        provider.queue(
            text_turn(
                structured(
                    "GOAL-B",
                    ["done B"],
                    ["WRONG 999", "src/app.py:12 has 3 branches"],  # a paraphrase must not win
                    ["new dead end B"],
                    "unresolved B",
                    "next B",
                )
            )
        )
        second = await runtime.agent.auto_compact_once(session.id)
        assert second["status"] == "compacted"
        row = await runtime.store.get_session(session.id)
        summary = json.loads(row["metadata"])["compaction"]["summary"]
        facts = section_lines(summary, "关键事实")
        for expected in (
            "src/app.py:12 has 3 branches",
            "budget = 200000 chars",
            "token floor = 2560MB",
        ):
            assert expected in facts
        assert "WRONG 999" not in facts, "the model may not invent a fact when the ledger has facts"
        dead = section_lines(summary, "死路")
        assert "tried pytest -x; it fails on a missing fixture" in dead
        assert "tried --workers 8; the machine swapped" in dead
        assert "## 目标" in summary and "GOAL-B" in summary
    finally:
        await runtime.stop()


# -------------------------------------------------------------- the 60k budget
def _unit(role: str, messages: list[dict]) -> TranscriptUnit:
    return TranscriptUnit(role=role, messages=messages)


async def test_60k_cap_drops_tool_output_first_and_never_the_ledger(tmp_path):
    runtime, _ = await make_runtime(tmp_path)
    try:
        session = await runtime.create_session("cap")
        units: list[TranscriptUnit] = []
        for index in range(60):
            units.append(
                _unit(
                    "assistant",
                    [{"role": "assistant", "content": f"assistant {index} " + "a" * 900}],
                )
            )
            units.append(_unit("tool", [{"role": "tool", "content": "t" * 900}]))
        units.append(_unit("user", [{"role": "user", "content": "USER-KEEP"}]))
        text, dropped = runtime.agent._render_units_text(units, limit=5_000)
        assert len(text) <= 5_000
        assert dropped > 0
        assert "[tool result]" not in text, "tool output is dropped first"
        assert "USER-KEEP" in text, "the user's own words go last"
        assert "[assistant]" in text, "assistant text survives some tool-output loss"

        ledger = empty_workstate()
        add_note(ledger, "facts", "FACT-VERBATIM-XYZ must never be dropped", at="t1")
        await runtime.store.save_workstate(session.id, ledger)
        # A prompt whose transcript cannot fit at all: the segment is empty but
        # the ledger block is still appended (protected, outside the cap).
        prompt, _ = await runtime.agent._compaction_prompt(session.id, None, units * 20)
        assert "FACT-VERBATIM-XYZ must never be dropped" in prompt
        assert "[tool result]" not in prompt
        assert len(prompt) <= 60_000 + 500
    finally:
        await runtime.stop()


# --------------------------------------------------------------------- switch
async def test_switch_off_restores_manual_only_behaviour(tmp_path):
    provider = EchoProvider([])
    runtime, _ = await make_runtime(
        tmp_path, provider, env=autocontext_env(NINI_AUTOCONTEXT="0"), context_chars=3_000
    )
    try:
        session = await runtime.create_session("off")
        await seed(runtime, session.id, 20, body="z" * 200)
        await prompt_and_wait(runtime, session.id, "hello")
        await asyncio.sleep(0.1)
        events = await runtime.replay(0)
        assert not events_of(events, "context.compacted")
        assert not events_of(events, "context.compact_skipped")
        assert runtime.agent.auto_compact_task(session.id) is None

        # Manual `/compact` is still there and still works.
        provider.queue(text_turn("MANUAL-SUMMARY"))
        result = await runtime.compact(session.id, keep=6)
        assert result["count"] == 1
        row = await runtime.store.get_session(session.id)
        assert "MANUAL-SUMMARY" in str(row["metadata"])
    finally:
        await runtime.stop()


# ----------------------------------------------------------- all-or-nothing
async def test_a_failed_auto_compaction_changes_nothing(tmp_path):
    runtime, _ = await make_runtime(tmp_path, FailingProvider())
    try:
        session = await runtime.create_session("rollback")
        await seed(runtime, session.id, 20, body="history")
        before = {
            "summary": "OLD-SUMMARY",
            "floor": "msg_hist_0000",
            "count": 2,
            "at": "2026-12-01T00:00:00+00:00",
        }
        await runtime.store.update_session(session.id, metadata={"compaction": dict(before)})
        await runtime.agent._load_compaction(session.id)
        before_row = await runtime.store.get_session(session.id)

        result = await runtime.agent.auto_compact_once(session.id)
        assert result["status"] == "skipped"
        assert result["reason"] == SKIP_FAILED
        after_row = await runtime.store.get_session(session.id)
        assert after_row["metadata"] == before_row["metadata"], "a failed step writes nothing"
        assert runtime.agent.compaction_info(session.id)["summary_chars"] == len("OLD-SUMMARY")
        events = await runtime.replay(0)
        skipped = events_of(events, "context.compact_skipped")
        assert skipped and skipped[-1]["data"]["reason"] == SKIP_FAILED
    finally:
        await runtime.stop()


async def test_too_small_is_a_structured_skip(tmp_path):
    runtime, _ = await make_runtime(tmp_path)
    try:
        session = await runtime.create_session("small")
        await seed(runtime, session.id, 3)
        result = await runtime.agent.auto_compact_once(session.id)
        assert result["status"] == "skipped"
        assert result["reason"] == SKIP_TOO_SMALL
        assert result["detail"]
        events = await runtime.replay(0)
        assert events_of(events, "context.compact_skipped")[-1]["data"]["reason"] == SKIP_TOO_SMALL
    finally:
        await runtime.stop()


async def test_deleting_a_session_cancels_a_running_compaction(tmp_path):
    """A delete must win: no summary is persisted and no event is published."""
    provider = GatedProvider()
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("delete-race")
        await seed(runtime, session.id, 20, body="history")
        task = asyncio.create_task(runtime.agent.auto_compact_once(session.id))
        await wait_until(provider.summary_started.is_set)

        await runtime.delete_session(session.id)
        provider.release.set()
        await asyncio.gather(task, return_exceptions=True)

        assert await runtime.store.get_session(session.id) is None
        events = await runtime.replay(0)
        assert not events_of(events, "context.compacted")
        for event in events:
            if event["type"] == "context.compact_skipped":
                assert event["session"] != session.id
        assert runtime.agent.auto_compact_task(session.id) is None
    finally:
        provider.release.set()
        await runtime.stop()


async def test_merge_summary_replaces_a_freeform_note():
    # A model that ignores the template keeps the pre-T808 replacement rule.
    assert merge_summary("OLD-FREEFORM", "NEW-FREEFORM") == "NEW-FREEFORM"


async def test_merge_summary_adds_nine_sections_and_accepts_an_old_note():
    # v3 (opencode alignment): 需求 / 决策 / 相关文件 join the template. A note
    # written by the v2 six-section prompt still parses — the new sections are
    # simply empty — and merging a v3 note onto it fills them in.
    old = structured("GOAL-A", ["done A"], ["fact A"], ["dead A"], "open A", "next A")
    new = "\n".join(
        [
            "## 目标",
            "GOAL-B",
            "## 需求",
            "- must stay local",
            "## 已完成",
            "- done B",
            "## 关键事实",
            "- fact B",
            "## 决策",
            "- chose PGlite over Postgres: zero install",
            "## 死路",
            "- dead B",
            "## 相关文件",
            "- packages/nini-core/nini_core/autocompact.py — edited",
            "- docs/PROMPT.md — edited",
            "## 未决",
            "open B",
            "## 下一步",
            "next B",
        ]
    )
    merged = merge_summary(old, new)
    assert section_lines(merged, "需求") == ["must stay local"]
    assert section_lines(merged, "决策") == ["chose PGlite over Postgres: zero install"]
    assert section_lines(merged, "相关文件") == [
        "packages/nini-core/nini_core/autocompact.py — edited",
        "docs/PROMPT.md — edited",
    ]
    # The old note's facts and dead ends are still unioned, not overwritten.
    assert "fact A" in section_lines(merged, "关键事实")
    assert "fact B" in section_lines(merged, "关键事实")
    assert "dead A" in section_lines(merged, "死路") and "dead B" in section_lines(merged, "死路")

    # Merging an old six-section note onto a v3 summary keeps the v3 sections.
    older_again = merge_summary(
        merged, structured("GOAL-C", ["done C"], ["fact C"], ["dead C"], "open C", "next C")
    )
    assert section_lines(older_again, "相关文件") == [
        "packages/nini-core/nini_core/autocompact.py — edited",
        "docs/PROMPT.md — edited",
    ]
    assert section_lines(older_again, "决策") == ["chose PGlite over Postgres: zero install"]
    assert "GOAL-C" in older_again


async def test_transcript_degrades_by_tier_before_dropping():
    # opencode's tiers: clip tool output to CLIP=2000 first, then assistant and
    # tool-call lines, then user lines; only then drop whole entries.
    from nini_core.workstate import CLIP_MARKER, COMPACT_CLIP_CHARS, drop_to_limit

    entries = [
        ("tool_result", "t" * 9_000),
        ("assistant_text", "a" * 9_000),
        ("user_text", "USER-KEEP"),
    ]
    marker = CLIP_MARKER.format(count=7_000)

    # Tier 2: only the tool output is clipped (to 2000 + marker); nothing drops.
    lines, dropped = drop_to_limit(entries, 12_000)
    assert dropped == 0
    assert lines[0] == "t" * COMPACT_CLIP_CHARS + marker
    assert lines[1] == "a" * 9_000, "assistant text waits for tier 3"
    assert lines[2] == "USER-KEEP"

    # Tier 3: still too big → the assistant line is clipped too.
    lines, dropped = drop_to_limit(entries, 4_500)
    assert dropped == 0
    assert lines[0] == "t" * COMPACT_CLIP_CHARS + marker
    assert lines[1] == "a" * COMPACT_CLIP_CHARS + marker
    assert lines[2] == "USER-KEEP"

    # Tier 5: a tiny limit falls through to dropping — tool output goes first,
    # the user's own words keep their slot.
    lines, dropped = drop_to_limit(entries, 20)
    assert dropped == 2
    assert lines == ["USER-KEEP"]

    # Tier 1: a transcript that already fits is untouched.
    assert drop_to_limit([("tool_result", "short")], 100) == (["short"], 0)


# ------------------------------------------- summary ceiling (2026-12-23)
async def test_fit_summary_leaves_a_short_note_unchanged():
    note = structured("GOAL", ["done 1"], ["FACT"], ["DEAD"], "OPEN", "NEXT")
    assert fit_summary(note) == note


async def test_fit_summary_drops_the_oldest_items_under_the_ceiling():
    completed = [f"done item {index} " + "x" * 200 for index in range(30)]
    files = [f"- packages/file_{index}.py — edited" for index in range(60)]
    note = structured("GOAL", completed, ["FACT-KEEP"], ["DEAD-KEEP"], "OPEN-KEEP", "NEXT-KEEP")
    note += "\n## 相关文件\n" + "\n".join(files)
    assert len(note) > COMPACT_SUMMARY_MAX_CHARS

    clipped = fit_summary(note)
    assert len(clipped) <= COMPACT_SUMMARY_MAX_CHARS
    assert "done item 29" in clipped, "the newest completed item survives"
    assert "done item 0 " not in clipped, "the oldest completed item goes first"
    # The narrative sections and the ledger-derived facts are the last to go.
    assert "FACT-KEEP" in clipped
    assert "DEAD-KEEP" in clipped
    assert "OPEN-KEEP" in clipped and "NEXT-KEEP" in clipped


async def test_fit_summary_clips_a_freeform_note_from_the_end():
    assert fit_summary("F" * 50, max_chars=10) == "F" * 10


async def test_a_compaction_step_shrinks_the_request_and_caps_the_note(tmp_path):
    """The regression (2026-12-23): 125/138 real auto-compactions ended with
    ``after_chars > before_chars`` — the note only grew. A step must shrink the
    request and the note must stay under the ceiling."""
    provider = EchoProvider([])
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("ceiling")
        await seed(runtime, session.id, 80, body="history " + "h" * 700)
        for index in range(3):
            provider.queue(
                text_turn(
                    structured(
                        f"GOAL-{index}",
                        [f"done A{index}", f"done B{index}"],
                        [f"fact {index}"],
                        [f"dead {index}"],
                        "open",
                        "next",
                    )
                )
            )
        first = await runtime.agent.auto_compact_once(session.id)
        assert first["status"] == "compacted"
        assert first["after_chars"] < first["before_chars"], "the step must shrink the request"
        assert first["summary_chars"] <= COMPACT_SUMMARY_MAX_CHARS

        second = await runtime.agent.auto_compact_once(session.id)
        assert second["status"] == "compacted"
        assert second["summary_chars"] <= COMPACT_SUMMARY_MAX_CHARS
        assert second["after_chars"] < second["before_chars"]
    finally:
        await runtime.stop()
