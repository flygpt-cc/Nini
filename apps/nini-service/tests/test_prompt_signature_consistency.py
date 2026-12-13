"""T1017 — the prompt hops decide by **one** rule, and a drop is **always** said.

The card's reverse proof lives here: a runtime whose ``prompt`` simply does not
name an optional kwarg must still answer, must log **once** (not per message),
and the log must say *which* kwarg and *which* session were dropped. A
delegating ``**kwargs`` wrapper, by contrast, must receive the value — the
T847 failure was that it was forwarded at one hop and silently dropped at the
next because the probes disagreed about ``**kwargs``.
"""

from __future__ import annotations

import logging
from typing import Any

import pytest
from nini_adapter.config import AgentSpec
from nini_adapter.signature import has_dropped
from nini_service.core_agent import CoreAgentRuntime
from nini_service.routes import call_prompt

GUEST = {"kind": "guest", "id": "pair-1", "label": "甲"}


class _BarePrompt:
    """A runtime whose ``prompt`` names neither `author` nor `**kwargs`."""

    agent_id = "bare"

    def __init__(self) -> None:
        self.calls: list[str] = []

    async def prompt(self, session_id: str, text: str, attachments: Any = None) -> str:
        self.calls.append(session_id)
        return "msg_1"


class _SinkPrompt:
    """A delegating wrapper: it swallows (and forwards) any keyword."""

    agent_id = "sink"

    def __init__(self) -> None:
        self.seen: dict[str, Any] = {}

    async def prompt(
        self, session_id: str, text: str, attachments: Any = None, **kwargs: Any
    ) -> str:
        self.seen = dict(kwargs)
        return "msg_2"


# --------------------------------------------------------------- reverse proof
@pytest.mark.asyncio
async def test_routes_drop_of_author_is_loud_once_and_names_the_session(
    caplog: pytest.LogCaptureFixture,
) -> None:
    runtime = _BarePrompt()
    with caplog.at_level(logging.WARNING, logger="nini_service.routes"):
        for _ in range(3):
            await call_prompt(runtime, "ses_author_drop", "hi", author=GUEST)

    # The prompt still goes through every time — a missing kwarg is not an error.
    assert runtime.calls == ["ses_author_drop"] * 3

    warnings = [
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and r.name == "nini_service.routes"
    ]
    assert len(warnings) == 1, [r.getMessage() for r in warnings]
    message = warnings[0].getMessage()
    # The single surviving line says *what* was lost and *where* it was going.
    assert "author" in message
    assert "ses_author_drop" in message
    # And the trace is recorded so a caller can assert it without the log.
    assert has_dropped(runtime, "routes.prompt", "author") is True


@pytest.mark.asyncio
async def test_routes_drop_of_client_request_id_is_loud_once(
    caplog: pytest.LogCaptureFixture,
) -> None:
    runtime = _BarePrompt()
    with caplog.at_level(logging.WARNING, logger="nini_service.routes"):
        for _ in range(2):
            await call_prompt(runtime, "ses_crid", "hi", client_request_id="cid-1")

    warnings = [
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and r.name == "nini_service.routes"
    ]
    assert len(warnings) == 1
    assert "client_request_id" in warnings[0].getMessage()
    assert has_dropped(runtime, "routes.prompt", "client_request_id")


# --------------------------------------------------------------- unification
@pytest.mark.asyncio
async def test_a_kwargs_sink_receives_author_and_client_request_id() -> None:
    """Before T1017, `routes` counted ``**kwargs`` for `author` but *not* for
    `client_request_id`, so a delegating wrapper lost retry idempotency. Now both
    follow the same `takes` rule and both arrive."""
    runtime = _SinkPrompt()
    assert (
        await call_prompt(runtime, "ses_sink", "hi", client_request_id="cid-9", author=GUEST)
        == "msg_2"
    )
    assert runtime.seen == {"client_request_id": "cid-9", "author": GUEST}


@pytest.mark.asyncio
async def test_core_wrapper_forwards_author_through_a_kwargs_inner() -> None:
    """The core hop used a name-only probe, so a ``**kwargs`` inner silently lost
    `author`; the unified `takes` now hands it over."""

    class _InnerSink:
        def __init__(self) -> None:
            self.seen: dict[str, Any] = {}

        async def prompt(
            self, session_id, text, attachments=None, *, client_request_id=None, **kwargs
        ):
            self.seen = dict(kwargs)
            return "m"

    inner = _InnerSink()
    wrapper = CoreAgentRuntime(inner, AgentSpec(id="nini", name="Nini", transport="core"))
    await wrapper.prompt("ses_core_sink", "hi", author=GUEST)
    assert inner.seen == {"author": GUEST}


@pytest.mark.asyncio
async def test_core_wrapper_drop_of_author_is_loud_once_and_names_the_session(
    caplog: pytest.LogCaptureFixture,
) -> None:
    class _InnerNoAuthor:
        async def prompt(self, session_id, text, attachments=None, *, client_request_id=None):
            return "m"

    wrapper = CoreAgentRuntime(
        _InnerNoAuthor(), AgentSpec(id="nini", name="Nini", transport="core")
    )
    with caplog.at_level(logging.WARNING, logger="nini_service.core_agent"):
        for _ in range(2):
            await wrapper.prompt("ses_core_drop", "hi", author=GUEST)

    warnings = [
        r
        for r in caplog.records
        if r.levelno == logging.WARNING and r.name == "nini_service.core_agent"
    ]
    assert len(warnings) == 1
    message = warnings[0].getMessage()
    assert "author" in message
    assert "ses_core_drop" in message
    assert has_dropped(wrapper, "core.prompt", "author") is True
