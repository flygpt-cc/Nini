"""T1385: compaction must keep the provider prefix cache alive (Nini-main RCA).

The 2026-12-24 RCA of session ``Nini-main`` found two independent prefix-break
loops:

1. **per-turn summary / floor rewrite** — background compaction ran after every
   turn, folded only 24k chars, rewrote the summary and cleared
   ``sessions.metadata.context.floor``; the next turn re-pinned ``rows[-60]``,
   so step 1 was a cold cache on every turn;
2. **per-step char-trim slide** — the v1.3 steer path compared against
   ``trim_target`` unconditionally, so a request sitting between 70 % and 100 %
   of the budget dropped 1–5 oldest units on *every* step, moving the first kept
   message each time.

These tests pin the replacement with a deterministic offline provider: no real
clock sleeps, no network, explicit scripted answers.
"""

from __future__ import annotations

import hashlib
import json
from collections import deque

import pytest
from core_helpers import wait_until
from nini_core import (
    Done,
    SqliteRuntime,
    TextDelta,
    Usage,
    call,
    text_turn,
    tool_turn,
)
from nini_core.agent import COMPACTION_HEADER
from nini_core.autocompact import SUMMARY_SYSTEM
from nini_core.context import message_chars

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "note"}
AUTOCOMPACT_ENV = {
    "NINI_AUTOCONTEXT": "1",
    "NINI_COMPACT_TRIGGER_RATIO": "0.5",
    "NINI_COMPACT_RETRY_DELAY_S": "0",
    "NINI_COMPACT_RETRY_BACKOFF_S": "0",
}
AUTOCOMPACT_OFF_ENV = {
    "NINI_AUTOCONTEXT": "0",
    "NINI_COMPACT_TRIGGER_RATIO": "0.5",
    "NINI_COMPACT_RETRY_DELAY_S": "0",
    "NINI_COMPACT_RETRY_BACKOFF_S": "0",
}


SUMMARY_TEXT = (
    "## 目标\n"
    "keep the session cacheable\n"
    "## 已完成\n"
    "- folded the older transcript\n"
    "## 关键事实\n"
    "- SUMMARY-MARKER-T1385\n"
    "## 下一步\n"
    "continue\n"
)


class ScriptedProvider:
    """Offline provider: answers summary calls with a fixed structured note."""

    name = "scripted"
    model = "echo"

    def __init__(self, turns: list[list] | None = None) -> None:
        self._turns: deque[list] = deque(turns or [])
        self.calls: list[list[dict]] = []
        self.summary_calls: list[list[dict]] = []

    async def stream(self, messages, tools=None, *, model=None):
        self.calls.append([dict(message) for message in messages])
        system = str(messages[0].get("content") or "") if messages else ""
        if system == SUMMARY_SYSTEM:
            self.summary_calls.append([dict(message) for message in messages])
            yield TextDelta(text=SUMMARY_TEXT)
            yield Done(usage=Usage(input_tokens=120, output_tokens=40))
            return
        if self._turns:
            turn = self._turns.popleft()
        else:
            turn = text_turn("ack")
        for event in turn:
            yield event


class FailingSummaryProvider(ScriptedProvider):
    """Summary calls fail with a typed transport error; normal turns still work."""

    def __init__(self, turns: list[list] | None = None, error: BaseException | None = None):
        super().__init__(turns)
        self.error = error or RuntimeError("summary gateway is down")
        self.summary_attempts = 0

    async def stream(self, messages, tools=None, *, model=None):
        system = str(messages[0].get("content") or "") if messages else ""
        if system == SUMMARY_SYSTEM:
            self.summary_attempts += 1
            self.calls.append([dict(message) for message in messages])
            raise self.error
            yield  # pragma: no cover - makes this an async generator
        async for event in super().stream(messages, tools, model=model):
            yield event


async def make_runtime(tmp_path, provider, *, env=None, **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        env=AUTOCOMPACT_ENV if env is None else env,
        **kwargs,
    )
    await runtime.start()
    return runtime, provider


