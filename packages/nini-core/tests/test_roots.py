"""R1: `RootSet` (workspace ∪ registered roots) and its persistence.

The daemon's writable set is one value: a ``RootSet``. These tests pin the
allow/deny matrix that every caller relies on — including the two escapes the
old single-root check could have missed had it not realpath-ed: ``..`` and a
symlink pointing out of the tree.
"""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

import pytest
from nini_core.roots import RootNotAllowed, RootSet, project_id, project_name, project_row
from nini_core.runtime import SqliteRuntime


@pytest.fixture
def workspace(tmp_path: Path) -> Path:
    root = tmp_path / "ws"
    root.mkdir()
    (root / "src").mkdir()
    return root


@pytest.fixture
def project(tmp_path: Path) -> Path:
    root = tmp_path / "other-repo"
    (root / "src").mkdir(parents=True)
    return root


@pytest.fixture
def roots(workspace: Path, project: Path) -> RootSet:
    return RootSet(workspace, [project])


# ------------------------------------------------------------- allow / deny
def test_allows_workspace_root_and_children(roots: RootSet, workspace: Path) -> None:
    assert roots.resolve(None) == workspace.resolve()
    assert roots.resolve("") == workspace.resolve()
    assert roots.resolve(".") == workspace.resolve()
    assert roots.resolve(str(workspace)) == workspace.resolve()
    assert roots.resolve(str(workspace / "src")) == (workspace / "src").resolve()
    # A relative path is resolved against the workspace.
    assert roots.resolve("src") == (workspace / "src").resolve()


def test_allows_registered_root_and_children(roots: RootSet, project: Path) -> None:
    assert roots.resolve(str(project)) == project.resolve()
    assert roots.resolve(str(project / "src")) == (project / "src").resolve()
    assert roots.contains(project / "src")


def test_denies_unregistered_sibling(roots: RootSet, tmp_path: Path) -> None:
    outside = tmp_path / "unrelated"
    outside.mkdir()
    with pytest.raises(RootNotAllowed) as caught:
        roots.resolve(str(outside))
    assert caught.value.code == "root_not_allowed"
    assert caught.value.http_status == 403
    # The message names the path *and* how to register it.
    assert str(outside.resolve()) in str(caught.value)
    assert "POST /api/workspaces" in str(caught.value)
    assert not roots.contains(outside)


def test_denies_dotdot_traversal(roots: RootSet, workspace: Path) -> None:
    """`<root>/..` realpaths outside every root even though the string starts inside."""
    with pytest.raises(RootNotAllowed):
        roots.resolve(str(workspace / ".." / "unrelated"))
    with pytest.raises(RootNotAllowed):
        roots.resolve("../..")


def test_denies_symlink_pointing_outside(roots: RootSet, workspace: Path, tmp_path: Path) -> None:
    outside = tmp_path / "secrets"
    outside.mkdir()
    link = workspace / "escape"
    os.symlink(outside, link)
    # The path *looks* like it is inside the workspace; realpath says otherwise.
    with pytest.raises(RootNotAllowed):
        roots.resolve(str(link))
    assert not roots.contains(link)


def test_allows_symlink_into_another_registered_root(
    roots: RootSet, workspace: Path, project: Path
) -> None:
    link = workspace / "repo-link"
    os.symlink(project, link)
    assert roots.resolve(str(link)) == project.resolve()


def test_allowed_is_ordered_and_deduplicated(workspace: Path, project: Path) -> None:
    roots = RootSet(workspace, [project, project, workspace, workspace / "."])
    assert roots.allowed() == [workspace.resolve(), project.resolve()]


def test_refusal_carries_path_and_hint(roots: RootSet, tmp_path: Path) -> None:
    """R4.2: the 403 body needs one actionable line, not just `root_not_allowed`."""
    outside = tmp_path / "unregistered"
    outside.mkdir()
    with pytest.raises(RootNotAllowed) as caught:
        roots.resolve(str(outside))
    assert caught.value.path == str(outside.resolve())
    assert caught.value.hint == f"nini workspace add {outside.resolve()}"


