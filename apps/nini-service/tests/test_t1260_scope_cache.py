"""T837 — the guest visibility memo is bounded and eviction never defaults to allow.

`SessionScope._seen` memoises "may this guest see this session?" for the life
of a connection (`/ws` holds one `SessionScope`). A long-lived guest channel
watching thousands of sessions therefore grew the map without bound. The map is
now a bounded LRU; an evicted id is asked again from the store (never treated as
"unknown = allow"), and cache hits still cost zero store reads.
"""

from __future__ import annotations

import asyncio
from types import SimpleNamespace
from typing import Any

from nini_service.scope import SessionScope


class _Store:
    def __init__(self, rows: dict[str, dict[str, Any]], counts: dict[str, int]) -> None:
        self.rows = rows
        self.counts = counts

    def get_session(self, session_id: str) -> dict[str, Any] | None:
        self.counts["store"] += 1
        return self.rows.get(session_id)


class _Runtime:
    def __init__(self, rows: dict[str, dict[str, Any]], counts: dict[str, int]) -> None:
        self.rows = rows
        self.counts = counts
        self.store = _Store(rows, counts)

    async def get_session(self, session_id: str) -> dict[str, Any] | None:
        self.counts["live"] += 1
        return self.rows.get(session_id)


def _state(rows: dict[str, dict[str, Any]], counts: dict[str, int]) -> Any:
    runtime = _Runtime(rows, counts)
    return SimpleNamespace(runtime=runtime, relay=None)


GUEST = {"kind": "guest", "code_id": "code-A"}


def _visible(session_id: str) -> dict[str, Any]:
    return {"id": session_id, "project_id": "echo"}


def _hidden(session_id: str) -> dict[str, Any]:
    return {"id": session_id, "project_id": "work"}


def test_may_see_cache_is_bounded() -> None:
    async def scenario() -> None:
        rows = {f"ses_{index:04d}": _visible(f"ses_{index:04d}") for index in range(3000)}
        counts = {"store": 0, "live": 0}
        scope = SessionScope(_state(rows, counts), GUEST, seen_capacity=64)
        for session_id in rows:
            assert await scope.may_see(session_id) is True
        assert len(scope._seen) <= 64, f"cache grew to {len(scope._seen)} entries"
        assert len(scope._seen) == 64

    asyncio.run(scenario())


def test_an_evicted_hidden_session_is_still_blocked() -> None:
    """Eviction drops the `False` memo too; the next event re-asks the store (fail closed)."""

    async def scenario() -> None:
        rows = {
            "ses_hidden_1": _hidden("ses_hidden_1"),
            "ses_hidden_2": _hidden("ses_hidden_2"),
            "ses_visible": _visible("ses_visible"),
        }
        counts = {"store": 0, "live": 0}
        scope = SessionScope(_state(rows, counts), GUEST, seen_capacity=2)
        assert await scope.may_see("ses_hidden_1") is False
        assert await scope.may_see("ses_hidden_2") is False
        assert await scope.may_see("ses_visible") is True
        assert "ses_hidden_1" not in scope._seen, "the oldest entry was evicted"
        reads_before = counts["store"]
        event = {"type": "message.created", "session": "ses_hidden_1", "data": {}}
        assert await scope.prepare(event) is None, "an evicted hidden session must stay hidden"
        assert counts["store"] > reads_before, "the miss must re-query the store, not default-allow"
        assert (
            await scope.prepare({"type": "message.created", "session": "ses_hidden_2", "data": {}})
            is None
        )

    asyncio.run(scenario())


def test_an_evicted_visible_session_is_rechecked_not_assumed_visible() -> None:
    async def scenario() -> None:
        rows = {"ses_a": _visible("ses_a"), "ses_b": _visible("ses_b")}
        counts = {"store": 0, "live": 0}
        scope = SessionScope(_state(rows, counts), GUEST, seen_capacity=1)
        assert await scope.may_see("ses_a") is True
        rows["ses_a"] = _hidden("ses_a")  # access changed after the memo was taken
        assert await scope.may_see("ses_b") is True
        assert "ses_a" not in scope._seen, "capacity 1 evicted ses_a"
        assert await scope.may_see("ses_a") is False, "a miss re-reads the rule"

    asyncio.run(scenario())


def test_cache_hits_do_not_read_the_store_per_event() -> None:
    async def scenario() -> None:
        rows = {"ses_1": _visible("ses_1")}
        counts = {"store": 0, "live": 0}
        scope = SessionScope(_state(rows, counts), GUEST, seen_capacity=8)
        event = {"type": "message.created", "session": "ses_1", "data": {}}
        first = await scope.prepare(event)
        assert first is not None
        reads_after_first = counts["store"]
        assert reads_after_first == 1, counts
        for _ in range(100):
            assert await scope.prepare(event) is not None
        assert counts["store"] == reads_after_first, "cache hits must not add store reads"

    asyncio.run(scenario())