async def store_message(
    store,
    session: str,
    role: str,
    content: str,
    *,
    index: int,
    data: dict | None = None,
    prefix: str = "msg_hist",
) -> dict:
    message = {
        "id": f"{prefix}_{index:04d}",
        "session": session,
        "role": role,
        "content": content,
        "data": data or {},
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


async def prompt_and_wait(runtime, session_id: str, text: str) -> None:
    await runtime.prompt(session_id, text)
    await wait_until(lambda: not runtime.agent.is_running(session_id))


async def context_events(runtime, session_id: str) -> list[dict]:
    events = await runtime.store.events_since(0, 100_000)
    return [
        event["data"]["context"]
        for event in events
        if event["type"] == "message.completed"
        and event.get("session") == session_id
        and (event.get("data") or {}).get("context") is not None
        and (event.get("data") or {}).get("usage_scope") != "turn"
    ]


def events_of_type(events: list[dict], kind: str) -> list[dict]:
    return [event for event in events if event["type"] == kind]


def normal_calls(provider: ScriptedProvider) -> list[list[dict]]:
    return [
        call_messages
        for call_messages in provider.calls
        if str((call_messages[0] if call_messages else {}).get("content") or "") != SUMMARY_SYSTEM
    ]


def prefix_fingerprint(call_messages: list[dict]) -> str:
    """Hash of what must stay byte-identical: system prompt + first kept unit."""
    assert call_messages[0]["role"] == "system"
    assert len(call_messages) >= 2, "expected at least one kept history unit"
    payload = json.dumps(
        {"system": call_messages[0], "first": call_messages[1]},
        sort_keys=True,
        ensure_ascii=False,
    )
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def system_of(call_messages: list[dict]) -> str:
    return str(call_messages[0].get("content") or "")


def metadata_of_row(row: dict) -> dict:
    raw = row.get("metadata")
    if isinstance(raw, dict):
        return raw
    return json.loads(raw or "{}")


# ---------------------------------------------------------------------------
# 1) long session, many turns, below the threshold: nothing moves
# ---------------------------------------------------------------------------


async def test_long_session_below_threshold_keeps_summary_floor_and_prefix(tmp_path):
    """No compaction below the watermark; summary, floor and prefix stay fixed.

    Mimics the persisted state the old code left behind: a committed summary +
    compaction floor, no persisted count floor. 24 short turns append rows past
    the 60-row count window; the old code slid the count window and moved the
    first kept unit (prefix miss), the new alignment keeps the compaction floor.
    """
    provider = ScriptedProvider()
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("stable-below")
        for index in range(66):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"history {index} " + "h" * 80, index=index
            )
        await runtime.store.update_session(
            session.id,
            metadata={
                "compaction": {
                    "summary": SUMMARY_TEXT,
                    "floor": "msg_hist_0060",
                    "count": 1,
                    "at": "2026-12-01T00:00:00+00:00",
                }
            },
        )
        before = metadata_of_row(await runtime.store.get_session(session.id))

        for turn in range(24):
            provider._turns.append(text_turn(f"reply {turn}"))
            await prompt_and_wait(runtime, session.id, f"turn {turn}")

        after = metadata_of_row(await runtime.store.get_session(session.id))
        assert not provider.summary_calls, "below the threshold nothing may call the summarizer"
        assert after["compaction"]["summary"] == before["compaction"]["summary"]
        assert after["compaction"]["floor"] == "msg_hist_0060"
        assert after["context"]["floor"] == "msg_hist_0060", (
            "the count floor must stay aligned with the compaction floor"
        )

        calls = normal_calls(provider)
        assert len(calls) == 24
        fingerprints = {prefix_fingerprint(sent) for sent in calls}
        assert len(fingerprints) == 1, "system prompt + first kept unit changed across turns"

        contexts = await context_events(runtime, session.id)
        assert len(contexts) == 24
        assert all(context["window_moved"] is False for context in contexts)
        assert all(context["trigger"] == "none" for context in contexts)
        assert all(context["dropped_by_chars"] == 0 for context in contexts)
        assert {context["window_start"] for context in contexts} == {"msg_hist_0060"}
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 2) crossing the threshold: one synchronous compaction before the request
# ---------------------------------------------------------------------------


