"""R2.2 — `PATCH /api/sessions/{id} {"cwd"}` moves the *future* turns only.

The engine half of the contract: the cwd is validated against the writable root
set, `project_id`/`path` follow the root that now holds it (the same rule as
the v5 migration), and `updated_at` is byte-identical afterwards — an edit must never
reorder the history list or invalidate a paging cursor (§35).
"""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest
from core_helpers import event_type
from nini_core import EchoProvider, MemoryRuntime, SqliteRuntime
from nini_core.errors import SessionNotFound
from nini_core.roots import RootNotAllowed, RootSet, project_id

BASE = datetime(2026, 5, 1, 9, 0, 0, tzinfo=UTC)


async def make_runtime(kind: str, tmp_path: Path) -> Any:
    (tmp_path / "ws").mkdir(exist_ok=True)
    if kind == "sqlite":
        runtime: Any = SqliteRuntime(
            tmp_path / "nini.db", workspace=tmp_path / "ws", provider=EchoProvider([])
        )
    else:
        runtime = MemoryRuntime(workspace=tmp_path / "ws", script=[])
    await runtime.start()
    return runtime


def _row(session_id: str, cwd: Path) -> dict[str, Any]:
    stamp = BASE.isoformat()
    return {
        "id": session_id,
        "title": session_id,
        "cwd": str(cwd),
        "model": "m",
        "status": "idle",
        "created_at": stamp,
        "updated_at": stamp,
    }


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_move_updates_cwd_but_not_updated_at(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        project = tmp_path / "other-repo"
        (project / "src").mkdir(parents=True)
        try:
            await runtime.register_workspace(project)
            await runtime.store.insert_session(_row("ses_move", tmp_path / "ws"))
            moved = await runtime.update_session("ses_move", cwd=str(project / "src"))
            assert moved.cwd == str(project / "src")
            assert moved.updated_at == BASE
            stored = await runtime.store.get_session("ses_move")
            assert stored is not None
            assert stored["updated_at"] == BASE.isoformat()
            if kind == "sqlite":
                # R2.2: the session files under the root that now holds it.
                assert stored["project_id"] == project_id(project)
                assert stored["path"] == "src"
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_move_at_the_root_stores_an_empty_relative_path(tmp_path: Path) -> None:
    """`path` is ``""`` at the root itself, exactly like the v5 migration."""

    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        project = tmp_path / "other-repo"
        project.mkdir()
        try:
            await runtime.register_workspace(project)
            await runtime.store.insert_session(_row("ses_root", tmp_path / "ws"))
            await runtime.update_session("ses_root", cwd=str(project))
            stored = await runtime.store.get_session("ses_root")
            assert stored is not None
            assert stored["project_id"] == project_id(project)
            assert stored["path"] == ""
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_move_and_rename_emit_one_event(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        project = tmp_path / "other-repo"
        project.mkdir()
        try:
            await runtime.register_workspace(project)
            await runtime.store.insert_session(_row("ses_both", tmp_path / "ws"))
            await runtime.update_session("ses_both", title="改名", cwd=str(project))
            updates = [
                event for event in await runtime.replay(0) if event_type(event) == "session.updated"
            ]
            assert len(updates) == 1
            payload = updates[0].data["session"]
            assert payload["title"] == "改名"
            assert payload["cwd"] == str(project)
            assert payload["updated_at"].startswith("2026-05-01T09:00:00")

            # Same values again: nothing stored, nothing emitted.
            await runtime.update_session("ses_both", title="  改名  ", cwd=str(project))
            updates = [
                event for event in await runtime.replay(0) if event_type(event) == "session.updated"
            ]
            assert len(updates) == 1
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_move_outside_the_root_set_is_refused(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        outside = tmp_path / "not-registered"
        outside.mkdir()
        try:
            await runtime.store.insert_session(_row("ses_deny", tmp_path / "ws"))
            with pytest.raises(RootNotAllowed) as caught:
                await runtime.update_session("ses_deny", cwd=str(outside))
            assert caught.value.code == "root_not_allowed"
            assert caught.value.path == str(outside)
            stored = await runtime.store.get_session("ses_deny")
            assert stored is not None and stored["cwd"] == str(tmp_path / "ws")
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_move_to_a_file_is_a_bad_request(tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        (tmp_path / "ws" / "file.txt").write_text("x", encoding="utf-8")
        try:
            await runtime.store.insert_session(_row("ses_file", tmp_path / "ws"))
            with pytest.raises(Exception) as caught:  # NiniError(code="bad_request")
                await runtime.update_session("ses_file", cwd=str(tmp_path / "ws" / "file.txt"))
            assert getattr(caught.value, "code", None) == "bad_request"
        finally:
            await runtime.stop()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["sqlite", "memory"])
def test_update_unknown_session_and_empty_call(kind: str, tmp_path: Path) -> None:
    async def scenario() -> None:
        runtime = await make_runtime(kind, tmp_path)
        try:
            with pytest.raises(SessionNotFound):
                await runtime.update_session("ses_missing", cwd=str(tmp_path / "ws"))
            with pytest.raises(ValueError):
                await runtime.update_session("ses_missing")
            await runtime.store.insert_session(_row("ses_v", tmp_path / "ws"))
            with pytest.raises(ValueError):
                await runtime.update_session("ses_v", title="   ")
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_unregister_forgets_the_root_but_keeps_the_session(tmp_path: Path) -> None:
    """R4.1: `workspace remove --force` never touches `sessions.cwd`."""

    async def scenario() -> None:
        runtime = await make_runtime("sqlite", tmp_path)
        project = tmp_path / "other-repo"
        project.mkdir()
        try:
            await runtime.register_workspace(project)
            await runtime.store.insert_session(_row("ses_keep", project))
            usage = await runtime.sessions_under(project)
            assert usage["total"] == 1
            assert usage["sessions"][0]["id"] == "ses_keep"

            assert await runtime.unregister_workspace(project) is True
            assert await runtime.workspace_roots() == []
            stored = await runtime.store.get_session("ses_keep")
            assert stored is not None and stored["cwd"] == str(project)
            # A retry is a no-op, not an error.
            assert await runtime.unregister_workspace(project) is False
        finally:
            await runtime.stop()

    asyncio.run(scenario())


def test_root_for_prefers_the_deepest_root(tmp_path: Path) -> None:
    """Nested roots are legal; a session belongs to the most specific one."""
    outer = tmp_path / "outer"
    inner = outer / "inner"
    inner.mkdir(parents=True)
    roots = RootSet(tmp_path / "ws", [outer, inner])
    assert roots.root_for(inner) == inner
    assert roots.root_for(inner / "sub") == inner
    assert roots.root_for(outer) == outer
