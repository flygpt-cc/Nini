"""Providers: scripted echo + OpenAI-compatible SSE parsing (mocked, never network)."""

from __future__ import annotations

import json

import httpx
import pytest
from nini_core.provider import (
    Done,
    EchoProvider,
    ErrorEvent,
    OpenAICompatProvider,
    TextDelta,
    ToolCallDelta,
    call,
    text_turn,
    tool_turn,
)

pytestmark = pytest.mark.asyncio


async def test_echo_default_echoes_last_user_message():
    provider = EchoProvider()
    events = [
        event async for event in provider.stream([{"role": "user", "content": "hello world"}])
    ]
    text = "".join(event.text for event in events if isinstance(event, TextDelta))
    assert text == "hello world"
    assert isinstance(events[-1], Done)
    assert provider.calls[0][0]["content"] == "hello world"


async def test_echo_script_turns_are_consumed_in_order():
    provider = EchoProvider([text_turn("first"), text_turn("second")])
    first = [event async for event in provider.stream([{"role": "user", "content": "x"}])]
    second = [event async for event in provider.stream([{"role": "user", "content": "x"}])]
    assert "".join(e.text for e in first if isinstance(e, TextDelta)) == "first"
    assert "".join(e.text for e in second if isinstance(e, TextDelta)) == "second"


async def test_echo_tool_turn_assembles_tool_calls():
    provider = EchoProvider(
        [tool_turn(call("write", {"path": "a.txt", "content": "x"}), text="working")]
    )
    events = [event async for event in provider.stream([{"role": "user", "content": "x"}])]
    text = "".join(e.text for e in events if isinstance(e, TextDelta))
    assert text == "working"
    assert any(isinstance(e, ToolCallDelta) for e in events)
    done = events[-1]
    assert isinstance(done, Done)
    assert [(c.name, c.arguments) for c in done.tool_calls] == [
        ("write", {"path": "a.txt", "content": "x"})
    ]


SSE_BODY = "\n\n".join(
    [
        'data: {"choices":[{"delta":{"role":"assistant","content":"Hel"}}]}',
        'data: {"choices":[{"delta":{"content":"lo"}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1",'
        '"function":{"name":"write","arguments":"{\\"path\\":"}}]}}]}',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,'
        '"function":{"arguments":" \\"a.txt\\"}"}}]},"finish_reason":"tool_calls"}]}',
        'data: {"choices":[],"usage":{"prompt_tokens":7,"completion_tokens":3}}',
        "data: [DONE]",
    ]
)


async def test_openai_sse_text_and_tool_call_assembly(respx_mock):
    route = respx_mock.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(
            200, text=SSE_BODY, headers={"content-type": "text/event-stream"}
        )
    )
    provider = OpenAICompatProvider(base_url="https://api.test/v1", api_key="secret", model="m")
    tools = [{"type": "function", "function": {"name": "write", "parameters": {}}}]
    events = [
        event
        async for event in provider.stream(
            [{"role": "user", "content": "hi"}], tools, model="override"
        )
    ]

    text = "".join(e.text for e in events if isinstance(e, TextDelta))
    assert text == "Hello"
    done = events[-1]
    assert isinstance(done, Done)
    assert done.usage.input_tokens == 7
    assert done.usage.output_tokens == 3
    assert done.finish_reason == "tool_calls"
    assert len(done.tool_calls) == 1
    tool_call = done.tool_calls[0]
    assert (tool_call.id, tool_call.name, tool_call.arguments) == (
        "call_1",
        "write",
        {"path": "a.txt"},
    )

    request = route.calls[0].request
    assert request.headers["authorization"] == "Bearer secret"
    body = json.loads(request.content)
    assert body["model"] == "override"
    assert body["stream"] is True
    assert body["tools"] == tools
    await provider.aclose()


async def test_openai_http_error_becomes_error_event(respx_mock):
    respx_mock.post("https://api.test/v1/chat/completions").mock(
        return_value=httpx.Response(401, text="invalid api key")
    )
    provider = OpenAICompatProvider(base_url="https://api.test/v1", api_key="bad", model="m")
    events = [event async for event in provider.stream([{"role": "user", "content": "hi"}])]
    assert len(events) == 1
    assert isinstance(events[0], ErrorEvent)
    assert events[0].code == "http_401"
    await provider.aclose()


async def test_openai_reads_configuration_from_env(monkeypatch):
    monkeypatch.setenv("NINI_BASE_URL", "https://env.test/v1/")
    monkeypatch.setenv("NINI_API_KEY", "env-key")
    monkeypatch.setenv("NINI_MODEL", "env-model")
    provider = OpenAICompatProvider()
    assert provider.base_url == "https://env.test/v1"
    assert provider.api_key == "env-key"
    assert provider.model == "env-model"