async def test_threshold_compacts_synchronously_before_request_with_headroom(tmp_path):
    """Crossing the watermark compacts before the request and lands with headroom."""
    provider = ScriptedProvider([text_turn("ack") for _ in range(4)])
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("sync-threshold")
        for index in range(60):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"h{index:02d} " + "z" * 2490, index=index
            )

        threshold = int(200_000 * 0.5)
        # T1385 target: the trigger line minus 20 % of the whole budget headroom.
        target = threshold - int(200_000 * 0.20)
        demand_before = await runtime.agent.estimate_context_chars(session.id)
        assert demand_before > threshold, "fixture must cross the 0.5 watermark"
        assert target < threshold

        await prompt_and_wait(runtime, session.id, "turn one")
        # The summary call is the *first* provider call of the turn: compaction
        # happened before the request, synchronously.
        assert provider.calls, "turn made no call"
        assert str(provider.calls[0][0]["content"]) == SUMMARY_SYSTEM
        assert len(provider.summary_calls) == 1
        turn_call = normal_calls(provider)[0]
        assert COMPACTION_HEADER in system_of(turn_call)
        assert "SUMMARY-MARKER-T1385" in system_of(turn_call)

        compacted = events_of_type(await runtime.store.events_since(0, 10_000), "context.compacted")
        assert len(compacted) == 1
        payload = compacted[0]["data"]
        # Units before: 60 seeded + the prompt that opened the turn = 61.
        assert payload["kept_units"] == 6
        assert payload["dropped_units"] == 55
        assert payload["floor"] == "msg_hist_0055"
        assert payload["mode"] == "auto"

        demand_after = await runtime.agent.estimate_context_chars(session.id)
        assert demand_after <= target, (
            f"compaction must leave headroom below the trigger: {demand_after} > {target}"
        )
        assert demand_after < demand_before - 80_000

        # The next three turns stay below the watermark: no new summary call, no
        # rewrite of summary/floor, and every request is an exact extension of
        # the previous one (the provider prefix cache hits).
        for index in range(3):
            await prompt_and_wait(runtime, session.id, f"turn {index + 2}")
        assert len(provider.summary_calls) == 1, "below the threshold no repeat summarisation"
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert meta["compaction"]["count"] == 1
        assert meta["compaction"]["floor"] == "msg_hist_0055"
        assert "SUMMARY-MARKER-T1385" in meta["compaction"]["summary"]
        assert meta["context"]["floor"] == "msg_hist_0055"

        calls = normal_calls(provider)
        assert len(calls) == 4
        fingerprints = {prefix_fingerprint(sent) for sent in calls}
        assert len(fingerprints) == 1, "the summary/floor changed on a non-compaction turn"
        for previous, current in zip(calls, calls[1:], strict=False):
            assert json.dumps(current[: len(previous)], sort_keys=True) == json.dumps(
                previous, sort_keys=True
            ), "a later request is not an extension of the previous prefix"

        contexts = await context_events(runtime, session.id)
        assert all(context["dropped_by_chars"] == 0 for context in contexts)
        assert all(context["window_moved"] is False for context in contexts[1:])
        assert contexts[-1]["window_start"] == "msg_hist_0055"
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 3) Nini-main long turn: no per-step char-trim slide
# ---------------------------------------------------------------------------


