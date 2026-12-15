"""T1017/T1026 — the prompt hops decide by **one** rule, and a drop is **always** said.

The card's reverse proof lives here: a runtime whose ``prompt`` simply does not
name an optional kwarg must still answer, must log **once** (not per message),
and the log must say *which* kwarg and *which* session were dropped.

T1026 split the one boolean into two named predicates: ``can_pass`` (safe to
pass, ``**kwargs`` included) for forwarding, and ``will_handle`` (a named
parameter only) for commitments — author/delivery/queue/priority, a paging
cursor, a recorded reason. A ``**kwargs`` sink is safe to hand
``client_request_id`` to, but it does **not** promise author/delivery/queue, so
those are dropped *loudly* instead of silently swallowed. The service source is
guarded to use the unambiguous names only.
"""

from __future__ import annotations

import ast
import logging
from pathlib import Path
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
async def test_a_kwargs_sink_receives_client_request_id_but_author_is_dropped_loudly(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """T1026: `client_request_id` is safe to pass (``can_pass``), so a delegating
    ``**kwargs`` wrapper keeps retry idempotency. `author` is a commitment
    (`will_handle`): a sink that only swallows keywords did not promise to record
    the speaker, so it is not handed the value — the drop is recorded and warned."""
    runtime = _SinkPrompt()
    with caplog.at_level(logging.WARNING, logger="nini_service.routes"):
        assert (
            await call_prompt(runtime, "ses_sink", "hi", client_request_id="cid-9", author=GUEST)
            == "msg_2"
        )
    assert runtime.seen == {"client_request_id": "cid-9"}
    assert has_dropped(runtime, "routes.prompt", "author") is True
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("author" in message and "ses_sink" in message for message in warnings), warnings


@pytest.mark.asyncio
async def test_kwargs_sink_is_not_handed_delivery_or_queue() -> None:
    """T1026: a `**kwargs` prompt that ignores delivery/queue must not be
    promised it (that is the fake steer / fake queue shape)."""
    runtime = _SinkPrompt()
    await call_prompt(runtime, "ses_sink_q", "hi", delivery="steer")
    assert "delivery" not in runtime.seen and "queue" not in runtime.seen
    await call_prompt(runtime, "ses_sink_q", "hi", queue=True, priority=True)
    assert "queue" not in runtime.seen and "priority" not in runtime.seen


@pytest.mark.asyncio
async def test_core_wrapper_drops_author_into_a_kwargs_inner_loudly(
    caplog: pytest.LogCaptureFixture,
) -> None:
    """T1026: the core hop also uses `will_handle` for `author`, so a
    ``**kwargs`` inner is not handed a value it never promised to record."""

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
    with caplog.at_level(logging.WARNING, logger="nini_service.core_agent"):
        await wrapper.prompt("ses_core_sink", "hi", author=GUEST)
    assert inner.seen == {}
    assert has_dropped(wrapper, "core.prompt", "author") is True
    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING]
    assert any("author" in message and "ses_core_sink" in message for message in warnings)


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


# --------------------------------------------------- T1026 service source guard
SERVICE_SRC = Path(__file__).resolve().parents[1] / "nini_service"


def scan_service_source(text: str) -> list[str]:
    """Violations in one service source string (same rules as the adapter guard).

    Bare ``takes(`` / ``declares(`` are ambiguous at a call site; every
    ``# T1026: commitment`` marker must sit on/above a ``will_handle(...)``.
    """
    found: list[str] = []
    lines = text.splitlines()
    try:
        tree = ast.parse(text)
    except SyntaxError:  # pragma: no cover
        tree = ast.Module(body=[], type_ignores=[])
    for node in ast.walk(tree):
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
            if node.func.id in {"takes", "declares"}:
                source_line = lines[node.lineno - 1].strip()
                found.append(f"{node.lineno}: ambiguous legacy predicate name: {source_line}")
    for number, line in enumerate(lines, start=1):
        if "# T1026: commitment" not in line:
            continue
        code = line.split("#", 1)[0].strip()
        if "will_handle(" in code:
            continue
        next_code = ""
        for nxt in lines[number:]:
            stripped = nxt.split("#", 1)[0].strip()
            if stripped:
                next_code = stripped
                break
        if "will_handle(" not in next_code:
            found.append(f"{number}: commitment marker without will_handle: {line.strip()}")
    return found


def test_service_production_code_uses_unambiguous_signature_predicates() -> None:
    offenders: list[str] = []
    for path in sorted(SERVICE_SRC.rglob("*.py")):
        if "__pycache__" in path.parts:
            continue
        offenders.extend(
            f"{path.name}:{item}" for item in scan_service_source(path.read_text(encoding="utf-8"))
        )
    assert not offenders, "service signature predicate misuse:\n" + "\n".join(offenders)


def test_service_guard_rejects_a_legacy_predicate_call() -> None:
    bad = "def f(p):\n    return takes(p, 'author')\n"
    assert any("ambiguous legacy predicate name" in v for v in scan_service_source(bad))
