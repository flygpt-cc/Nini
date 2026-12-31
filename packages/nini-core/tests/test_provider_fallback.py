"""2026-12-31 stop-loss: configured provider/model fallback.

The production default gateway intermittently answers ``503``. These tests pin
the fallback contract:

* a retryable provider error **before any content** switches to the configured
  ``fallback_model`` once, announces ``provider.retried{reason=provider_fallback}``
  and lets the turn complete on the fallback's text/tool calls;
* a failure after content already streamed never switches (no duplicated text);
* an empty / same-provider-model fallback does not wrap the stream at all;
* ``_summarize`` adds the fallback provider as a deduped candidate plan;
* ``fallback_model`` is parsed from the argument > ``NINI_FALLBACK_MODEL`` and
  exposed on the runtime / agent / ``info()``.
"""

from __future__ import annotations

import pytest
from core_helpers import event_data, event_type, wait_until
from nini_core import (
    CompactFailed,
    Done,
    ErrorEvent,
    Retried,
    SqliteRuntime,
    TextDelta,
    Usage,
    call,
    text_turn,
    tool_turn,
)
from nini_core.autocompact import SUMMARY_SYSTEM
from nini_core.provider_fallback import stream_with_fallback
from nini_core.runtime import resolve_fallback_model

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash", "note"}


class ScriptedProvider:
    """Records every request; can answer, fail with an ``ErrorEvent`` or raise."""

    name = "scripted"

    def __init__(
        self,
        turns: list[list] | None = None,
        *,
        model: str = "echo",
        provider_id: str | None = None,
        fail: ErrorEvent | None = None,
        raise_exc: BaseException | None = None,
    ) -> None:
        self.model = model
        if provider_id is not None:
            self.provider_id = provider_id
        self.turns = list(turns or [])
        self.fail = fail
        self.raise_exc = raise_exc
        self.requests: list[dict] = []

    async def stream(self, messages, tools=None, *, model=None):
        self.requests.append(
            {
                "messages": [dict(message) for message in messages],
                "tools": tools,
                "model": model,
            }
        )
        if self.raise_exc is not None:
            raise self.raise_exc
        if self.fail is not None:
            yield self.fail
            return
        if self.turns:
            events = self.turns.pop(0)
        else:
            events = text_turn("ack")
        for event in events:
            yield event


class SummaryScripted(ScriptedProvider):
    """Answers summary calls (optionally failing) while normal turns still work."""

    def __init__(
        self,
        *,
        fail_summary: bool = False,
        summary_text: str = "## 目标\n- FALLBACK-SUMMARY\n",
        **kwargs,
    ) -> None:
        super().__init__(**kwargs)
        self.fail_summary = fail_summary
        self.summary_text = summary_text
        self.summary_calls: list[dict] = []
        self.summary_attempts = 0

    async def stream(self, messages, tools=None, *, model=None):
        system = str(messages[0].get("content") or "") if messages else ""
        if system == SUMMARY_SYSTEM:
            self.summary_attempts += 1
            self.summary_calls.append(
                {"messages": [dict(message) for message in messages], "model": model}
            )
            if self.fail_summary:
                raise RuntimeError("provider_error: 503 模型服务返回 503")
            yield TextDelta(text=self.summary_text)
            yield Done(usage=Usage(input_tokens=120, output_tokens=40))
            return
        async for event in super().stream(messages, tools, model=model):
            yield event


async def make_runtime(tmp_path, provider, *, fallback_model=None, env=None, **kwargs):
    workspace = tmp_path / "ws"
    workspace.mkdir(parents=True, exist_ok=True)
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=workspace,
        provider=provider,
        auto_allow=AUTO_ALL,
        env=env or {},
        fallback_model=fallback_model,
        **kwargs,
    )
    await runtime.start()
    return runtime