async def test_long_steered_turn_no_longer_slides_the_prefix_every_step(tmp_path):
    """30 tool steps that grow the request near 200k: only planned boundaries move.

    Mirrors the Nini-main shape: history sits above 70 % of the budget, a steer
    row makes the v1.3 path active, and every step adds ~4k of tool output. The
    old code dropped 1–5 oldest units on almost every step; the new code either
    compacts at the watermark (headroom) or trims once to the 70 % target.
    """
    script = [
        tool_turn(call("read", {"path": "grow.txt"}, id=f"call_{index}")) for index in range(30)
    ] + [text_turn("done")]
    provider = ScriptedProvider(script)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        max_iterations=1000,
        max_auto_continues=0,
        turn_budget_tokens=10_000_000,
        turn_budget_seconds=100_000.0,
    )
    (tmp_path / "ws" / "grow.txt").write_text(
        "\n".join("G" * 80 for _ in range(80)), encoding="utf-8"
    )
    try:
        session = await runtime.create_session("long-turn")
        for index in range(50):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"h{index:02d} " + "z" * 2845, index=index
            )
        # A consumed steer row from this turn group: activates the v1.3 path.
        await store_message(
            runtime.store,
            session.id,
            "user",
            "steer note",
            index=50,
            data={"steer_of": "msg_hist_0000", "steer_state": "consumed", "step": 1},
        )

        await prompt_and_wait(runtime, session.id, "keep going")

        calls = normal_calls(provider)
        assert len(calls) == 31, "30 tool steps plus the closing text step"
        contexts = await context_events(runtime, session.id)
        assert len(contexts) == 31

        compactions = events_of_type(
            await runtime.store.events_since(0, 100_000), "context.compacted"
        )
        assert 1 <= len(compactions) <= 3, f"unbounded compaction loop: {len(compactions)}"

        # No per-step char-trim sliding: the compaction headroom keeps every
        # request under the char budget (or at most one planned trims).
        char_trims = [
            index for index, context in enumerate(contexts) if context["dropped_by_chars"]
        ]
        assert char_trims == [], f"char budget trimmed on steps {char_trims}"
        assert all(context["trigger"] != "both" for context in contexts)

        fingerprints = [prefix_fingerprint(sent) for sent in calls]
        distinct = set(fingerprints)
        assert len(distinct) <= 1 + len(compactions), (
            f"prefix changed {len(distinct) - 1} times for {len(compactions)} compactions"
        )
        changes = [
            index
            for index in range(1, len(fingerprints))
            if fingerprints[index] != fingerprints[index - 1]
        ]
        assert len(changes) <= len(compactions), f"prefix moved on unplanned steps {changes}"
        # The last steps are stable after the final planned compaction boundary.
        assert len(fingerprints) - 1 - (changes[-1] if changes else 0) >= 3
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 3b) the v1.3 char-budget gate: trim only when actually over budget
# ---------------------------------------------------------------------------