def test_filesystem_root_is_refused(tmp_path: Path) -> None:
    """Depth defence: `/` (or `C:\\`) as a root would make everything writable."""
    root = Path.cwd().anchor
    with pytest.raises(ValueError):
        RootSet(tmp_path, [root])
    with pytest.raises(ValueError):
        RootSet(root, [])


def test_root_for_picks_the_deepest_containing_root(tmp_path: Path) -> None:
    from nini_core.roots import RootSet

    outer = tmp_path / "outer"
    inner = outer / "inner"
    inner.mkdir(parents=True)
    roots = RootSet(tmp_path / "ws", [outer, inner])
    assert roots.root_for(inner / "sub") == inner
    assert roots.root_for(outer / "other") == outer
    assert roots.root_for(tmp_path / "ws" / "x") == (tmp_path / "ws")


# ---------------------------------------------------------------- projects
def test_project_identity_matches_the_v5_migration(project: Path) -> None:
    resolved = project.resolve()
    expected_id = hashlib.sha256(str(resolved).encode("utf-8")).hexdigest()[:12]
    assert project_id(project) == expected_id
    assert project_name(project) == f"{resolved.name}-{expected_id[:8]}"

    row = project_row(project, created_at="t0", last_used="t1")
    assert row["id"] == expected_id
    assert row["path"] == str(resolved)
    assert row["created_at"] == "t0" and row["last_used"] == "t1"


# ------------------------------------------------------------ persistence
@pytest.mark.asyncio
async def test_sqlite_runtime_persists_registered_roots(tmp_path: Path) -> None:
    """A root registered at runtime survives a restart and is honoured at once."""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    project = tmp_path / "other-repo"
    project.mkdir()
    db = tmp_path / "nini.db"

    first = SqliteRuntime(db_path=db, workspace=workspace)
    await first.start()
    await first.register_workspace(project)
    session = await first.create_session("there", cwd=str(project))
    assert session.cwd == str(project.resolve())
    await first.stop()

    second = SqliteRuntime(db_path=db, workspace=workspace)
    await second.start()
    # Loaded from `projects.path` on start — no re-registration in this process.
    assert str(project.resolve()) in [row["path"] for row in await second.workspace_roots()]
    again = await second.create_session("again", cwd=str(project))
    assert again.cwd == str(project.resolve())
    # A directory that was never registered is still refused.
    stray = tmp_path / "stray"
    stray.mkdir()
    with pytest.raises(RootNotAllowed):
        await second.create_session("stray", cwd=str(stray))
    await second.stop()


@pytest.mark.asyncio
async def test_register_workspace_persists_the_optional_name(tmp_path: Path) -> None:
    """`register_workspace(path, name="X")` survives a restart → `list_projects`."""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    project = tmp_path / "other-repo"
    project.mkdir()
    db = tmp_path / "nini.db"

    first = SqliteRuntime(db_path=db, workspace=workspace)
    await first.start()
    registered = await first.register_workspace(project, name="我的项目")
    assert registered["name"] == "我的项目"
    await first.stop()

    second = SqliteRuntime(db_path=db, workspace=workspace)
    await second.start()
    rows = await second.list_projects()
    assert [row["name"] for row in rows if row["path"] == str(project.resolve())] == ["我的项目"]
    assert [row["name"] for row in await second.workspace_roots()] == ["我的项目"]
    await second.stop()


@pytest.mark.asyncio
async def test_register_workspace_without_a_name_keeps_the_stored_one(tmp_path: Path) -> None:
    """A repeat `register_workspace(path)` (name=None) never clears a chosen name."""
    workspace = tmp_path / "ws"
    workspace.mkdir()
    project = tmp_path / "other-repo"
    project.mkdir()
    db = tmp_path / "nini.db"

    runtime = SqliteRuntime(db_path=db, workspace=workspace)
    await runtime.start()
    await runtime.register_workspace(project, name="前端")
    again = await runtime.register_workspace(project)
    assert again["name"] == "前端"
    assert [row["name"] for row in await runtime.list_projects()] == ["前端"]

    # …and through a restart, where the row is re-read from `projects`.
    await runtime.stop()
    second = SqliteRuntime(db_path=db, workspace=workspace)
    await second.start()
    kept = await second.register_workspace(project)
    assert kept["name"] == "前端"
    assert [row["name"] for row in await second.list_projects()] == ["前端"]
    await second.stop()
