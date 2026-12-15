"""T1231 (appendum) — adapter v1 paging metadata is trusted only when declared.

The service reads a runtime's own cursor through ``history_page`` when it exists.
``RemoteRuntime.history_page`` is that bridge for adapters:

* only an adapter that declares ``messages.paging`` in its handshake (its
  ``messages.list`` honours ``before`` and reports truthful ``has_more`` /
  ``oldest_seq`` / optional ``truncated``) is read through its cursor;
* an adapter that never declared it answers ``None``, so the service keeps its
  local window and says ``truncated: true`` instead of claiming a short page is
  the whole history;
* a ``truncated: true`` from the adapter (e.g. a cache that dropped its head) is
  passed through, never silently turned into ``false``.
"""

from __future__ import annotations

import sys
from typing import Any

import pytest
import pytest_asyncio
from nini_adapter import AdapterSpec, RemoteRuntime

pytestmark = pytest.mark.asyncio

HANDLER = r"""
import asyncio, sys
from nini_adapter import AdapterServer
from nini_protocol import Message

TRUSTED = sys.argv[1] == "trusted"
TOTAL = 3000
TRUNCATED = sys.argv[2] == "truncated"


class Page(AdapterServer):
    message_cursor_trusted = TRUSTED

    async def list_sessions(self, limit=50, *, include_all=False, parent_id=None):
        return []

    async def create_session(self, *, title=None, cwd=None, model=None):
        raise NotImplementedError

    async def get_session(self, session_id):
        raise KeyError(session_id)

    async def delete_session(self, session_id):
        return None

    async def list_messages(self, session_id, *, limit=200, before=None):
        limit = max(1, min(int(limit), 1000))
        end = TOTAL
        token = str(before).strip() if before is not None else ""
        if token:
            if token.isdigit():
                end = max(0, min(int(token) - 1, TOTAL))
            else:
                for index in range(TOTAL):
                    if f"msg_{index}" == token:
                        end = index
                        break
        start = max(0, end - limit)
        items = [
            Message(id=f"msg_{index}", session=session_id, role="user")
            for index in range(start, end)
        ]
        payload = {
            "items": items,
            "has_more": start > 0,
            "oldest_seq": start + 1 if items else None,
        }
        if TRUNCATED:
            payload["truncated"] = True
        return payload

    async def prompt(self, session_id, text, *, client_request_id=None, attachments=None):
        return {"message_id": "m1"}

    async def abort(self, session_id):
        return True

    async def resolve_permission(self, request_id, decision, *, scope="once", tool=None, by=None):
        return {}


asyncio.run(Page().run_stdio())
"""


def _spec(*args: str) -> AdapterSpec:
    return AdapterSpec(
        command=[sys.executable, "-c", HANDLER, *args],
        restart_backoff=(0.05, 0.1),
    )


@pytest_asyncio.fixture
async def trusted() -> Any:
    runtime = RemoteRuntime(_spec("trusted", "no"), workspace="/tmp")
    await runtime.start()
    try:
        yield runtime
    finally:
        await runtime.stop()


async def test_a_trusted_adapter_declares_the_capability(trusted: RemoteRuntime) -> None:
    assert trusted.capabilities.get("messages.paging") is True


async def test_history_page_follows_the_adapters_cursor(trusted: RemoteRuntime) -> None:
    first = await trusted.history_page("ses_x", limit=50, before=None, window=1000)
    assert first is not None
    assert [m.id for m in first["items"]] == [f"msg_{i}" for i in range(2950, 3000)]
    assert first["has_more"] is True
    assert first["oldest_seq"] == 2951
    assert first["truncated"] is False

    second = await trusted.history_page("ses_x", limit=50, before="2951", window=1000)
    assert second is not None
    assert [m.id for m in second["items"]] == [f"msg_{i}" for i in range(2900, 2950)]
    assert second["oldest_seq"] == 2901

    # Walk to the oldest page: no duplicates, no gaps.
    seen: list[str] = []
    before: str | None = None
    for _ in range(60):
        page = await trusted.history_page("ses_x", limit=50, before=before, window=1000)
        assert page is not None
        seen = [m.id for m in page["items"]] + seen
        if not page["has_more"]:
            break
        before = str(page["oldest_seq"])
    assert seen == [f"msg_{i}" for i in range(3000)]


async def test_truncated_from_the_adapter_is_carried_through() -> None:
    runtime = RemoteRuntime(_spec("trusted", "truncated"), workspace="/tmp")
    await runtime.start()
    try:
        page = await runtime.history_page("ses_x", limit=50, before=None, window=1000)
    finally:
        await runtime.stop()
    assert page is not None
    assert page["truncated"] is True


async def test_an_untrusted_adapter_answers_none_so_the_route_falls_back() -> None:
    runtime = RemoteRuntime(_spec("untrusted", "no"), workspace="/tmp")
    await runtime.start()
    try:
        assert "messages.paging" not in runtime.capabilities
        assert await runtime.history_page("ses_x", limit=50, before=None, window=1000) is None
    finally:
        await runtime.stop()