async def test_v13_path_does_not_trim_below_the_hard_budget(tmp_path):
    """A steered request at 70–100 % of the budget must not drop anything."""
    script = [
        tool_turn(call("read", {"path": "small.txt"}, id=f"call_{index}")) for index in range(3)
    ] + [text_turn("done")]
    provider = ScriptedProvider(script)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env=AUTOCOMPACT_OFF_ENV,
        max_iterations=1000,
        max_auto_continues=0,
        turn_budget_tokens=10_000_000,
        turn_budget_seconds=100_000.0,
    )
    (tmp_path / "ws" / "small.txt").write_text("hello\n", encoding="utf-8")
    try:
        session = await runtime.create_session("below-budget")
        for index in range(49):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"h{index:02d} " + "z" * 2845, index=index
            )
        await store_message(
            runtime.store,
            session.id,
            "user",
            "steer note",
            index=49,
            data={"steer_of": "msg_hist_0000", "steer_state": "consumed", "step": 1},
        )

        await prompt_and_wait(runtime, session.id, "go")

        contexts = await context_events(runtime, session.id)
        assert len(contexts) == 4
        assert all(context["chars"] < 200_000 for context in contexts)
        assert all(context["dropped_by_chars"] == 0 for context in contexts), (
            "char budget trimmed although the request was under the hard budget"
        )
        assert all(context["window_moved"] is False for context in contexts)
        assert all(context["trigger"] == "none" for context in contexts)
        calls = normal_calls(provider)
        assert len({prefix_fingerprint(sent) for sent in calls}) == 1
        assert {context["window_start"] for context in contexts} == {"msg_hist_0000"}
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 4) compaction failure / timeout: safe degradation, one attempt per turn
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "error",
    [RuntimeError("summary gateway is down"), TimeoutError("summary call timed out")],
)
async def test_failed_compaction_degrades_to_char_trim_and_keeps_messages(tmp_path, error):
    script = [
        tool_turn(call("read", {"path": "small.txt"}, id=f"call_{index}")) for index in range(2)
    ] + [text_turn("done")]
    provider = FailingSummaryProvider(script, error=error)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env={**AUTOCOMPACT_ENV, "NINI_COMPACT_RETRY_ATTEMPTS": "1"},
        context_chars=20_000,
        tool_output_chars=1_000,
        max_iterations=100,
        max_auto_continues=0,
        turn_budget_tokens=10_000_000,
        turn_budget_seconds=100_000.0,
    )
    (tmp_path / "ws" / "small.txt").write_text("hello\n", encoding="utf-8")
    try:
        session = await runtime.create_session("failure")
        for index in range(30):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"h{index:02d} " + "z" * 795, index=index
            )
        stored_before = len(provider.calls)

        await prompt_and_wait(runtime, session.id, "go")

        # 2026-12-31: a failed pre-request compaction is retried on later steps
        # (backoff is 0 here) up to 3 failures in the turn, then blocked; each
        # step spends one summary attempt per window (`NINI_COMPACT_RETRY_ATTEMPTS=1`,
        # and each attempt tries the full window plus the degraded sub-window).
        # Three loop tops (two tool rounds + the closing round) -> 3 * 2 = 6.
        assert provider.summary_attempts == 6
        assert provider.calls, "turn made no call"
        assert str(provider.calls[0][0]["content"]) == SUMMARY_SYSTEM
        calls = normal_calls(provider)
        assert len(calls) == 3

        events = await runtime.store.events_since(0, 100_000)
        skipped = events_of_type(events, "context.compact_skipped")
        assert len(skipped) == 3
        assert all(item["data"]["reason"] == "failed" for item in skipped)
        assert not events_of_type(events, "context.compacted")

        # All-or-nothing: no compaction state written, every stored message stays.
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert "compaction" not in meta
        rows = await runtime.store.list_messages(session.id, limit=200)
        assert len(rows) >= 30, "compaction failure must not delete stored messages"

        # The old char-trim safety valve still bounds every request.
        for sent in calls:
            total = sum(message_chars(message) for message in sent)
            assert total <= 20_000, "request escaped the char budget safety valve"
        contexts = await context_events(runtime, session.id)
        assert contexts
        assert contexts[0]["dropped_by_chars"] > 0, "the char safety valve must fire"
        assert all(context["chars"] <= 20_000 for context in contexts)
        # The trim happened once in one chunk; later steps extend the prefix.
        trims = [index for index, context in enumerate(contexts) if context["dropped_by_chars"]]
        assert len(trims) == 1, f"char trim repeated on {trims}"
        assert contexts[-1]["window_start"] == contexts[0]["window_start"]
        for previous, current in zip(calls, calls[1:], strict=False):
            assert json.dumps(current[: len(previous)], sort_keys=True) == json.dumps(
                previous, sort_keys=True
            )
        assert len(provider.calls) > stored_before
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 5) manual /compact compatibility
# ---------------------------------------------------------------------------


