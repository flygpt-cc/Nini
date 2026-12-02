"""Shared test helpers (field-name agnostic, so protocol renames cannot break us)."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from typing import Any


def event_type(event: Any) -> str:
    return str(getattr(event, "type", ""))


def event_seq(event: Any) -> int:
    return int(getattr(event, "seq", 0))


def event_data(event: Any) -> dict[str, Any]:
    data = getattr(event, "data", None)
    if data is None:
        data = getattr(event, "payload", None)
    return data or {}


def event_session(event: Any) -> str | None:
    return getattr(event, "session", None) or getattr(event, "session_id", None)


def seqs(events: list[Any]) -> list[int]:
    return [event_seq(event) for event in events]


def types(events: list[Any]) -> list[str]:
    return [event_type(event) for event in events]


async def wait_until(
    predicate: Callable[[], bool], timeout: float = 5.0, interval: float = 0.01
) -> None:
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        if predicate():
            return
        await asyncio.sleep(interval)
    raise AssertionError("condition was not met in time")


async def wait_for_event(
    runtime: Any, event: str, *, since: int = 0, timeout: float = 5.0
) -> list[Any]:
    """Poll ``runtime.replay`` until ``event`` shows up; return the replay list."""
    loop = asyncio.get_running_loop()
    deadline = loop.time() + timeout
    while loop.time() < deadline:
        events = await runtime.replay(since)
        if any(event_type(item) == event for item in events):
            return events
        await asyncio.sleep(0.01)
    raise AssertionError(f"event {event!r} never appeared")
