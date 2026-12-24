"""A stream that dies *before* the first token is safe to restart; one that dies
*after* a token is not.

The reported defect (2026-12-07): the user's proxy chain closed the connection
mid-body and the gateway replayed a perfectly good answer on a direct retest —

    http_error: RemoteProtocolError: peer closed connection without sending
    complete message body (incomplete chunked read)

but the turn was declared dead because `OpenAICompatProvider.stream()` mapped
every transport error to one opaque `http_error` and never retried. These tests
pin the two rules that make a retry correct and one that makes it readable:

* **before the first delta** → restart once (`NINI_STREAM_RETRIES`, default 1),
  announce it as `Retried(attempt, reason)`, never duplicate text;
* **after the first delta** → never restart (the same sentence would appear
  twice); fail with `stream_interrupted{partial=True}` and keep what arrived;
* HTTP statuses keep their meaning, with `429/502/503/504` retried once and the
  documented codes (`auth_error` / `rate_limited` / `provider_error`).

`httpx` itself is replaced by a scripted fake client: these tests must never
touch the network, and a real mid-body break cannot be produced by `respx`.
"""

from __future__ import annotations

import json
from typing import Any

import httpx
import pytest
from core_helpers import event_data, event_seq, event_type, wait_until
from nini_core import Done, ErrorEvent, OpenAICompatProvider, Retried, SqliteRuntime, TextDelta

pytestmark = pytest.mark.asyncio

AUTO_ALL = {"read", "grep", "glob", "write", "edit", "bash"}


# -- scripted httpx ---------------------------------------------------------


def sse(content: str) -> str:
    return "data: " + json.dumps({"choices": [{"delta": {"content": content}}]})


DONE_LINE = "data: [DONE]"


class FakeResponse:
    """Just enough of ``httpx.Response`` for the SSE reader."""

    def __init__(
        self,
        *,
        status: int = 200,
        lines: list[str] | None = None,
        error: BaseException | None = None,
        body: bytes = b"",
    ) -> None:
        self.status_code = status
        self._lines = list(lines or [])
        self._error = error
        self._body = body

    async def aiter_lines(self) -> Any:
        for line in self._lines:
            yield line
        if self._error is not None:
            raise self._error

    async def aread(self) -> bytes:
        return self._body


class FakeStream:
    def __init__(
        self, *, response: FakeResponse | None = None, error: BaseException | None = None
    ) -> None:
        self._response = response
        self._error = error

    async def __aenter__(self) -> FakeResponse:
        if self._error is not None:
            raise self._error
        assert self._response is not None
        return self._response

    async def __aexit__(self, *exc: object) -> bool:
        return False


class FakeClient:
    """One scripted step per request; the last step repeats if the script is short."""

    def __init__(self, *steps: FakeResponse | BaseException) -> None:
        assert steps
        self.steps = list(steps)
        self.calls = 0

    def stream(self, method: str, url: str, **kwargs: Any) -> FakeStream:
        step = self.steps[min(self.calls, len(self.steps) - 1)]
        self.calls += 1
        if isinstance(step, BaseException):
            return FakeStream(error=step)
        return FakeStream(response=step)


def ok(content: str) -> FakeResponse:
    return FakeResponse(lines=[sse(content), DONE_LINE])


def provider(client: FakeClient, **kwargs: Any) -> OpenAICompatProvider:
    # ``retry_delay=0`` keeps the 300 ms backoff out of the test wall clock; the
    # default itself is pinned by `test_the_default_retry_delay_is_300ms`.
    return OpenAICompatProvider(
        base_url="https://api.test/v1",
        api_key="k",
        model="m",
        client=client,  # type: ignore[arg-type]
        retry_delay=0,
        **kwargs,
    )


def text_of(events: list[Any]) -> str:
    return "".join(event.text for event in events if isinstance(event, TextDelta))


# -- 1. retry before the first delta ---------------------------------------