async def test_manual_compact_keeps_events_and_advances_the_floor(tmp_path):
    provider = ScriptedProvider()
    runtime, _ = await make_runtime(tmp_path, provider)
    try:
        session = await runtime.create_session("manual-compat")
        for index in range(20):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(runtime.store, session.id, role, f"history {index}", index=index)

        result = await runtime.compact(session.id, keep=6)
        assert result["count"] == 1
        assert result["mode"] == "manual"
        assert result["floor"] == "msg_hist_0014"

        events = await runtime.store.events_since(0, 10_000)
        compacted = events_of_type(events, "context.compacted")
        assert len(compacted) == 1
        assert compacted[0]["data"]["floor"] == "msg_hist_0014"

        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert "SUMMARY-MARKER-T1385" in meta["compaction"]["summary"]
        assert meta["context"]["floor"] == "msg_hist_0014", "manual compaction must not clear it"

        # Next turn uses the summary; a following turn keeps the same prefix and
        # triggers no further summarisation.
        await prompt_and_wait(runtime, session.id, "carry on")
        await prompt_and_wait(runtime, session.id, "and on")
        assert len(provider.summary_calls) == 1
        calls = normal_calls(provider)
        assert len(calls) == 2
        assert COMPACTION_HEADER in system_of(calls[0])
        assert "SUMMARY-MARKER-T1385" in system_of(calls[0])
        assert prefix_fingerprint(calls[0]) == prefix_fingerprint(calls[1])
        assert "history 14" in json.dumps(calls[0])
        assert "history 13" not in json.dumps(calls[0])
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# 6) 2026-12-31 stop-loss: summary retry, provider fallback, smaller window
# ---------------------------------------------------------------------------


class FlakySummaryProvider(ScriptedProvider):
    """Summary calls fail with a transport error the first *failures* times."""

    def __init__(self, turns: list[list] | None = None, *, failures: int = 2) -> None:
        super().__init__(turns)
        self.failures = int(failures)
        self.summary_attempts = 0

    async def stream(self, messages, tools=None, *, model=None):
        system = str(messages[0].get("content") or "") if messages else ""
        if system == SUMMARY_SYSTEM:
            self.summary_attempts += 1
            self.calls.append([dict(message) for message in messages])
            if self.summary_attempts <= self.failures:
                raise RuntimeError("provider_error: 503 模型服务返回 503")
            self.summary_calls.append([dict(message) for message in messages])
            yield TextDelta(text=SUMMARY_TEXT)
            yield Done(usage=Usage(input_tokens=120, output_tokens=40))
            return
        async for event in super().stream(messages, tools, model=model):
            yield event


class SizeSensitiveSummaryProvider(ScriptedProvider):
    """Summary calls fail while the dropped window renders more than *max_units*."""

    def __init__(self, max_units: int) -> None:
        super().__init__()
        self.max_units = int(max_units)
        self.summary_attempts = 0

    async def stream(self, messages, tools=None, *, model=None):
        system = str(messages[0].get("content") or "") if messages else ""
        if system == SUMMARY_SYSTEM:
            self.summary_attempts += 1
            prompt = str(messages[1].get("content") or "")
            units = prompt.count("[user]") + prompt.count("[assistant]")
            if units > self.max_units:
                raise RuntimeError("provider_error: 503 模型服务返回 503")
            self.summary_calls.append([dict(message) for message in messages])
            yield TextDelta(text=SUMMARY_TEXT)
            yield Done(usage=Usage(input_tokens=120, output_tokens=40))
            return
        async for event in super().stream(messages, tools, model=model):
            yield event


async def test_summary_provider_is_retried_until_it_succeeds(tmp_path):
    """2026-12-31: first two summary calls throw 503, third succeeds."""
    provider = FlakySummaryProvider(failures=2)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env={**AUTOCOMPACT_ENV, "NINI_COMPACT_RETRY_ATTEMPTS": "3"},
    )
    try:
        session = await runtime.create_session("retry-summary")
        for index in range(20):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(runtime.store, session.id, role, f"history {index}", index=index)

        result = await runtime.agent.auto_compact_once(session.id)
        assert result["status"] == "compacted"
        assert provider.summary_attempts == 3, "two failures then one success"
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert "SUMMARY-MARKER-T1385" in meta["compaction"]["summary"]
        assert meta["compaction"]["count"] == 1
    finally:
        await runtime.stop()