async def store_message(store, session: str, role: str, content: str, *, index: int) -> None:
    message = {
        "id": f"msg_hist_{index:04d}",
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


# ---------------------------------------------------------------------------
# normal call fallback
# ---------------------------------------------------------------------------


async def test_primary_pre_content_503_switches_to_fallback_text(tmp_path):
    primary = ScriptedProvider(fail=ErrorEvent(code="provider_error", message="模型服务返回 503"))
    fallback = ScriptedProvider(
        turns=[text_turn("fallback answer")], model="alt-model", provider_id="fb"
    )
    runtime = await make_runtime(tmp_path, primary, fallback_model="fb/alt")
    runtime.agent.provider_router = lambda ref: fallback if ref == "fb/alt" else None
    try:
        session = await runtime.create_session("fallback-text")
        await runtime.prompt(session.id, "hello")
        await wait_until(lambda: not runtime.agent.is_running(session.id))

        assert len(primary.requests) == 1
        assert len(fallback.requests) == 1
        assert fallback.requests[0]["messages"] == primary.requests[0]["messages"]
        assert fallback.requests[0]["tools"] == primary.requests[0]["tools"]
        assert fallback.requests[0]["model"] == "alt-model"

        messages = await runtime.list_messages(session.id)
        assert messages[-1].content == "fallback answer"
        events = await runtime.replay(0)
        retried = [item for item in events if event_type(item) == "provider.retried"]
        assert event_data(retried[-1]) == {"attempt": 1, "reason": "provider_fallback"}
        finished = [item for item in events if event_type(item) == "turn.finished"][-1]
        assert event_data(finished)["reason"] == "completed"
    finally:
        await runtime.stop()


async def test_fallback_tool_call_runs_and_turn_completes(tmp_path):
    primary = ScriptedProvider(fail=ErrorEvent(code="provider_error", message="模型服务返回 503"))
    fallback = ScriptedProvider(
        turns=[
            tool_turn(call("bash", {"command": "echo fb-ran"})),
            text_turn("finished on fallback"),
        ],
        model="alt-model",
        provider_id="fb",
    )
    runtime = await make_runtime(tmp_path, primary, fallback_model="fb/alt")
    runtime.agent.provider_router = lambda ref: fallback if ref == "fb/alt" else None
    try:
        session = await runtime.create_session("fallback-tool")
        await runtime.prompt(session.id, "run it")
        await wait_until(lambda: not runtime.agent.is_running(session.id))

        assert len(primary.requests) == 2, "each round tries primary first and fails"
        assert len(fallback.requests) == 2, "fallback handled the tool round and the answer"
        messages = await runtime.list_messages(session.id)
        assert messages[-1].content == "finished on fallback"
        second_round = fallback.requests[1]["messages"]
        assert any("fb-ran" in str(message.get("content") or "") for message in second_round), (
            "the bash tool call requested by the fallback ran and its output went back"
        )
        events = await runtime.replay(0)
        finished = [item for item in events if event_type(item) == "turn.finished"][-1]
        assert event_data(finished)["reason"] == "completed"
    finally:
        await runtime.stop()


async def test_primary_error_after_text_delta_never_switches(tmp_path):
    error = ErrorEvent(
        code="stream_interrupted",
        message="模型输出中途连接中断，可重试本条消息",
        partial=True,
    )
    primary = ScriptedProvider(turns=[[TextDelta("hel"), error]])
    fallback = ScriptedProvider(
        turns=[text_turn("must not be used")], model="alt-model", provider_id="fb"
    )
    runtime = await make_runtime(tmp_path, primary, fallback_model="fb/alt")
    runtime.agent.provider_router = lambda ref: fallback if ref == "fb/alt" else None
    try:
        session = await runtime.create_session("partial")
        await runtime.prompt(session.id, "hi")
        await wait_until(lambda: not runtime.agent.is_running(session.id))

        assert fallback.requests == [], "a partial answer must never be replayed"
        messages = await runtime.list_messages(session.id)
        assistant = messages[-1]
        assert assistant.content == "hel"
        assert assistant.data.get("partial") is True
        events = await runtime.replay(0)
        assert not any(event_type(item) == "provider.retried" for item in events)
        failure = [item for item in events if event_type(item) == "error"][-1]
        assert event_data(failure)["code"] == "stream_interrupted"
        assert event_data(failure)["partial"] is True
    finally:
        await runtime.stop()


async def test_stream_wrapper_does_not_switch_after_content_without_partial_flag():
    primary = ScriptedProvider(
        turns=[[TextDelta("hi"), ErrorEvent(code="provider_error", message="503")]]
    )
    fallback = ScriptedProvider(turns=[text_turn("nope")], model="alt", provider_id="fb")
    events = [
        event
        async for event in stream_with_fallback(
            primary, fallback, "alt", [{"role": "user", "content": "hi"}], [], model=None
        )
    ]
    assert [type(event).__name__ for event in events] == ["TextDelta", "ErrorEvent"]
    assert fallback.requests == []
    assert not any(isinstance(event, Retried) for event in events)


async def test_stream_wrapper_switches_on_exception_before_content(tmp_path):
    primary = ScriptedProvider(raise_exc=RuntimeError("503 upstream"))
    fallback = ScriptedProvider(turns=[text_turn("answered")], model="alt", provider_id="fb")
    events = [
        event
        async for event in stream_with_fallback(
            primary, fallback, "alt", [{"role": "user", "content": "hi"}], [], model=None
        )
    ]
    assert [type(event).__name__ for event in events] == [
        "Retried",
        "TextDelta",
        "Done",
    ]
    assert events[0].reason == "provider_fallback"
    assert fallback.requests[0]["model"] == "alt"


async def test_fallback_disabled_when_empty(tmp_path):
    primary = ScriptedProvider(fail=ErrorEvent(code="provider_error", message="503"))
    fallback = ScriptedProvider(turns=[text_turn("nope")], model="alt", provider_id="fb")
    runtime = await make_runtime(tmp_path, primary, fallback_model=None)
    runtime.agent.provider_router = lambda ref: fallback if ref == "fb/alt" else None
    try:
        assert runtime.fallback_model is None
        assert runtime.agent.fallback_model is None
        session = await runtime.create_session("no-fallback")
        await runtime.prompt(session.id, "hi")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        assert fallback.requests == []
        events = await runtime.replay(0)
        failure = [item for item in events if event_type(item) == "error"][-1]
        assert event_data(failure)["code"] == "provider_error"
    finally:
        await runtime.stop()


async def test_fallback_disabled_when_it_resolves_to_the_primary(tmp_path):
    primary = ScriptedProvider(fail=ErrorEvent(code="provider_error", message="503"), model="echo")
    primary.provider_id = "pa"
    runtime = await make_runtime(tmp_path, primary, fallback_model="pa/echo")
    runtime.agent.provider_router = lambda ref: primary if ref == "pa/echo" else None
    try:
        session = await runtime.create_session("same-provider")
        await runtime.prompt(session.id, "hi")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        assert len(primary.requests) == 1, "a provider must never fall back to itself"
        events = await runtime.replay(0)
        assert not any(event_type(item) == "provider.retried" for item in events)
        failure = [item for item in events if event_type(item) == "error"][-1]
        assert event_data(failure)["code"] == "provider_error"
    finally:
        await runtime.stop()


async def test_fallback_disabled_when_unresolvable(tmp_path):
    primary = ScriptedProvider(fail=ErrorEvent(code="provider_error", message="503"))
    runtime = await make_runtime(tmp_path, primary, fallback_model="ghost/model")
    try:
        session = await runtime.create_session("unresolvable")
        await runtime.prompt(session.id, "hi")
        await wait_until(lambda: not runtime.agent.is_running(session.id))
        events = await runtime.replay(0)
        assert not any(event_type(item) == "provider.retried" for item in events)
        failure = [item for item in events if event_type(item) == "error"][-1]
        assert event_data(failure)["code"] == "provider_error"
    finally:
        await runtime.stop()


# ---------------------------------------------------------------------------
# config plumbing (core runtime / agent)
# ---------------------------------------------------------------------------


async def test_runtime_and_agent_read_fallback_model_from_env(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "  fb/alt  ")
    runtime = await make_runtime(tmp_path, ScriptedProvider())
    try:
        assert runtime.fallback_model == "fb/alt"
        assert runtime.agent.fallback_model == "fb/alt"
        assert runtime.info()["fallback_model"] == "fb/alt"
    finally:
        await runtime.stop()


async def test_runtime_fallback_model_argument_wins_over_env(tmp_path, monkeypatch):
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "fb/alt")
    runtime = await make_runtime(tmp_path, ScriptedProvider(), fallback_model="arg/only")
    try:
        assert runtime.fallback_model == "arg/only"
        assert runtime.agent.fallback_model == "arg/only"
    finally:
        await runtime.stop()


