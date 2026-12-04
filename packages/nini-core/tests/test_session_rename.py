"""Contract §35 — renaming a session must only touch the title.

The whole point of the contract is the *negative* space: a rename keeps
`updated_at`, `pinned_at` and `status` exactly as they were, so the list order,
a client's paging cursor and the pinned block all stay valid. Every test below
pins a **fixed** timestamp first and then asserts it is byte-identical after the
rename, on both stores (sqlite and the in-memory double).
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any

import pytest
from core_helpers import event_type
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.errors import SessionNotFound
from nini_core.runtime import SESSION_TITLE_MAX

BASE = datetime(2026, 5, 1, 9, 0, 0, tzinfo=UTC)


def row(
    session_id: str,
    at: datetime,
    *,
    title: str | None = None,
    pinned: bool = True,
) -> dict[str, Any]:
    stamp = at.isoformat()
    return {
        "id": session_id,
        "title": title or session_id,
        "cwd": "/tmp/ws",
        "model": "m",
        "status": "running",
        "pinned_at": (BASE + timedelta(days=1)).isoformat() if pinned else None,
        "created_at": stamp,
        "updated_at": stamp,
    }


async def make_runtime(kind: str, tmp_path: Path) -> Any:
    if kind == "sqlite":
        runtime: Any = SqliteRuntime(
            tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
        )
    else:
        runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
    await runtime.start()
    return runtime


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_rename_changes_only_the_title(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            await runtime.store.insert_session(row("ses_fixed", BASE))
            before = await runtime.store.get_session("ses_fixed")
            assert before is not None

            renamed = await runtime.rename_session("ses_fixed", "  新名字  ")
            assert renamed.title == "新名字"  # stripped
            assert renamed.updated_at == datetime.fromisoformat(before["updated_at"])
            assert renamed.pinned_at is not None
            assert renamed.status == "running"

            after = await runtime.store.get_session("ses_fixed")
            assert after is not None
            # Stored columns: title changed, everything else verbatim.
            assert after["title"] == "新名字"
            assert after["updated_at"] == before["updated_at"]
            assert after["pinned_at"] == before["pinned_at"]
            assert after["created_at"] == before["created_at"]
            assert after["status"] == before["status"]

            # It is still the pinned row and its order did not move.
            pinned = await runtime.list_pinned_sessions(10)
            assert [item.id for item in pinned] == ["ses_fixed"]
            assert pinned[0].title == "新名字"
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_rename_publishes_one_session_updated_only_on_change(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            await runtime.store.insert_session(row("ses_evt", BASE))
            await runtime.rename_session("ses_evt", "first")
            updates = [
                event for event in await runtime.replay(0) if event_type(event) == "session.updated"
            ]
            assert len(updates) == 1
            assert updates[0].data["session"]["title"] == "first"

            # Same title again (after trim): nothing stored, nothing emitted.
            again = await runtime.rename_session("ses_evt", "  first ")
            assert again.title == "first"
            updates = [
                event for event in await runtime.replay(0) if event_type(event) == "session.updated"
            ]
            assert len(updates) == 1
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_rename_unknown_session_is_session_not_found(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            with pytest.raises(SessionNotFound):
                await runtime.rename_session("ses_missing", "x")
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_rename_rejects_blank_and_oversized_titles(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            await runtime.store.insert_session(row("ses_v", BASE))
            for bad in ("", "   ", "x" * (SESSION_TITLE_MAX + 1)):
                with pytest.raises(ValueError):
                    await runtime.rename_session("ses_v", bad)
            stored = await runtime.store.get_session("ses_v")
            assert stored is not None and stored["title"] == "ses_v"
            # 200 characters exactly is fine.
            boundary = "y" * SESSION_TITLE_MAX
            assert (await runtime.rename_session("ses_v", boundary)).title == boundary
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_rename_does_not_move_the_session_in_items(tmp_path: Path) -> None:
    """A rename keeps `updated_at`, so paging order (and any live cursor) holds."""

    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        try:
            for index in range(3):
                await runtime.store.insert_session(
                    row(f"ses_{index}", BASE + timedelta(seconds=index), pinned=False)
                )
            page, _, cursor = await runtime.page_sessions(2)
            assert [item.id for item in page] == ["ses_2", "ses_1"]
            assert cursor is not None

            await runtime.rename_session("ses_0", "renamed oldest")

            # Resume from the cursor we already handed out: the same last row.
            tail, has_more, _ = await runtime.page_sessions(2, before=cursor)
            assert [item.id for item in tail] == ["ses_0"]
            assert tail[0].title == "renamed oldest"
            assert has_more is False
        finally:
            await runtime.stop()

    asyncio.run(scenario())