async def test_summary_falls_back_to_default_provider_when_routed_provider_fails(tmp_path):
    """The routed provider exhausts its retries, then the default provider wins."""
    default_provider = ScriptedProvider()
    runtime, _ = await make_runtime(
        tmp_path,
        default_provider,
        env={**AUTOCOMPACT_ENV, "NINI_COMPACT_RETRY_ATTEMPTS": "2"},
    )
    failing = FailingSummaryProvider()
    try:
        runtime.agent.provider_router = lambda _stored_model=None: failing
        session = await runtime.create_session("fallback-summary")
        for index in range(20):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(runtime.store, session.id, role, f"history {index}", index=index)

        result = await runtime.agent.auto_compact_once(session.id)
        assert result["status"] == "compacted"
        assert failing.summary_attempts == 2, "routed provider gets its bounded attempts"
        assert len(default_provider.summary_calls) == 1, "default provider handled the summary"
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert "SUMMARY-MARKER-T1385" in meta["compaction"]["summary"]
    finally:
        await runtime.stop()


async def test_summary_degrades_to_a_smaller_window_once_when_large_window_fails(tmp_path):
    """A failed large-window summary retries once with the first half of units."""
    provider = SizeSensitiveSummaryProvider(max_units=8)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env={**AUTOCOMPACT_ENV, "NINI_COMPACT_RETRY_ATTEMPTS": "1"},
    )
    try:
        session = await runtime.create_session("degrade-window")
        for index in range(20):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(runtime.store, session.id, role, f"history {index}", index=index)

        # keep=6 -> 14 units would be folded; 14 > 8 fails, the degraded
        # 7-unit sub-window succeeds and only advances the floor past those 7.
        result = await runtime.agent.auto_compact_once(session.id, keep=6)
        assert result["status"] == "compacted"
        assert provider.summary_attempts == 2, "one failed large window + one smaller retry"
        assert result["dropped_units"] == 7
        assert result["floor"] == "msg_hist_0007"
        assert result["kept_units"] == 13
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert meta["compaction"]["floor"] == "msg_hist_0007"
        assert meta["context"]["floor"] == "msg_hist_0007"
    finally:
        await runtime.stop()


async def test_pre_request_compaction_retries_after_backoff_and_succeeds(tmp_path):
    """First pre-request compaction fails, a later step retries and compacts."""
    script = [
        tool_turn(call("read", {"path": "small.txt"}, id=f"call_{index}")) for index in range(2)
    ] + [text_turn("done")]
    provider = FlakySummaryProvider(script, failures=2)
    runtime, _ = await make_runtime(
        tmp_path,
        provider,
        env={
            **AUTOCOMPACT_ENV,
            "NINI_COMPACT_RETRY_ATTEMPTS": "1",
            "NINI_COMPACT_RETRY_BACKOFF_S": "0",
        },
        context_chars=20_000,
        tool_output_chars=1_000,
        max_iterations=100,
        max_auto_continues=0,
        turn_budget_tokens=10_000_000,
        turn_budget_seconds=100_000.0,
    )
    (tmp_path / "ws" / "small.txt").write_text("hello\n", encoding="utf-8")
    try:
        session = await runtime.create_session("retry-precompact")
        for index in range(30):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(
                runtime.store, session.id, role, f"h{index:02d} " + "z" * 795, index=index
            )

        await prompt_and_wait(runtime, session.id, "go")

        # Step 1 fails on both the full window and its degraded sub-window
        # (2 attempts); a later step retries and succeeds (>= 3 attempts).
        assert provider.summary_attempts >= 3
        assert provider.summary_attempts < 10, "retries are bounded"
        events = await runtime.store.events_since(0, 100_000)
        assert events_of_type(events, "context.compacted"), "later step must compact"
        skipped = events_of_type(events, "context.compact_skipped")
        assert skipped and skipped[0]["data"]["reason"] == "failed"
        meta = metadata_of_row(await runtime.store.get_session(session.id))
        assert "SUMMARY-MARKER-T1385" in meta["compaction"]["summary"]
        assert meta["compaction"]["floor"] is not None
        assert COMPACTION_HEADER in system_of(normal_calls(provider)[-1])
    finally:
        await runtime.stop()