async def test_resolve_fallback_model_blank_is_none(monkeypatch):
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "fb/alt")
    assert resolve_fallback_model(None) == "fb/alt"
    assert resolve_fallback_model("other/x") == "other/x"
    assert resolve_fallback_model("   ") is None
    monkeypatch.setenv("NINI_FALLBACK_MODEL", "   ")
    assert resolve_fallback_model() is None
    monkeypatch.delenv("NINI_FALLBACK_MODEL", raising=False)
    assert resolve_fallback_model() is None
    assert resolve_fallback_model(None) is None


# ---------------------------------------------------------------------------
# _summarize fallback candidate
# ---------------------------------------------------------------------------


COMPACT_ENV = {
    "NINI_AUTOCONTEXT": "1",
    "NINI_COMPACT_TRIGGER_RATIO": "0.5",
    "NINI_COMPACT_RETRY_DELAY_S": "0",
    "NINI_COMPACT_RETRY_BACKOFF_S": "0",
    "NINI_COMPACT_RETRY_ATTEMPTS": "2",
}


async def test_summarize_uses_fallback_model_after_primary_attempts(tmp_path):
    primary = SummaryScripted(fail_summary=True, model="echo")
    fallback = SummaryScripted(
        summary_text="## 目标\n- FALLBACK-SUMMARY\n", model="alt", provider_id="fb"
    )
    runtime = await make_runtime(tmp_path, primary, fallback_model="fb/alt", env=COMPACT_ENV)
    runtime.agent.provider_router = lambda ref: fallback if ref == "fb/alt" else None
    try:
        session = await runtime.create_session("fallback-summary")
        for index in range(20):
            role = "user" if index % 2 == 0 else "assistant"
            await store_message(runtime.store, session.id, role, f"history {index}", index=index)

        result = await runtime.agent.auto_compact_once(session.id)
        assert result["status"] == "compacted"
        assert primary.summary_attempts == 2, "primary keeps its bounded attempts"
        assert len(fallback.summary_calls) == 1, "fallback_model handled the summary"
        assert fallback.summary_calls[0]["model"] == "alt"
    finally:
        await runtime.stop()


async def test_summarize_dedupes_fallback_model_resolving_to_primary(tmp_path):
    primary = SummaryScripted(fail_summary=True, model="echo")
    runtime = await make_runtime(tmp_path, primary, fallback_model="fb/alt", env=COMPACT_ENV)
    runtime.agent.provider_router = lambda ref: primary if ref == "fb/alt" else None
    try:
        session = await runtime.create_session("dedup-summary")
        with pytest.raises(CompactFailed):
            await runtime.agent._summarize(session.id, {"model": None}, "prompt")  # noqa: SLF001
        assert primary.summary_attempts == 2, "deduped: one plan × 2 attempts, not two plans"
    finally:
        await runtime.stop()