async def test_a_dead_stream_before_the_first_delta_is_retried_once():
    client = FakeClient(
        httpx.RemoteProtocolError("peer closed connection without sending complete message body"),
        ok("hello"),
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2, "exactly one restart"
    assert text_of(events) == "hello"
    retried = [event for event in events if isinstance(event, Retried)]
    assert [(item.attempt, item.reason) for item in retried] == [(1, "RemoteProtocolError")]
    # The restart is announced *before* any content, never after.
    assert events.index(retried[0]) < next(
        index for index, event in enumerate(events) if isinstance(event, TextDelta)
    )
    assert isinstance(events[-1], Done)


async def test_the_default_retry_delay_is_300ms():
    provider_ = OpenAICompatProvider(base_url="https://api.test/v1", api_key="k", model="m")
    assert provider_.retry_delay == pytest.approx(0.3)


# -- 2. bounded: two failures in a row stop at two requests ----------------


async def test_two_failures_before_the_first_delta_give_stream_interrupted():
    client = FakeClient(
        httpx.RemoteProtocolError("incomplete chunked read"),
        httpx.RemoteProtocolError("incomplete chunked read"),
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2, "NINI_STREAM_RETRIES=1 must not become an infinite loop"
    assert [type(event).__name__ for event in events] == ["Retried", "ErrorEvent"]
    failure = events[-1]
    assert isinstance(failure, ErrorEvent)
    assert failure.code == "stream_interrupted"
    assert failure.partial is False
    assert "RemoteProtocolError" in failure.detail


# -- 3. a delta already reached the caller: never retry --------------------


async def test_a_stream_that_dies_after_a_delta_is_never_retried():
    client = FakeClient(
        FakeResponse(
            lines=[sse("hel")],
            error=httpx.RemoteProtocolError("peer closed connection mid-body"),
        )
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1, "a restart here would print 'hel' twice"
    assert text_of(events) == "hel", "what already streamed is kept"
    failure = events[-1]
    assert isinstance(failure, ErrorEvent)
    assert failure.code == "stream_interrupted"
    assert failure.partial is True
    assert "模型输出中途连接中断" in failure.message


# -- 4-6. HTTP statuses keep their meaning --------------------------------


async def test_401_is_auth_error_and_is_not_retried():
    client = FakeClient(FakeResponse(status=401, body=b"invalid api key"))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1
    assert isinstance(events[-1], ErrorEvent)
    assert events[-1].code == "auth_error"
    assert events[-1].message == "模型服务拒绝了这把 key"
    assert events[-1].detail == "invalid api key"


async def test_429_is_retried_once_then_reported_as_rate_limited():
    client = FakeClient(
        FakeResponse(status=429, body=b"slow down"),
        FakeResponse(status=429, body=b"slow down"),
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2
    assert [type(event).__name__ for event in events] == ["Retried", "ErrorEvent"]
    assert [event.reason for event in events if isinstance(event, Retried)] == ["http_429"]
    assert events[-1].code == "rate_limited"


async def test_503_is_retried_once_then_reported_as_provider_error():
    client = FakeClient(
        FakeResponse(status=503, body=b"upstream down"),
        FakeResponse(status=503, body=b"upstream down"),
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2
    assert events[-1].code == "provider_error"
    assert "503" in events[-1].message


async def test_a_plain_400_keeps_the_old_code_and_is_not_retried():
    client = FakeClient(FakeResponse(status=400, body=b"bad request"))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1
    assert events[-1].code == "http_400"


# -- 7. NINI_STREAM_RETRIES=0 turns the retry off --------------------------


async def test_zero_retries_means_the_first_break_fails(monkeypatch):
    monkeypatch.setenv("NINI_STREAM_RETRIES", "0")
    client = FakeClient(httpx.RemoteProtocolError("incomplete chunked read"))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1, "NINI_STREAM_RETRIES=0 disables the restart"
    assert [type(event).__name__ for event in events] == ["ErrorEvent"]
    assert events[-1].code == "stream_interrupted"


# -- connect failures are their own code -----------------------------------


async def test_a_connect_failure_is_connect_error_after_the_retry():
    client = FakeClient(httpx.ConnectError("nodename nor servname provided"))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2
    assert events[-1].code == "connect_error"
    assert events[-1].message == "无法连接模型服务，请检查网络或代理"


async def test_the_detail_is_truncated_to_200_characters():
    client = FakeClient(FakeResponse(status=500, body=b"x" * 5000))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert events[-1].code == "provider_error"
    assert len(events[-1].detail) <= 200


# -- runtime-level: events, parts, and the transcript -----------------------


async def make_runtime(tmp_path, client: FakeClient):
    runtime = SqliteRuntime(
        tmp_path / "nini.db",
        workspace=tmp_path / "ws",
        provider=provider(client),
        auto_allow=AUTO_ALL,
    )
    await runtime.start()
    return runtime


async def wait_idle(runtime, session_id):
    await wait_until(lambda: not runtime.agent.is_running(session_id), timeout=10.0)


async def test_retried_is_published_before_the_first_delta(tmp_path):
    """Requirement 8: the bus order proves the retry happened *before* content."""
    runtime = await make_runtime(
        tmp_path,
        FakeClient(
            httpx.RemoteProtocolError("incomplete chunked read"),
            FakeResponse(lines=[sse("he"), sse("llo"), DONE_LINE]),
        ),
    )
    session = await runtime.create_session("retry")
    await runtime.prompt(session.id, "hi")
    await wait_idle(runtime, session.id)

    events = await runtime.replay(0)
    kinds = [event_type(item) for item in events]
    assert "provider.retried" in kinds
    retried = next(item for item in events if event_type(item) == "provider.retried")
    assert event_data(retried) == {"attempt": 1, "reason": "RemoteProtocolError"}
    first_delta = next(item for item in events if event_type(item) == "part.delta")
    assert event_seq(retried) < event_seq(first_delta), kinds

    messages = await runtime.list_messages(session.id)
    assert messages[-1].content == "hello"
    finished = [item for item in events if event_type(item) == "turn.finished"][-1]
    assert event_data(finished)["reason"] == "completed"
    await runtime.stop()


async def test_a_partial_answer_stays_in_the_parts_and_the_turn_reports_it(tmp_path):
    """Requirement 3, end to end: one request, text kept, `partial` surfaced."""
    runtime = await make_runtime(
        tmp_path,
        FakeClient(
            FakeResponse(
                lines=[sse("hel")],
                error=httpx.RemoteProtocolError("peer closed connection mid-body"),
            )
        ),
    )
    session = await runtime.create_session("partial")
    await runtime.prompt(session.id, "hi")
    await wait_idle(runtime, session.id)

    messages = await runtime.list_messages(session.id)
    assistant = messages[-1]
    assert assistant.content == "hel", "the text the user already saw is persisted"
    assert assistant.parts is not None
    assert [part.type for part in assistant.parts] == ["text"]
    assert assistant.parts[0].text == "hel"
    assert assistant.data.get("error") == "stream_interrupted"
    assert assistant.data.get("partial") is True

    events = await runtime.replay(0)
    failure = [item for item in events if event_type(item) == "error"][-1]
    assert event_data(failure)["code"] == "stream_interrupted"
    assert event_data(failure)["partial"] is True
    assert "RemoteProtocolError" in event_data(failure)["detail"]

    finished = [item for item in events if event_type(item) == "turn.finished"][-1]
    assert event_data(finished)["reason"] == "error"
    assert event_data(finished)["error_code"] == "stream_interrupted"
    assert str((await runtime.get_session(session.id)).status) == "idle"
    await runtime.stop()


# -- 7. failures reported in-band on an HTTP 200 stream --------------------


def error_line(message: str) -> str:
    """The shape a gateway emits when HTTP 200 is already on the wire."""
    return "data: " + json.dumps(
        {"error": {"message": message, "type": "service_unavailable", "code": 503}}
    )


async def test_an_in_band_error_becomes_a_provider_error_not_an_empty_answer():
    """A gateway that answers 200 and then fails in-band used to look like an
    empty completion ("模型没有返回内容"), hiding the real cause."""
    client = FakeClient(
        FakeResponse(
            lines=[
                error_line("sf-glm-5.3-flash-chat: 402 account balance is insufficient"),
                DONE_LINE,
            ]
        )
    )
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1, "an in-band failure is not a transport retry"
    assert not any(isinstance(event, TextDelta) for event in events)
    assert not any(isinstance(event, Done) for event in events)
    failure = events[-1]
    assert isinstance(failure, ErrorEvent)
    assert failure.code == "provider_error"
    assert failure.partial is False
    assert "402 account balance is insufficient" in failure.message
    assert "402 account balance is insufficient" in failure.detail


async def test_an_in_band_error_after_text_is_partial_and_keeps_the_text():
    client = FakeClient(FakeResponse(lines=[sse("hel"), error_line("流式调用中断: ReadTimeout")]))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 1
    assert text_of(events) == "hel"
    failure = events[-1]
    assert isinstance(failure, ErrorEvent)
    assert failure.partial is True
    assert "ReadTimeout" in failure.message


# -- 8. an HTTP 200 stream that carried nothing at all is retried once ----


async def test_an_empty_stream_is_retried_once_before_giving_up():
    client = FakeClient(FakeResponse(lines=[DONE_LINE]), ok("hello"))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2, "nothing reached the user, so one restart is safe"
    retried = [event for event in events if isinstance(event, Retried)]
    assert [(item.attempt, item.reason) for item in retried] == [(1, "empty_stream")]
    assert text_of(events) == "hello"
    assert isinstance(events[-1], Done)


async def test_two_empty_streams_in_a_row_stop_at_two_requests():
    client = FakeClient(FakeResponse(lines=[DONE_LINE]), FakeResponse(lines=[DONE_LINE]))
    events = [event async for event in provider(client).stream([{"role": "user", "content": "hi"}])]

    assert client.calls == 2, "NINI_STREAM_RETRIES=1 must stay bounded"
    assert [type(event).__name__ for event in events] == ["Retried", "Done"]
